import io
import tarfile
import time
import zipfile
from datetime import datetime

import paramiko
import pytest

from app import vms
from conftest import MAIN
from sftp_stub import SftpStub

M, J = "/api/machines", "/api/vm-jobs"
PW = "S3cret-pass"


@pytest.fixture
def key():
    return paramiko.RSAKey.generate(2048)


@pytest.fixture
def stubs(tmp_path, key):
    made = []

    def make(name):
        root = tmp_path / name
        root.mkdir()
        s = SftpStub(root, password=PW, client_key=key)
        made.append(s)
        return s
    yield make
    for s in made:
        s.close()


@pytest.fixture(autouse=True)
def clean(client, su, monkeypatch):
    sent = []
    monkeypatch.setattr(vms, "alert", lambda *a: sent.append(a))
    yield sent
    for j in client.get(J, headers=su).json():
        client.delete(f"{J}/{j['id']}", headers=su)
    for m in client.get(M, headers=su).json():
        client.delete(f"{M}/{m['id']}", headers=su)


def add_machine(client, su, stub, name="vm", trust=True, **kw):
    body = {"name": name, "host": "127.0.0.1", "port": stub.port, "username": "backup", "auth": "password",
            "password": PW, **kw}
    m = client.post(M, json=body, headers=su).json()
    if trust:
        assert client.post(f"{M}/{m['id']}/test", headers=su).status_code == 200
    return m


def wait(client, su, job_id, run_id):
    for _ in range(300):
        r = client.get(f"{J}/{job_id}/runs/{run_id}", headers=su).json()
        if r["status"] != "running" and (MAIN, job_id) not in vms._running:
            return r
        time.sleep(0.1)
    raise AssertionError("job did not finish")


def run(client, su, job_id):
    r = client.post(f"{J}/{job_id}/run", headers=su)
    assert r.status_code == 200, r.text
    return wait(client, su, job_id, r.json()["id"])


def test_cron():
    assert vms.next_run("0 3 * * *", datetime(2026, 1, 1, 3, 0)) == datetime(2026, 1, 2, 3, 0)
    assert vms.next_run("*/15 * * * 1-5", datetime(2026, 1, 3, 10, 7)) == datetime(2026, 1, 5, 0, 0)
    assert vms.cron_match(vms.parse_cron("30 2 * * 7"), datetime(2026, 1, 4, 2, 30))  # Sunday
    for bad in ("0 3 * *", "61 * * * *", "a b c d e", "*/0 * * * *"):
        with pytest.raises(ValueError):
            vms.parse_cron(bad)


def test_machine_validation_and_trust(client, su, stubs):
    for bad in ({"host": "bad host!"}, {"username": "a b"}, {"host": ""}):
        body = {"name": "x", "host": "10.0.0.1", "username": "u", **bad}
        assert client.post(M, json=body, headers=su).status_code == 422
    stub = stubs("a")
    m = add_machine(client, su, stub, trust=False)
    assert m["password_set"] and "password" not in m and m["status"] == "pending" and not m["host_key"]
    job = client.post(J, json={"name": "c", "machine_ids": [m["id"]], "steps": ["echo hi"]}, headers=su).json()
    r = run(client, su, job["id"])
    assert r["status"] == "failed" and "not trusted" in r["output"]

    t = client.post(f"{M}/{m['id']}/test", headers=su).json()
    assert t["status"] == "up" and t["host_key"].startswith("SHA256:")
    # saving without a password keeps it
    body = {"name": "vm2", "host": "127.0.0.1", "port": stub.port, "username": "backup", "password": ""}
    assert client.put(f"{M}/{m['id']}", json=body, headers=su).json()["host_key"] == t["host_key"]
    assert run(client, su, job["id"])["status"] == "ok"

    # wrong password
    client.put(f"{M}/{m['id']}", json={**body, "password": "nope"}, headers=su)
    r = client.post(f"{M}/{m['id']}/test", headers=su)
    assert r.status_code == 400 and "sign-in failed" in r.json()["detail"]
    assert client.get(M, headers=su).json()[0]["status"] == "down"


def test_command_job_steps_stop_at_failure(client, su, stubs, clean):
    a, b = stubs("a"), stubs("b")
    ma, mb = add_machine(client, su, a, "alpha"), add_machine(client, su, b, "beta")
    body = {"name": "update", "machine_ids": [ma["id"], mb["id"]], "steps": ["echo one", "# comment", "", "echo two"]}
    job = client.post(J, json=body, headers=su).json()
    assert job["steps"] == ["echo one", "echo two"] and job["next_run"] is None
    r = run(client, su, job["id"])
    assert r["status"] == "ok", r["output"]
    assert r["summary"] == "OK on 2 servers" and r["trigger"] == "manual"
    assert "== alpha ==" in r["output"] and "== beta ==" in r["output"] and r["output"].count("\ntwo\n") == 2

    client.put(f"{J}/{job['id']}", json={**body, "steps": ["exit 3", "echo never"]}, headers=su)
    r = run(client, su, job["id"])
    assert r["status"] == "failed" and "[exit 3] stopped" in r["output"] and "Failed on 2 of 2" in r["summary"]
    assert "echo never" not in a.auth.commands
    assert clean == [(MAIN, "Job update", "down", r["summary"])]
    listed = client.get(J, headers=su).json()[0]
    assert listed["status"] == "failed" and listed["last"]["id"] == r["id"]
    assert len(client.get(f"{J}/{job['id']}/runs", headers=su).json()) == 2


def test_command_timeout(client, su, stubs):
    m = add_machine(client, su, stubs("a"))
    job = client.post(J, json={"name": "slow", "machine_ids": [m["id"]], "steps": ["sleep 99"], "timeout_sec": 10},
                      headers=su).json()
    vms_timeout = vms._exec_remote
    try:
        vms._exec_remote = lambda c, cmd, t: vms_timeout(c, cmd, 1)
        r = run(client, su, job["id"])
    finally:
        vms._exec_remote = vms_timeout
    assert r["status"] == "failed" and "timed out" in r["output"]


def test_backup_between_machines_with_key(client, su, stubs, key):
    src, dst = stubs("src"), stubs("dst")
    data = src.root / "app" / "data"
    (data / "sub").mkdir(parents=True)
    (data / "a.txt").write_text("hello")
    (data / "sub" / "b.txt").write_text("world")
    (data / "secret.key").write_text("never")
    pem = io.StringIO()
    key.write_private_key(pem)
    ms = add_machine(client, su, src, "source", auth="key", private_key=pem.getvalue(), password="")
    md = add_machine(client, su, dst, "target")
    body = {"name": "App Data", "kind": "backup", "source_id": ms["id"], "paths": ["app/data"],
            "dest_id": md["id"], "dest_dir": "copies/app", "keep": 2, "schedule": "0 2 * * *"}
    job = client.post(J, json=body, headers=su).json()
    assert job["next_run"]
    for _ in range(3):
        r = run(client, su, job["id"])
        assert r["status"] == "ok", r["output"]
        time.sleep(1.1)  # file names use seconds
    files = sorted((dst.root / "copies" / "app").iterdir())
    assert len(files) == 2 and all(f.name.startswith("app-data-") for f in files)
    with tarfile.open(files[-1]) as tar:
        names = tar.getnames()
        assert tar.extractfile("sub/b.txt").read() == b"world"
    assert "a.txt" in names and not any(n.endswith("secret.key") for n in names)
    assert "Deleted 1 older copies" in r["output"]

    # missing folder is reported
    client.put(f"{J}/{job['id']}", json={**body, "paths": ["nope"]}, headers=su)
    r = run(client, su, job["id"])
    assert r["status"] == "failed" and "not found" in r["summary"]


def test_app_backup_to_this_server(client, su, tmp_path, monkeypatch):
    monkeypatch.setenv("LOCAL_COMMANDS", MAIN)
    local = client.post(M, json={"name": "This server", "local": True}, headers=su).json()
    assert local["local"] and client.post(f"{M}/{local['id']}/test", headers=su).json()["status"] == "up"
    assert client.post(M, json={"name": "again", "local": True}, headers=su).status_code == 409
    body = {"name": "uptime", "kind": "backup", "source": "app", "dest_id": local["id"], "dest_dir": "relative"}
    assert client.post(J, json=body, headers=su).status_code == 422
    job = client.post(J, json={**body, "dest_dir": str(tmp_path / "out")}, headers=su).json()
    r = run(client, su, job["id"])
    assert r["status"] == "ok", r["output"]
    (f,) = (tmp_path / "out").iterdir()
    with tarfile.open(f) as tar:
        names = tar.getnames()
    assert any(n.endswith("main.db") for n in names) and not any(n.endswith("secret.key") for n in names)


@pytest.mark.parametrize("fmt", ["zip", "tar", "folder"])
def test_backup_archive_formats(client, su, stubs, tmp_path, fmt, monkeypatch):
    monkeypatch.setenv("LOCAL_COMMANDS", "true")
    src = stubs("src")
    (src.root / "data" / "sub").mkdir(parents=True)
    (src.root / "data" / "a.txt").write_text("hello")
    (src.root / "data" / "sub" / "b.txt").write_text("world")
    ms = add_machine(client, su, src, "source")
    local = client.post(M, json={"name": "This server", "local": True}, headers=su).json()
    out = tmp_path / "out"
    out.mkdir()
    (out / "files-2020-01-01_000000.tar.gz").write_text("old copy in another format")
    body = {"name": "Files", "kind": "backup", "source_id": ms["id"], "paths": ["data"], "dest_id": local["id"],
            "dest_dir": str(out), "keep": 1, "archive": fmt}
    job = client.post(J, json=body, headers=su).json()
    assert job["archive"] == fmt
    r = run(client, su, job["id"])
    assert r["status"] == "ok", r["output"]
    (f,) = out.iterdir()  # the older .tar.gz copy was pruned too
    if fmt == "folder":
        assert f.is_dir() and (f / "sub" / "b.txt").read_text() == "world"
    elif fmt == "zip":
        with zipfile.ZipFile(f) as z:
            assert z.read("sub/b.txt") == b"world" and "a.txt" in z.namelist()
    else:
        assert f.name.endswith(".tar")
        with tarfile.open(f, "r:") as tar:
            assert tar.extractfile("sub/b.txt").read() == b"world"
    assert client.post(J, json={**body, "archive": "rar"}, headers=su).status_code == 422


def test_folder_backup_to_remote_keeps_newest(client, su, stubs):
    src, dst = stubs("src"), stubs("dst")
    (src.root / "data" / "sub").mkdir(parents=True)
    (src.root / "data" / "sub" / "b.txt").write_text("world")
    ms, md = add_machine(client, su, src, "source"), add_machine(client, su, dst, "target")
    body = {"name": "Plain", "kind": "backup", "source_id": ms["id"], "paths": ["data"], "dest_id": md["id"],
            "dest_dir": "copies", "keep": 1, "archive": "folder"}
    job = client.post(J, json=body, headers=su).json()
    for _ in range(2):
        r = run(client, su, job["id"])
        assert r["status"] == "ok", r["output"]
        time.sleep(1.1)
    (f,) = (dst.root / "copies").iterdir()
    assert f.is_dir() and (f / "sub" / "b.txt").read_text() == "world"
    assert "Deleted 1 older copies" in r["output"]


def test_backup_paths_in_archive():
    from app.vms import _arcs
    assert _arcs(["/home/apps/appsVol"]) == [""]
    assert _arcs(["/etc/nginx/", "/var/data", "/opt/data"]) == ["nginx", "data", "data-2"]


def test_machine_input_rules(client, su):
    base = {"name": "x", "host": "10.0.0.1", "username": "u", "password": PW}
    for host in ("11", "10.0.0.256", "1.2.3", "host.123", "-bad.com", "a..b"):
        r = client.post(M, json={**base, "host": host}, headers=su)
        assert r.status_code == 422, host
    for i, host in enumerate(("web01", "2001:db8::1", "Vm1.Example.com")):
        assert client.post(M, json={**base, "name": f"ok{i}", "host": host}, headers=su).status_code == 201, host
    r = client.post(M, json={**base, "name": "nopw", "password": ""}, headers=su)
    assert r.status_code == 422 and "password" in r.json()["detail"]
    r = client.post(M, json={**base, "name": "nokey", "auth": "key"}, headers=su)
    assert r.status_code == 422 and "key" in r.json()["detail"]
    assert client.post(M, json={**base, "name": "OK0"}, headers=su).status_code == 409


def test_local_commands_need_opt_in(client, su, monkeypatch):
    this = {"name": "This server", "local": True}
    monkeypatch.delenv("LOCAL_COMMANDS", raising=False)
    r = client.post(M, json=this, headers=su)
    assert r.status_code == 403 and "LOCAL_COMMANDS" in r.json()["detail"]
    monkeypatch.setenv("LOCAL_COMMANDS", "other-tenant")
    assert client.post(M, json=this, headers=su).status_code == 403
    monkeypatch.setenv("LOCAL_COMMANDS", f"other-tenant, {MAIN}")
    local = client.post(M, json=this, headers=su).json()
    body = {"name": "here", "machine_ids": [local["id"]], "steps": ["echo local-ok"]}
    job = client.post(J, json=body, headers=su).json()
    monkeypatch.delenv("LOCAL_COMMANDS")
    r = client.post(J, json={**body, "name": "there"}, headers=su)
    assert r.status_code == 422 and "LOCAL_COMMANDS" in r.json()["detail"]
    monkeypatch.setenv("LOCAL_COMMANDS", MAIN)
    r = run(client, su, job["id"])
    assert r["status"] == "ok" and "local-ok" in r["output"]


def test_schedule_due(client, su, stubs, monkeypatch):
    m = add_machine(client, su, stubs("a"))
    job = client.post(J, json={"name": "s", "machine_ids": [m["id"]], "steps": ["echo x"], "schedule": "0 3 * * *"},
                      headers=su).json()
    monkeypatch.setattr(vms, "_checked", datetime(2026, 1, 1, 2, 58))
    assert vms.due_jobs(datetime(2026, 1, 1, 2, 59)) == []
    assert vms.due_jobs(datetime(2026, 1, 1, 3, 0)) == [(MAIN, job["id"])]
    assert vms.due_jobs(datetime(2026, 1, 1, 3, 0)) == []  # once per minute
    client.put(f"{J}/{job['id']}", json={"name": "s", "machine_ids": [m["id"]], "steps": ["echo x"],
                                         "schedule": "0 3 * * *", "enabled": False}, headers=su)
    monkeypatch.setattr(vms, "_checked", datetime(2026, 1, 2, 2, 59))
    assert vms.due_jobs(datetime(2026, 1, 2, 3, 0)) == []


def test_machine_in_use_and_access(client, su, stubs):
    m = add_machine(client, su, stubs("a"))
    job = client.post(J, json={"name": "c", "machine_ids": [m["id"]], "steps": ["echo"]}, headers=su).json()
    r = client.delete(f"{M}/{m['id']}", headers=su)
    assert r.status_code == 409 and "c" in r.json()["detail"]
    assert client.post(J, json={"name": "x", "machine_ids": [999], "steps": ["echo"]}, headers=su).status_code == 422
    assert client.get(M).status_code == 401 and client.get(J).status_code == 401
    client.delete(f"{J}/{job['id']}", headers=su)
    assert client.delete(f"{M}/{m['id']}", headers=su).status_code == 204


def test_bulk_run_and_delete(client, su, stubs):
    m = add_machine(client, su, stubs("a"))
    ids = [client.post(J, json={"name": f"j{i}", "machine_ids": [m["id"]], "steps": ["echo hi"]}, headers=su).json()["id"]
           for i in range(3)]
    assert client.post(f"{J}/bulk", json={"ids": [], "action": "run"}, headers=su).status_code == 422
    r = client.post(f"{J}/bulk", json={"ids": ids + [999], "action": "run"}, headers=su).json()
    assert r["done"] == 3 and r["skipped"] == []
    for i in ids:
        runs = client.get(f"{J}/{i}/runs", headers=su).json()
        assert len(runs) == 1 and wait(client, su, i, runs[0]["id"])["status"] == "ok"
    r = client.post(f"{J}/bulk", json={"ids": ids[:2], "action": "delete"}, headers=su).json()
    assert r["done"] == 2 and [j["id"] for j in client.get(J, headers=su).json()] == ids[2:]


def test_secrets_never_in_audit_or_list(client, su):
    body = {"name": "k", "host": "10.0.0.9", "username": "u", "auth": "key", "private_key": "-----BEGIN X-----",
            "key_passphrase": "PhraseX", "password": PW}
    m = client.post(M, json=body, headers=su).json()
    text = str(client.get("/api/audit", headers=su).json()) + str(client.get(M, headers=su).json()) + str(m)
    assert "BEGIN X" not in text and PW not in text and "PhraseX" not in text
    assert m["private_key_set"] and m["key_passphrase_set"]
