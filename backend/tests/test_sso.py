import base64
import json
import time
from urllib.parse import parse_qs, urlsplit

import pytest
from conftest import auth
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from app import sso

CONF = {"enabled": True, "domain": "team.eu.auth0.com", "client_id": "abc123", "client_secret": "s3cret",
        "connection": "", "label": "Sign in with Company SSO"}


@pytest.fixture(scope="module")
def org(client):
    su = auth(client.token)
    body = {"slug": "ssoorg", "name": "SSO Org", "admin_username": "sso-admin", "admin_password": "Sso123456"}
    assert client.post("/api/tenants", json=body, headers=su).status_code == 201
    as_org = auth(client.token, "ssoorg")
    r = client.post("/api/users", json={"username": "sso-user", "email": "Ann@Example.com", "password": "User12345"},
                    headers=as_org)
    assert r.status_code == 201
    return as_org


def test_settings_keep_secret_hidden(client, org):
    su = auth(client.token)
    assert client.get("/api/auth/sso").json() == {"enabled": False}
    bad = client.put("/api/settings/auth0", json={**CONF, "client_secret": None}, headers=su)
    assert bad.status_code == 422  # cannot turn on without a secret
    r = client.put("/api/settings/auth0", json={**CONF, "domain": "https://Team.eu.auth0.com/"}, headers=su)
    assert r.status_code == 200
    out = r.json()
    assert out["domain"] == "team.eu.auth0.com" and out["has_secret"] is True and "client_secret" not in out
    assert out["callback_url"].endswith("/api/auth/sso/callback") and out["login_url"].endswith("/login")
    assert out["logout_url"].endswith("/") and out["origin"] and not out["origin"].endswith("/")
    r = client.get("/api/auth/sso/logout", follow_redirects=False)
    url = urlsplit(r.headers["location"])
    q = {k: v[0] for k, v in parse_qs(url.query).items()}
    assert url.netloc == "team.eu.auth0.com" and url.path == "/v2/logout"
    assert q["client_id"] == "abc123" and q["returnTo"].endswith("/")
    # None keeps the saved secret
    assert client.put("/api/settings/auth0", json={**CONF, "client_secret": None}, headers=su).json()["has_secret"]
    # Common for all tenants and shows no tenant
    assert client.get("/api/auth/sso").json() == {"enabled": True, "label": "Sign in with Company SSO"}
    tenant_admin = client.post("/api/auth/login", json={"username": "sso-admin", "password": "Sso123456"}).json()["token"]
    client.post("/api/auth/password", json={"current": "Sso123456", "new": "Sso1234567"}, headers=auth(tenant_admin))
    assert client.get("/api/settings/auth0", headers=auth(tenant_admin)).status_code == 403
    assert client.put("/api/settings/auth0", json={**CONF, "domain": "not a domain"}, headers=su).status_code == 422


def test_settings_need_admin(client, org):
    token = client.post("/api/auth/login", json={"username": "sso-user", "password": "User12345"}).json()["token"]
    client.post("/api/auth/password", json={"current": "User12345", "new": "User123456"}, headers=auth(token))
    assert client.get("/api/settings/auth0", headers=auth(token)).status_code == 403
    assert client.put("/api/settings/auth0", json=CONF, headers=auth(token)).status_code == 403
    assert client.get("/api/settings/auth0").status_code == 401


def _start(client) -> tuple[dict, str]:
    r = client.get("/api/auth/sso/login", follow_redirects=False)
    assert r.status_code == 303
    url = urlsplit(r.headers["location"])
    assert url.scheme == "https" and url.netloc == "team.eu.auth0.com" and url.path == "/authorize"
    q = {k: v[0] for k, v in parse_qs(url.query).items()}
    assert q["client_id"] == "abc123" and q["code_challenge_method"] == "S256"
    assert q["redirect_uri"].endswith("/api/auth/sso/callback")
    return q, r.cookies.get(sso.STATE_COOKIE)


def test_login_flow_matches_user_by_email(client, org, monkeypatch):
    client.put("/api/settings/auth0", json=CONF, headers=auth(client.token))
    q, cookie = _start(client)
    assert cookie
    seen = {}

    def fake_exchange(request, c, code, saved):
        seen.update(code=code, nonce=saved["n"])
        return {"email": "ann@example.com", "email_verified": True}

    monkeypatch.setattr(sso, "_exchange", fake_exchange)
    client.cookies.set(sso.STATE_COOKIE, cookie, path="/api/auth/sso")
    r = client.get("/api/auth/sso/callback", params={"code": "c1", "state": q["state"]}, follow_redirects=False)
    assert r.status_code == 303 and r.headers["location"].startswith("/login#sso=")
    assert seen == {"code": "c1", "nonce": q["nonce"]}
    token = parse_qs(r.headers["location"].split("#", 1)[1])["sso"][0]
    me = client.get("/api/auth/me", headers=auth(token)).json()
    assert me["username"] == "sso-user" and me["tenant"] == "ssoorg"  # found in its own tenant
    client.cookies.clear()


def test_callback_rejects_bad_state_and_unknown_email(client, org, monkeypatch):
    client.put("/api/settings/auth0", json=CONF, headers=auth(client.token))
    monkeypatch.setattr(sso, "_exchange", lambda *a: {"email": "nobody@example.com", "email_verified": True})
    # no cookie
    r = client.get("/api/auth/sso/callback", params={"code": "c", "state": "x"}, follow_redirects=False)
    assert "sso_error=" in r.headers["location"]
    # forged plain-text cookie is ignored
    forged = json.dumps({"s": "x", "n": "n", "v": "v", "x": time.time() + 60})
    client.cookies.set(sso.STATE_COOKIE, forged, path="/api/auth/sso")
    r = client.get("/api/auth/sso/callback", params={"code": "c", "state": "x"}, follow_redirects=False)
    assert "too+long" in r.headers["location"]
    # state mismatch
    q, cookie = _start(client)
    client.cookies.set(sso.STATE_COOKIE, cookie, path="/api/auth/sso")
    r = client.get("/api/auth/sso/callback", params={"code": "c", "state": "wrong"}, follow_redirects=False)
    assert "does+not+match" in r.headers["location"]
    # unknown email
    q, cookie = _start(client)
    client.cookies.set(sso.STATE_COOKIE, cookie, path="/api/auth/sso")
    r = client.get("/api/auth/sso/callback", params={"code": "c", "state": q["state"]}, follow_redirects=False)
    assert "not+have+access" in r.headers["location"] and "org=" not in r.headers["location"]
    client.cookies.clear()


def _b64(data) -> str:
    raw = data if isinstance(data, bytes) else json.dumps(data).encode()
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def test_verify_id_token(monkeypatch):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    nums = key.public_key().public_numbers()
    jwk = {"kty": "RSA", "kid": "k1", "n": _b64(nums.n.to_bytes(256, "big")), "e": _b64(nums.e.to_bytes(3, "big"))}
    monkeypatch.setattr(sso, "_keys", lambda domain, force=False: [jwk])
    now = time.time()

    def token(**claims) -> str:
        body = {"iss": "https://team.eu.auth0.com/", "aud": "abc123", "exp": now + 300, "iat": now, "nonce": "n1",
                **claims}
        signing = f"{_b64({'alg': 'RS256', 'kid': 'k1'})}.{_b64(body)}"
        sig = key.sign(signing.encode(), padding.PKCS1v15(), hashes.SHA256())
        return f"{signing}.{_b64(sig)}"

    assert sso.verify_id_token(token(email="a@b.c"), "n1", CONF)["email"] == "a@b.c"
    for bad, nonce in ((token(aud="other"), "n1"), (token(iss="https://evil/"), "n1"), (token(exp=now - 600), "n1"),
                       (token(), "other-nonce"), (token()[:-4] + "AAAA", "n1")):
        with pytest.raises(sso.SsoError):
            sso.verify_id_token(bad, nonce, CONF)
