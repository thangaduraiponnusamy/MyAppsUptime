"""VMs: machines reached over SSH, and command or backup jobs run on them on a cron schedule or on demand."""
import asyncio
import base64
import hashlib
import io
import ipaddress
import logging
import os
import re
import shutil
import socket
import stat
import subprocess
import tarfile
import tempfile
import threading
import time
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path, PurePosixPath
from typing import Literal

import paramiko
from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field, field_validator, model_validator
from sqlalchemy import delete, func, select

from . import access, backup, notifier, tenancy
from .auth import Principal, require_admin, require_user
from .models import Machine, Monitor, NotificationChannel, Project, VmJob, VmJobRun, aware, utcnow

log = logging.getLogger(__name__)
machines_api = APIRouter(prefix="/api/machines")
# Tenant admins see every job of their tenant; users the Automation feature is shared with see jobs of their projects
jobs_api = APIRouter(prefix="/api/vm-jobs")

HOST = re.compile(r"^(?=.{1,253}$)([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$")
SECRET_FIELDS = ("password", "private_key", "key_passphrase")
MAX_OUTPUT = 50_000
KEEP_RUNS = 50
_running: set[tuple[str, int]] = set()  # (tenant, job id)
_checking: set[tuple[str, int]] = set()  # (tenant, machine id)
_guard = threading.Lock()
_checked: datetime | None = None


class VmError(Exception):
    pass


def local_commands(slug: str) -> bool:
    """This server itself (commands, its files, the app backup) is off unless the operator allows it:
    LOCAL_COMMANDS=true for every tenant, or a comma list of tenant IDs."""
    value = os.getenv("LOCAL_COMMANDS", "").strip().lower()
    if value in ("1", "true", "yes"):
        return True
    return tenancy.canonical(slug) in {s.strip() for s in value.split(",") if s.strip()}


LOCAL_OFF = "This server is off for your tenant (the operator sets LOCAL_COMMANDS to allow it)"


def _db(slug: str):
    return tenancy.session_for(slug)


# ---------- cron ----------

LIMITS = [(0, 59), (0, 23), (1, 31), (1, 12)]


def _field(text: str, low: int, high: int) -> set[int]:
    out: set[int] = set()
    for part in text.split(","):
        rng, _, step = part.partition("/")
        if rng == "*":
            a, b = low, high
        elif "-" in rng:
            a, b = (int(x) for x in rng.split("-", 1))
        else:
            a = b = int(rng)
            if step:
                b = high
        if not (low <= a <= b <= high) or int(step or 1) < 1:
            raise ValueError
        out.update(range(a, b + 1, int(step or 1)))
    return out


def parse_cron(expr: str) -> list[set[int]]:
    parts = expr.split()
    if len(parts) != 5:
        raise ValueError("Use 5 fields: minute hour day month weekday, e.g. 0 3 * * *")
    try:
        fields = [_field(p, lo, hi) for p, (lo, hi) in zip(parts[:4], LIMITS)]
        fields.append({d % 7 for d in _field(parts[4], 0, 7)})  # 0 and 7 are Sunday
    except ValueError:
        raise ValueError(f"Not a valid cron schedule: {expr}") from None
    return fields


def cron_match(fields: list[set[int]], at: datetime) -> bool:
    return (at.minute in fields[0] and at.hour in fields[1] and at.day in fields[2] and at.month in fields[3]
            and (at.weekday() + 1) % 7 in fields[4])


def next_run(expr: str, after: datetime) -> datetime | None:
    fields = parse_cron(expr)
    at = after.replace(second=0, microsecond=0) + timedelta(minutes=1)
    for _ in range(366 * 24 * 60):
        if cron_match(fields, at):
            return at
        at += timedelta(minutes=1)
    return None


# ---------- input ----------

def _clean_dir(value: str) -> str:
    value = value.strip()
    if not value or "\n" in value or "\x00" in value or ".." in PurePosixPath(value.replace("\\", "/")).parts:
        raise ValueError("Enter a folder without ..")
    return value


class MachineIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    local: bool = False
    host: str = Field(default="", max_length=253)
    port: int = Field(default=22, ge=1, le=65535)
    username: str = Field(default="", max_length=64)
    auth: Literal["password", "key"] = "password"
    password: str | None = Field(default=None, max_length=200)  # empty keeps the saved value
    private_key: str | None = Field(default=None, max_length=20000)
    key_passphrase: str | None = Field(default=None, max_length=200)
    check_minutes: int = Field(default=5, ge=0, le=1440)
    project_ids: list[int] = Field(default_factory=list, max_length=200)  # jobs of these projects may use it

    @field_validator("host")
    @classmethod
    def check_host(cls, value: str) -> str:
        value = value.strip()
        if not value:
            return value
        try:
            return str(ipaddress.ip_address(value.strip("[]")))
        except ValueError:
            last = value.rstrip(".").rsplit(".", 1)[-1]
            if re.fullmatch(r"[\d.]+", value) or last.isdigit() or not HOST.match(value):
                raise ValueError("Enter a valid IP address or DNS name") from None
            return value.lower()

    @field_validator("username")
    @classmethod
    def check_user(cls, value: str) -> str:
        value = value.strip()
        if value and not re.fullmatch(r"[A-Za-z0-9._-]+", value):
            raise ValueError("User name: letters, numbers, dot, dash and underscore only")
        return value

    @model_validator(mode="after")
    def check_remote(self):
        if not self.local and not (self.host and self.username):
            raise ValueError("Server and user name are required")
        return self


class JobIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    kind: Literal["command", "backup"] = "command"
    project_id: int | None = None  # None = super admins only
    enabled: bool = True
    schedule: str = Field(default="", max_length=100)
    timeout_sec: int = Field(default=600, ge=10, le=86400)
    alert: bool = True
    machine_ids: list[int] = Field(default_factory=list, max_length=50)
    steps: list[str] = Field(default_factory=list, max_length=30)
    source: Literal["paths", "app"] = "paths"  # app = the MyAppsUptime backup, needs LOCAL_COMMANDS
    source_id: int | None = None
    paths: list[str] = Field(default_factory=list, max_length=50)
    dest_id: int | None = None
    dest_dir: str = Field(default="backups", max_length=200)
    keep: int = Field(default=14, ge=1, le=365)
    archive: Literal["tar.gz", "tar", "zip", "folder"] = "tar.gz"

    @field_validator("schedule")
    @classmethod
    def check_schedule(cls, value: str) -> str:
        value = " ".join(value.split())
        if value:
            parse_cron(value)
        return value

    @field_validator("steps")
    @classmethod
    def check_steps(cls, value: list[str]) -> list[str]:
        value = [s.strip() for s in value if s.strip() and not s.strip().startswith("#")]
        if any(len(s) > 2000 or "\x00" in s for s in value):
            raise ValueError("A step can have at most 2000 characters")
        return value

    @field_validator("paths")
    @classmethod
    def check_paths(cls, value: list[str]) -> list[str]:
        return [_clean_dir(p) for p in value if p.strip()]

    @field_validator("dest_dir")
    @classmethod
    def check_dest(cls, value: str) -> str:
        return _clean_dir(value)

    @model_validator(mode="after")
    def check_kind(self):
        if self.kind == "command":
            if not self.machine_ids:
                raise ValueError("Pick at least one server")
            if not self.steps:
                raise ValueError("Add at least one command")
        else:
            if self.dest_id is None:
                raise ValueError("Pick the server to copy to")
            if self.source == "paths" and (self.source_id is None or not self.paths):
                raise ValueError("Pick the server to copy from and at least one folder or file")
        return self


# ---------- output ----------

def fingerprint(host_key: str) -> str:
    if not host_key:
        return ""
    blob = base64.b64decode(host_key.split()[1])
    return "SHA256:" + base64.b64encode(hashlib.sha256(blob).digest()).decode().rstrip("=")


def machine_out(m: Machine) -> dict:
    return {"id": m.id, "name": m.name, "local": m.local, "host": m.host, "port": m.port, "username": m.username,
            "auth": m.auth, "check_minutes": m.check_minutes, "status": m.status, "last_checked": aware(m.last_checked),
            "last_message": m.last_message, "host_key": fingerprint(m.host_key),
            "password_set": bool(m.password), "private_key_set": bool(m.private_key),
            "key_passphrase_set": bool(m.key_passphrase), "project_ids": m.project_ids or []}


def server_out(m: Machine) -> dict:
    """What users of shared jobs may see of a server: no address, user or key."""
    return {"id": m.id, "name": m.name, "local": m.local, "status": m.status, "project_ids": m.project_ids or []}


def _next(job: VmJob) -> str | None:
    if not (job.enabled and job.schedule):
        return None
    try:
        at = next_run(job.schedule, datetime.now())
    except ValueError:
        return None
    return at.astimezone().isoformat(timespec="minutes") if at else None


def run_out(r: VmJobRun, output: bool = False) -> dict:
    out = {"id": r.id, "job_id": r.job_id, "trigger": r.trigger, "status": r.status, "started_at": aware(r.started_at),
           "finished_at": aware(r.finished_at), "summary": r.summary}
    if output:
        out["output"] = r.output
    return out


def job_out(db, job: VmJob) -> dict:
    last = db.scalars(select(VmJobRun).where(VmJobRun.job_id == job.id).order_by(VmJobRun.id.desc()).limit(1)).first()
    return {**{c.name: getattr(job, c.name) for c in VmJob.__table__.columns}, "last_run": aware(job.last_run),
            "next_run": _next(job),
            "running": (tenancy.tenant_of(db), job.id) in _running, "last": run_out(last) if last else None}


# ---------- SSH ----------

def _pkey(text: str, passphrase: str):
    for kind in (paramiko.Ed25519Key, paramiko.ECDSAKey, paramiko.RSAKey):
        try:
            return kind.from_private_key(io.StringIO(text.strip() + "\n"), password=passphrase or None)
        except paramiko.PasswordRequiredException:
            raise VmError("The SSH key needs its passphrase") from None
        except (paramiko.SSHException, ValueError):
            continue
    raise VmError("SSH key not readable (use an OpenSSH or PEM private key)")


def connect(m: Machine, trust_new: bool = False) -> tuple[paramiko.SSHClient, str]:
    if m.auth == "password" and not m.password:
        raise VmError(f"{m.name}: no password saved")
    if m.auth == "key" and not m.private_key:
        raise VmError(f"{m.name}: no SSH key saved")
    client = paramiko.SSHClient()
    entry = f"[{m.host}]:{m.port}" if m.port != 22 else m.host
    if m.host_key:
        kind, data = m.host_key.split()[:2]
        client.get_host_keys().add(entry, kind, paramiko.PKey.from_type_string(kind, base64.b64decode(data)))
        client.set_missing_host_key_policy(paramiko.RejectPolicy())
    elif trust_new:
        client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    else:
        raise VmError(f"{m.name}: server not trusted yet. Click Test on the server first.")
    kw = {"hostname": m.host, "port": m.port, "username": m.username, "timeout": 15, "banner_timeout": 15,
          "auth_timeout": 15, "allow_agent": False, "look_for_keys": False}
    if m.auth == "key":
        kw["pkey"] = _pkey(m.private_key, m.key_passphrase)
    else:
        kw["password"] = m.password
    try:
        client.connect(**kw)
    except paramiko.BadHostKeyException:
        raise VmError(f"{m.name}: server key changed. If expected, click Forget server key and Test again.") from None
    except paramiko.AuthenticationException:
        raise VmError(f"{m.name}: sign-in failed (wrong user name, password or key)") from None
    except (paramiko.SSHException, OSError) as exc:
        raise VmError(f"{m.name}: cannot connect: {type(exc).__name__}: {str(exc)[:150]}") from None
    key = client.get_transport().get_remote_server_key()
    return client, f"{key.get_name()} {key.get_base64()}"


def _exec_remote(client: paramiko.SSHClient, cmd: str, timeout: int) -> tuple[int, str]:
    chan = client.get_transport().open_session(timeout=15)
    chan.set_combine_stderr(True)
    chan.settimeout(timeout)
    chan.exec_command(cmd)
    out = bytearray()
    deadline = time.monotonic() + timeout
    try:
        while True:
            data = chan.recv(65536)
            if not data:
                break
            if len(out) < MAX_OUTPUT:
                out += data
            if time.monotonic() > deadline:
                raise socket.timeout
        code = chan.recv_exit_status()
    except socket.timeout:
        chan.close()
        return 124, out.decode(errors="replace") + f"\n[timed out after {timeout} s]"
    return code, out.decode(errors="replace")


def _exec_local(cmd: str, timeout: int) -> tuple[int, str]:
    try:
        p = subprocess.run(cmd, shell=True, capture_output=True, timeout=timeout)  # noqa: S602  super admin, opt-in
    except subprocess.TimeoutExpired:
        return 124, f"[timed out after {timeout} s]"
    return p.returncode, (p.stdout + p.stderr).decode(errors="replace")[:MAX_OUTPUT]


def _mkdirs(sftp: paramiko.SFTPClient, path: str) -> None:
    current = "/" if path.startswith("/") else ""
    for part in [p for p in path.split("/") if p]:
        current = f"{current}{part}" if current in ("", "/") else f"{current}/{part}"
        try:
            sftp.stat(current)
        except FileNotFoundError:
            sftp.mkdir(current)


# ---------- machines ----------

def check_machine(slug: str, machine_id: int, trust_new: bool = False) -> Machine:
    """Sign in once; updates status (and stores the server key on first trust)."""
    with _db(slug) as db:
        m = db.get(Machine, machine_id)
        if m is None:
            raise VmError("Server not found")
        before = m.status
        if m.local:
            ok, msg = (True, "This server") if local_commands(slug) else (False, LOCAL_OFF)
        else:
            try:
                client, host_key = connect(m, trust_new)
                client.close()
                if not m.host_key:
                    m.host_key = host_key
                ok, msg = True, f"Signed in as {m.username}"
            except VmError as exc:
                ok, msg = False, str(exc)
        m.status, m.last_message, m.last_checked = ("up" if ok else "down"), msg[:300], utcnow()
        db.commit()
        db.refresh(m)
        db.expunge(m)
    if before in ("up", "down") and before != m.status:
        alert(slug, f"Server {m.name}", m.status, msg)
    if not ok and trust_new:
        raise VmError(msg)
    return m


def check_file(slug: str, machine_id: int | None, path: str):
    """File watcher: size and change time of a file or folder on a saved server (the value changes when it does)."""
    from .checks import CheckResult
    start = time.perf_counter()
    with _db(slug) as db:
        m = db.get(Machine, machine_id) if machine_id else None
        if m is None:
            return CheckResult("down", None, "Pick a server for this file")
        try:
            if m.local:
                if not local_commands(slug):
                    return CheckResult("down", None, LOCAL_OFF)
                st = os.stat(path)
            else:
                client, _ = connect(m)
                try:
                    st = client.open_sftp().stat(path)
                finally:
                    client.close()
        except FileNotFoundError:
            return CheckResult("down", None, f"{path} not found on {m.name}")
        except PermissionError:
            return CheckResult("down", None, f"No permission to read {path} on {m.name}")
        except (VmError, OSError, paramiko.SSHException) as exc:
            return CheckResult("down", None, str(exc)[:300])
    when = datetime.fromtimestamp(int(st.st_mtime or 0), tz=timezone.utc)
    kind = "Folder" if stat.S_ISDIR(st.st_mode or 0) else f"{st.st_size or 0:,} bytes"
    return CheckResult("up", round((time.perf_counter() - start) * 1000, 1),
                       f"{kind}, changed {when:%Y-%m-%d %H:%M} UTC", value=f"{st.st_size or 0}:{int(st.st_mtime or 0)}")


# ---------- jobs ----------

def _slug(name: str, job_id: int) -> str:
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:40] or f"job{job_id}"


class _Log:
    def __init__(self) -> None:
        self.parts: list[str] = []
        self.size = 0

    def add(self, text: str) -> None:
        if self.size < MAX_OUTPUT:
            self.parts.append(text[:MAX_OUTPUT - self.size])
            self.size += len(text)

    def text(self) -> str:
        return "".join(self.parts) + ("\n[output cut]" if self.size > MAX_OUTPUT else "")


def _run_command(db, job: VmJob, out: _Log) -> tuple[bool, str]:
    failed = []
    for mid in job.machine_ids:
        m = db.get(Machine, mid)
        if m is None:
            failed.append(f"#{mid}")
            out.add(f"== server #{mid}: deleted ==\n")
            continue
        out.add(f"== {m.name} ==\n")
        client = None
        try:
            if m.local:
                if not local_commands(tenancy.tenant_of(db)):
                    raise VmError(LOCAL_OFF)
                runner = _exec_local
            else:
                client, _ = connect(m)
                runner = lambda cmd, t: _exec_remote(client, cmd, t)  # noqa: E731
            for step in job.steps:
                out.add(f"$ {step}\n")
                code, text = runner(step, job.timeout_sec)
                out.add(text if text.endswith("\n") or not text else text + "\n")
                if code != 0:
                    out.add(f"[exit {code}] stopped\n")
                    failed.append(m.name)
                    break
        except VmError as exc:
            out.add(f"{exc}\n")
            failed.append(m.name)
        except (paramiko.SSHException, OSError) as exc:
            out.add(f"{type(exc).__name__}: {exc}\n")
            failed.append(m.name)
        finally:
            if client:
                client.close()
    n = len(job.machine_ids)
    if failed:
        return False, f"Failed on {len(failed)} of {n}: {', '.join(failed)}"[:300]
    return True, f"OK on {n} server{'s' if n != 1 else ''}"


def _add_remote(arch: "_Archive", sftp: paramiko.SFTPClient, path: str, arc: str, out: _Log) -> int:
    attr = sftp.stat(path)
    if stat.S_ISDIR(attr.st_mode):
        count = 0
        for child in sorted(sftp.listdir_attr(path), key=lambda a: a.filename):
            if stat.S_ISLNK(child.st_mode or 0):
                continue
            count += _add_remote(arch, sftp, f"{path.rstrip('/')}/{child.filename}", _join(arc, child.filename), out)
        return count
    if not stat.S_ISREG(attr.st_mode) or PurePosixPath(path).name == "secret.key":
        return 0
    with sftp.open(path, "rb") as f:
        f.prefetch()
        arch.add_stream(arc or PurePosixPath(path).name, f, attr.st_size, attr.st_mtime or 0, (attr.st_mode or 0o644) & 0o777)
    return 1


def _add_local(arch: "_Archive", path: Path, arc: str) -> int:
    if path.is_dir():
        return sum(_add_local(arch, p, _join(arc, p.name)) for p in sorted(path.iterdir()) if not p.is_symlink())
    if not path.is_file() or path.name == "secret.key":  # the app key never leaves this server
        return 0
    arch.add_file(path, arc or path.name)
    return 1


EXTENSIONS = {"tar.gz": ".tar.gz", "tar": ".tar", "zip": ".zip", "folder": ""}
ZIP_EPOCH = 315619200  # 1980-01-02, zip cannot store older dates


class _Archive:
    """One writer for .tar.gz, .tar, .zip and a plain folder."""

    def __init__(self, target: Path, fmt: str) -> None:
        self.zip = self.tar = self.dir = None
        if fmt == "folder":
            self.dir = target
            target.mkdir()
        elif fmt == "zip":
            self.zip = zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED, allowZip64=True)
        else:
            self.tar = tarfile.open(target, "w:gz" if fmt == "tar.gz" else "w")

    def __enter__(self) -> "_Archive":
        return self

    def __exit__(self, *exc) -> None:
        if self.zip or self.tar:
            (self.zip or self.tar).close()

    def _path(self, arc: str) -> Path:
        path = (self.dir / arc).resolve()
        if not path.is_relative_to(self.dir.resolve()):
            raise VmError(f"{arc}: path goes outside the backup folder")
        path.parent.mkdir(parents=True, exist_ok=True)
        return path

    def add_stream(self, arc: str, f, size: int, mtime: float, mode: int) -> None:
        if self.dir:
            path = self._path(arc)
            with path.open("wb") as w:
                shutil.copyfileobj(f, w, 1024 * 1024)
            os.utime(path, (mtime, mtime))
            return
        if self.zip:
            info = zipfile.ZipInfo(arc, time.localtime(max(mtime, ZIP_EPOCH))[:6])
            info.external_attr = (stat.S_IFREG | mode) << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            with self.zip.open(info, "w", force_zip64=size > 2**31) as w:
                shutil.copyfileobj(f, w, 1024 * 1024)
            return
        info = tarfile.TarInfo(arc)
        info.size, info.mtime, info.mode = size, mtime, mode
        self.tar.addfile(info, f)

    def add_file(self, path: Path, arc: str) -> None:
        if self.dir:
            shutil.copy2(path, self._path(arc))
        elif self.zip:
            self.zip.write(path, arc)
        else:
            self.tar.add(path, arcname=arc, recursive=False)


def _join(arc: str, name: str) -> str:
    return f"{arc}/{name}" if arc else name


def _arcs(paths: list[str]) -> list[str]:
    """One path: its contents go to the top of the backup. More paths: each under its own last folder name."""
    if len(paths) == 1:
        return [""]
    out: list[str] = []
    for p in paths:
        base = PurePosixPath(p.replace("\\", "/").rstrip("/")).name or "root"
        name, i = base, 2
        while name in out:
            name, i = f"{base}-{i}", i + 1
        out.append(name)
    return out


def _pack(db, job: VmJob, target: Path, out: _Log) -> int:
    count = 0
    allowed = local_commands(tenancy.tenant_of(db))
    with _Archive(target, job.archive or "tar.gz") as tar:
        if job.source == "app":
            if not allowed:
                raise VmError(LOCAL_OFF)
            if not backup.supported():
                raise VmError("MyAppsUptime backups work with SQLite databases only")
            if backup.due():
                backup.run()
            latest = backup.list_all()[0]["name"]
            out.add(f"MyAppsUptime backup {latest}\n")
            return _add_local(tar, backup.backup_dir() / latest, f"myappsuptime/{latest}")
        src = db.get(Machine, job.source_id)
        if src is None:
            raise VmError("The server to copy from was deleted")
        out.add(f"Reading from {src.name}\n")
        if src.local:
            if not allowed:
                raise VmError(LOCAL_OFF)
            for p, arc in zip(job.paths, _arcs(job.paths)):
                path = Path(p)
                if not path.exists():
                    raise VmError(f"{p}: not found on this server")
                n = _add_local(tar, path, arc)
                out.add(f"  {p}: {n} files\n")
                count += n
            return count
        client, _ = connect(src)
        try:
            sftp = client.open_sftp()
            for p, arc in zip(job.paths, _arcs(job.paths)):
                try:
                    n = _add_remote(tar, sftp, p, arc, out)
                except FileNotFoundError:
                    raise VmError(f"{p}: not found on {src.name}") from None
                out.add(f"  {p}: {n} files\n")
                count += n
        finally:
            client.close()
    return count


def _put_tree(sftp: paramiko.SFTPClient, local: Path, remote: str) -> None:
    sftp.mkdir(remote)
    for p in sorted(local.iterdir()):
        if p.is_dir():
            _put_tree(sftp, p, f"{remote}/{p.name}")
        else:
            sftp.put(str(p), f"{remote}/{p.name}")


def _remove_remote(sftp: paramiko.SFTPClient, path: str) -> None:
    if stat.S_ISDIR(sftp.stat(path).st_mode):
        for child in sftp.listdir_attr(path):
            _remove_remote(sftp, f"{path}/{child.filename}")
        sftp.rmdir(path)
    else:
        sftp.remove(path)


def _deliver(db, job: VmJob, local: Path, name: str, out: _Log) -> None:
    dest = db.get(Machine, job.dest_id)
    if dest is None:
        raise VmError("The server to copy to was deleted")
    pattern = re.compile(rf"^{re.escape(_slug(job.name, job.id))}-\d{{4}}-\d{{2}}-\d{{2}}_\d{{6}}(\.(tar\.gz|tar|zip))?$")
    out.add(f"Writing to {dest.name}:{job.dest_dir}/{name}\n")
    if dest.local:
        if not local_commands(tenancy.tenant_of(db)):
            raise VmError(LOCAL_OFF)
        folder = Path(job.dest_dir)
        if not folder.is_absolute():
            raise VmError("On this server the folder to copy to must be a full path")
        folder.mkdir(parents=True, exist_ok=True)
        partial = folder / f".{name}.partial"
        if local.is_dir():
            shutil.rmtree(partial, ignore_errors=True)
            shutil.copytree(local, partial)
        else:
            shutil.copyfile(local, partial)
        partial.replace(folder / name)
        old = sorted((p.name for p in folder.iterdir() if pattern.match(p.name)), reverse=True)[job.keep:]
        for n in old:
            if (folder / n).is_dir():
                shutil.rmtree(folder / n)
            else:
                (folder / n).unlink()
    else:
        client, _ = connect(dest)
        try:
            sftp = client.open_sftp()
            _mkdirs(sftp, job.dest_dir)
            partial = f"{job.dest_dir}/.{name}.partial"
            if local.is_dir():
                _put_tree(sftp, local, partial)
            else:
                sftp.put(str(local), partial)
            sftp.posix_rename(partial, f"{job.dest_dir}/{name}")
            old = sorted((n for n in sftp.listdir(job.dest_dir) if pattern.match(n)), reverse=True)[job.keep:]
            for n in old:
                _remove_remote(sftp, f"{job.dest_dir}/{n}")
        finally:
            client.close()
    if old:
        out.add(f"Deleted {len(old)} older copies (keep {job.keep})\n")


def _run_backup(db, job: VmJob, out: _Log) -> tuple[bool, str]:
    name = f"{_slug(job.name, job.id)}-{datetime.now():%Y-%m-%d_%H%M%S}{EXTENSIONS.get(job.archive, '.tar.gz')}"
    with tempfile.TemporaryDirectory() as tmp:
        local = Path(tmp) / name
        files = _pack(db, job, local, out)
        size = sum(p.stat().st_size for p in local.rglob("*") if p.is_file()) if local.is_dir() else local.stat().st_size
        size_kb = round(size / 1024)
        out.add(f"Packed {files} files, {size_kb} KB\n")
        _deliver(db, job, local, name, out)
    return True, f"{name} ({size_kb} KB, {files} files)"


def _execute(slug: str, job_id: int, run_id: int) -> None:
    out = _Log()
    started = time.monotonic()
    notify = None
    try:
        with _db(slug) as db:
            job = db.get(VmJob, job_id)
            before = job.status
            try:
                ok, summary = (_run_command if job.kind == "command" else _run_backup)(db, job, out)
            except VmError as exc:
                ok, summary = False, str(exc)
                out.add(f"{exc}\n")
            except (paramiko.SSHException, OSError, tarfile.TarError, zipfile.BadZipFile, zipfile.LargeZipFile) as exc:
                ok, summary = False, f"{type(exc).__name__}: {str(exc)[:200]}"
                out.add(f"{summary}\n")
            run = db.get(VmJobRun, run_id)
            run.status = "ok" if ok else "failed"
            run.summary, run.finished_at = summary[:300], utcnow()
            run.output = out.text() + f"\n[{run.status} in {time.monotonic() - started:.1f} s]"
            job.status, job.last_run = run.status, run.started_at
            old = db.scalars(select(VmJobRun.id).where(VmJobRun.job_id == job_id)
                             .order_by(VmJobRun.id.desc()).offset(KEEP_RUNS)).all()
            if old:
                db.execute(delete(VmJobRun).where(VmJobRun.id.in_(old)))
            if job.alert and (not ok or before == "failed"):
                notify = (f"Job {job.name}", "up" if ok else "down", summary)
            db.commit()
    except Exception:
        log.exception("Job %s/%s failed", slug, job_id)
    finally:
        with _guard:
            _running.discard((slug, job_id))
    if notify:
        alert(slug, *notify)


def start_job(slug: str, job_id: int, trigger: str = "manual") -> VmJobRun:
    key = (slug, job_id)
    with _guard:
        if key in _running:
            raise VmError("This job is already running")
        _running.add(key)
    try:
        with _db(slug) as db:
            job = db.get(VmJob, job_id)
            if job is None:
                raise VmError("Job not found")
            run = VmJobRun(job_id=job_id, trigger=trigger, status="running", started_at=utcnow())
            db.add(run)
            job.status = "running"
            db.commit()
            db.refresh(run)
            db.expunge(run)
    except Exception:
        with _guard:
            _running.discard(key)
        raise
    threading.Thread(target=_execute, args=(slug, job_id, run.id), daemon=True, name=f"vm-job-{slug}-{job_id}").start()
    return run


# ---------- alerts and schedule ----------

def alert(slug: str, name: str, state: str, message: str) -> None:
    """Send to the tenant's channels that have no team or tag filter."""
    try:
        from .scheduler import deliver, tenant_config
        with _db(slug) as db:
            channels = [c for c in db.scalars(select(NotificationChannel).where(NotificationChannel.active.is_(True)))
                        if not c.tags and not c.project_ids]
            general, smtp = tenant_config(db, slug)
        a = notifier.Alert(monitor=name, status=state, message=message[:300], **notifier.alert_context(general))
        asyncio.run(deliver(slug, None, channels, a, [], smtp))
    except Exception:
        log.exception("Alert for %s failed", name)


def due_jobs(now: datetime | None = None) -> list[tuple[str, int]]:
    """(tenant, job) whose cron minute passed since the last call (server local time, at most 1 hour back)."""
    global _checked
    now = (now or datetime.now()).replace(second=0, microsecond=0)
    if _checked == now:
        return []
    start, _checked = _checked or now - timedelta(minutes=1), now
    out = []
    for slug in tenancy.slugs():
        with _db(slug) as db:
            jobs = db.scalars(select(VmJob).where(VmJob.enabled.is_(True), VmJob.schedule != "")).all()
        for job in jobs:
            try:
                fields = parse_cron(job.schedule)
            except ValueError:
                continue
            at = max(start, now - timedelta(hours=1)) + timedelta(minutes=1)
            while at <= now:
                if cron_match(fields, at):
                    out.append((slug, job.id))
                    break
                at += timedelta(minutes=1)
    return out


def due_machines() -> list[tuple[str, int]]:
    now = utcnow()
    out = []
    for slug in tenancy.slugs():
        with _db(slug) as db:
            machines = db.scalars(select(Machine).where(Machine.check_minutes > 0, Machine.host_key != "")).all()
        out += [(slug, m.id) for m in machines if m.last_checked is None
                or now - aware(m.last_checked) >= timedelta(minutes=m.check_minutes)]
    return out


def _check_quietly(slug: str, machine_id: int) -> None:
    try:
        check_machine(slug, machine_id)
    except Exception:
        log.exception("Machine check %s/%s failed", slug, machine_id)
    finally:
        with _guard:
            _checking.discard((slug, machine_id))


def tick() -> None:
    """Called by the scheduler every few seconds."""
    for slug, job_id in due_jobs():
        try:
            start_job(slug, job_id, "schedule")
        except VmError as exc:
            log.warning("Scheduled job %s/%s skipped: %s", slug, job_id, exc)
    for key in due_machines():
        with _guard:
            if key in _checking:
                continue
            _checking.add(key)
        threading.Thread(target=_check_quietly, args=key, daemon=True).start()


# ---------- API ----------

def _bad(exc: Exception, code=status.HTTP_400_BAD_REQUEST):
    raise HTTPException(code, str(exc))


def _get(db, model, obj_id: int):
    obj = db.get(model, obj_id)
    if obj is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Not found")
    return obj


@machines_api.get("")
def list_machines(me: Principal = Depends(require_admin)):
    with _db(me.active) as db:
        return [machine_out(m) for m in db.scalars(select(Machine).order_by(Machine.name)).all()]


def _apply_machine(db, m: Machine, body: MachineIn) -> None:
    if body.local and not m.local and not local_commands(tenancy.tenant_of(db)):
        raise HTTPException(status.HTTP_403_FORBIDDEN, LOCAL_OFF)
    if body.local and db.scalar(select(Machine.id).where(Machine.local.is_(True), Machine.id != (m.id or 0))):
        raise HTTPException(status.HTTP_409_CONFLICT, "This server is already in the list")
    if db.scalar(select(Machine.id).where(func.lower(Machine.name) == body.name.strip().lower(), Machine.id != (m.id or 0))):
        raise HTTPException(status.HTTP_409_CONFLICT, "A server with this name already exists")
    body.project_ids = sorted(set(body.project_ids))
    if len(db.scalars(select(Project.id).where(Project.id.in_(body.project_ids))).all()) != len(body.project_ids):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Unknown project")
    if (body.host, body.port) != (m.host, m.port) or body.local != m.local:
        m.host_key, m.status = "", "pending"
    for k, v in body.model_dump().items():
        if k in SECRET_FIELDS and not v:
            continue  # keep the saved secret
        setattr(m, k, v)
    if m.local:
        m.host, m.username, m.password, m.private_key, m.key_passphrase = "", "", "", "", ""
    elif m.auth == "password" and not m.password:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Enter the password")
    elif m.auth == "key" and not m.private_key:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Paste the private key")


@machines_api.post("", status_code=status.HTTP_201_CREATED)
def create_machine(body: MachineIn, me: Principal = Depends(require_admin)):
    with _db(me.active) as db:
        m = Machine(host="", port=22, local=False)
        _apply_machine(db, m, body)
        db.add(m)
        db.commit()
        return machine_out(m)


@machines_api.put("/{machine_id}")
def update_machine(machine_id: int, body: MachineIn, me: Principal = Depends(require_admin)):
    with _db(me.active) as db:
        m = _get(db, Machine, machine_id)
        _apply_machine(db, m, body)
        db.commit()
        return machine_out(m)


@machines_api.delete("/{machine_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_machine(machine_id: int, me: Principal = Depends(require_admin)):
    with _db(me.active) as db:
        m = _get(db, Machine, machine_id)
        used = [j.name for j in db.scalars(select(VmJob)).all()
                if machine_id in (j.machine_ids or []) or machine_id in (j.source_id, j.dest_id)]
        if used:
            raise HTTPException(status.HTTP_409_CONFLICT, f"Used by jobs: {', '.join(used)}")
        watchers = db.scalars(select(Monitor.name).where(Monitor.type == "file", Monitor.machine_id == machine_id)).all()
        if watchers:
            raise HTTPException(status.HTTP_409_CONFLICT, f"Used by file watchers: {', '.join(watchers)}")
        db.delete(m)
        db.commit()


@machines_api.post("/{machine_id}/test")
def test_machine(machine_id: int, me: Principal = Depends(require_admin)):
    try:
        return machine_out(check_machine(me.active, machine_id, trust_new=True))
    except VmError as exc:
        _bad(exc)


@machines_api.post("/{machine_id}/forget-key")
def forget_key(machine_id: int, me: Principal = Depends(require_admin)):
    with _db(me.active) as db:
        m = _get(db, Machine, machine_id)
        m.host_key, m.status = "", "pending"
        db.commit()
        return machine_out(m)


def _check_job(db, body: JobIn, user: Principal) -> None:
    ids = body.machine_ids if body.kind == "command" else [i for i in (body.source_id, body.dest_id) if i is not None]
    machines = {i: db.get(Machine, i) for i in ids}
    if None in machines.values():
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Unknown server")
    if body.project_id is not None and db.get(Project, body.project_id) is None:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Unknown project")
    if not user.is_admin:
        if body.project_id not in (access.edit_projects(db, user) or set()):
            raise HTTPException(status.HTTP_403_FORBIDDEN, "Pick a project where you are a contributor")
        if any(body.project_id not in (m.project_ids or []) for m in machines.values()):
            raise HTTPException(status.HTTP_403_FORBIDDEN, "Pick only servers shared with this project")
        if body.kind == "backup" and body.source == "app":
            raise HTTPException(status.HTTP_403_FORBIDDEN, "Only an admin can back up the app")
    local = any(m.local for m in machines.values()) or (body.kind == "backup" and body.source == "app")
    if local and not local_commands(tenancy.tenant_of(db)):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, LOCAL_OFF)
    if body.kind == "backup" and machines[body.dest_id].local and not Path(body.dest_dir).is_absolute():
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "On this server the folder must be a full path")


def _jobs_user(user: Principal = Depends(require_user)) -> Principal:
    if not user.is_admin:
        with _db(user.active) as db:
            access.need(db, user, "automation")
    return user


def _job_for(db, user: Principal, job_id: int, change: bool = False) -> VmJob:
    """Readers see jobs of their projects; contributors may also change and run them."""
    job = _get(db, VmJob, job_id)
    if user.is_admin:
        return job
    allowed = access.edit_projects(db, user) if change else access.member_projects(db, user)
    if job.project_id is None or job.project_id not in (allowed or set()):
        if change:
            raise HTTPException(status.HTTP_403_FORBIDDEN, "You can only change jobs of projects where you are a contributor")
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Not found")
    return job


@jobs_api.get("")
def list_jobs(user: Principal = Depends(_jobs_user)):
    with _db(user.active) as db:
        jobs = db.scalars(select(VmJob).order_by(VmJob.name)).all()
        if not user.is_admin:
            mine = access.member_projects(db, user) or set()
            jobs = [j for j in jobs if j.project_id in mine]
        return [job_out(db, j) for j in jobs]


@jobs_api.get("/servers")
def list_servers(user: Principal = Depends(_jobs_user)):
    """Servers that jobs of the user's projects may use (names only)."""
    with _db(user.active) as db:
        servers = db.scalars(select(Machine).order_by(Machine.name)).all()
        if not user.is_admin:
            mine = access.member_projects(db, user) or set()
            servers = [m for m in servers if mine & set(m.project_ids or [])]
        return [server_out(m) for m in servers]


@jobs_api.post("", status_code=status.HTTP_201_CREATED)
def create_job(body: JobIn, user: Principal = Depends(_jobs_user)):
    with _db(user.active) as db:
        _check_job(db, body, user)
        job = VmJob(**body.model_dump())
        db.add(job)
        db.commit()
        return job_out(db, job)


@jobs_api.put("/{job_id}")
def update_job(job_id: int, body: JobIn, user: Principal = Depends(_jobs_user)):
    with _db(user.active) as db:
        job = _job_for(db, user, job_id, change=True)
        _check_job(db, body, user)
        for k, v in body.model_dump().items():
            setattr(job, k, v)
        db.commit()
        return job_out(db, job)


@jobs_api.delete("/{job_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_job(job_id: int, me: Principal = Depends(require_admin)):
    if (me.active, job_id) in _running:
        raise HTTPException(status.HTTP_409_CONFLICT, "Wait until the job has finished")
    with _db(me.active) as db:
        job = _get(db, VmJob, job_id)
        db.execute(delete(VmJobRun).where(VmJobRun.job_id == job_id))
        db.delete(job)
        db.commit()


@jobs_api.post("/{job_id}/run")
def run_job(job_id: int, user: Principal = Depends(_jobs_user)):
    with _db(user.active) as db:
        _job_for(db, user, job_id, change=True)
    try:
        return run_out(start_job(user.active, job_id))
    except VmError as exc:
        _bad(exc, status.HTTP_409_CONFLICT)


class JobBulk(BaseModel):
    ids: list[int] = Field(min_length=1, max_length=1000)
    action: Literal["run", "delete"]


@jobs_api.post("/bulk")
def bulk_jobs(body: JobBulk, user: Principal = Depends(_jobs_user)):
    """Run or delete many jobs at once. Running, unknown or not allowed jobs are skipped and named."""
    if body.action == "delete" and not user.is_admin:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Only an admin can delete jobs")
    done, skipped, todo = 0, [], []
    with _db(user.active) as db:
        allowed = None if user.is_admin else (access.edit_projects(db, user) or set())
        for job in db.scalars(select(VmJob).where(VmJob.id.in_(set(body.ids))).order_by(VmJob.name)).all():
            if allowed is not None and job.project_id not in allowed:
                skipped.append(f"{job.name}: not allowed")
            elif (user.active, job.id) in _running:
                skipped.append(f"{job.name}: already running")
            elif body.action == "delete":
                db.execute(delete(VmJobRun).where(VmJobRun.job_id == job.id))
                db.delete(job)
                done += 1
            else:
                todo.append((job.id, job.name))
        db.commit()
    for job_id, name in todo:
        try:
            start_job(user.active, job_id)
            done += 1
        except VmError as exc:
            skipped.append(f"{name}: {exc}")
    return {"done": done, "skipped": skipped}


@jobs_api.get("/{job_id}/runs")
def job_runs(job_id: int, user: Principal = Depends(_jobs_user)):
    with _db(user.active) as db:
        _job_for(db, user, job_id)
        rows = db.scalars(select(VmJobRun).where(VmJobRun.job_id == job_id).order_by(VmJobRun.id.desc())).all()
        return [run_out(r) for r in rows]


@jobs_api.get("/{job_id}/runs/{run_id}")
def job_run(job_id: int, run_id: int, user: Principal = Depends(_jobs_user)):
    with _db(user.active) as db:
        _job_for(db, user, job_id)
        r = _get(db, VmJobRun, run_id)
        if r.job_id != job_id:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Not found")
        return run_out(r, output=True)
