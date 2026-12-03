import base64
import json
import time
from urllib.parse import parse_qs, urlsplit

import pytest
from conftest import auth, new_tenant
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from app import sso

CONF = {"enabled": True, "domain": "team.eu.auth0.com", "client_id": "abc123", "client_secret": "s3cret",
        "connection": "", "label": "Sign in with Company SSO"}


@pytest.fixture(scope="module")
def org(client):
    as_org = new_tenant(client, "ssoorg")
    r = client.post("/api/users", json={"username": "ssouser", "email": "Ann@Example.com", "password": "User12345"},
                    headers=as_org)
    assert r.status_code == 201
    return as_org


@pytest.fixture
def auth0(monkeypatch):
    for key, name in sso.ENV.items():
        monkeypatch.setenv(name, CONF[key])


def test_settings_come_from_env(client, org, monkeypatch):
    assert client.get("/api/auth/sso").json() == {"enabled": False}
    monkeypatch.setenv("AUTH0_DOMAIN", "https://Team.eu.auth0.com/")
    monkeypatch.setenv("AUTH0_CLIENT_ID", "abc123")
    assert client.get("/api/auth/sso").json() == {"enabled": False}  # no secret yet
    monkeypatch.setenv("AUTH0_CLIENT_SECRET", "s3cret")
    monkeypatch.setenv("AUTH0_LABEL", "Sign in with Company SSO")
    # Common for all tenants and shows no tenant
    assert client.get("/api/auth/sso").json() == {"enabled": True, "label": "Sign in with Company SSO"}
    r = client.get("/api/auth/sso/logout", follow_redirects=False)
    url = urlsplit(r.headers["location"])
    q = {k: v[0] for k, v in parse_qs(url.query).items()}
    assert url.netloc == "team.eu.auth0.com" and url.path == "/v2/logout"
    assert q["client_id"] == "abc123" and q["returnTo"].endswith("/")
    # No settings page any more
    assert client.get("/api/settings/auth0", headers=org).status_code in (404, 405)
    assert client.put("/api/settings/auth0", json=CONF, headers=auth(client.root)).status_code in (403, 404, 405)


def _start(client) -> tuple[dict, str]:
    r = client.get("/api/auth/sso/login", follow_redirects=False)
    assert r.status_code == 303
    url = urlsplit(r.headers["location"])
    assert url.scheme == "https" and url.netloc == "team.eu.auth0.com" and url.path == "/authorize"
    q = {k: v[0] for k, v in parse_qs(url.query).items()}
    assert q["client_id"] == "abc123" and q["code_challenge_method"] == "S256"
    assert q["redirect_uri"].endswith("/api/auth/sso/callback")
    return q, r.cookies.get(sso.STATE_COOKIE)


def test_login_flow_matches_user_by_email(client, org, auth0, monkeypatch):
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
    assert me["username"] == "ssouser" and me["tenant"] == "ssoorg"  # found in its own tenant
    client.cookies.clear()


def test_callback_rejects_bad_state_and_unknown_email(client, org, auth0, monkeypatch):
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
