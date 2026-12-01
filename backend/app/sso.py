"""Auth0 single sign-on, one common Auth0 application for all tenants (OIDC code flow with PKCE).

The super admin sets it in Settings > Sign-in (stored in the admin tenant). A user is matched by verified
email to one active user of any active tenant; without a match nothing is signed in and no tenant is shown.
"""
import base64
import hashlib
import json
import logging
import secrets
import time
from urllib.parse import urlencode

import httpx
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.responses import RedirectResponse
from sqlalchemy import func, select

from . import audit as audit_log
from . import login_guard, notifier, tenancy
from .admin_api import describe_agent
from .auth import LOGIN_IP_PER_MIN, client_ip, create_session, rate_limit, require_super
from .config import get_setting, put_setting
from .crypto import PREFIX, decrypt, encrypt
from .models import LoginEvent, User, utcnow
from .schemas import Auth0Out, Auth0Settings

log = logging.getLogger(__name__)

auth = APIRouter(prefix="/api/auth/sso")
admin = APIRouter(prefix="/api/settings")

STATE_COOKIE = "mau_sso"
STATE_PATH = "/api/auth/sso"
STATE_TTL = 600
_jwks: dict[str, tuple[float, list[dict]]] = {}


class SsoError(Exception):
    pass


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _conf() -> dict | None:
    """Common Auth0 settings, or None when sign-in with Auth0 is off."""
    with tenancy.session_for(tenancy.DEFAULT) as db:
        c = get_setting(db, "auth0")
    if not (c["enabled"] and c["domain"] and c["client_id"] and c["client_secret"]):
        return None
    return c


def _base_url(request: Request) -> str:
    # The configured address is preferred; Auth0 only accepts callback URLs listed in the application
    with tenancy.session_for(tenancy.DEFAULT) as db:
        url = notifier.server_url(get_setting(db, "general"))
    return url or str(request.base_url).rstrip("/")


def callback_url(request: Request) -> str:
    return _base_url(request) + STATE_PATH + "/callback"


def _fail(message: str) -> RedirectResponse:
    resp = RedirectResponse("/login?" + urlencode({"sso_error": message[:200]}), status_code=303)
    resp.delete_cookie(STATE_COOKIE, path=STATE_PATH)
    return resp


# ---------- public ----------

@auth.get("")
def sso_info():
    """Tells the sign-in page whether Auth0 sign-in is on."""
    c = _conf()
    if c is None:
        return {"enabled": False}
    return {"enabled": True, "label": c["label"] or "Sign in with Auth0"}


@auth.get("/login")
def sso_login(request: Request):
    rate_limit(f"ip|{client_ip(request)}", LOGIN_IP_PER_MIN)
    c = _conf()
    if c is None:
        return _fail("Single sign-on is not set up")
    state, nonce = secrets.token_urlsafe(24), secrets.token_urlsafe(24)
    verifier = secrets.token_urlsafe(48)  # PKCE needs 43-128 chars
    params = {"response_type": "code", "client_id": c["client_id"], "redirect_uri": callback_url(request),
              "scope": "openid profile email", "state": state, "nonce": nonce,
              "code_challenge": _b64url(hashlib.sha256(verifier.encode()).digest()), "code_challenge_method": "S256"}
    if c["connection"]:
        params["connection"] = c["connection"]
    resp = RedirectResponse(f"https://{c['domain']}/authorize?{urlencode(params)}", status_code=303)
    sealed = encrypt(json.dumps({"s": state, "n": nonce, "v": verifier, "x": time.time() + STATE_TTL}))
    # Lax: the cookie must come back on the top-level redirect from Auth0
    resp.set_cookie(STATE_COOKIE, sealed, max_age=STATE_TTL, httponly=True, samesite="lax", path=STATE_PATH,
                    secure=request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https")
    return resp


@auth.get("/logout")
def sso_logout(request: Request):
    """Ends the Auth0 session too, so the next Auth0 sign-in asks again. The app session is ended by the UI."""
    c = _conf()
    back = _base_url(request) + "/"
    if c is None:
        return RedirectResponse("/login", status_code=303)
    query = urlencode({"client_id": c["client_id"], "returnTo": back})
    return RedirectResponse(f"https://{c['domain']}/v2/logout?{query}", status_code=303)


def _keys(domain: str, force: bool = False) -> list[dict]:
    at, keys = _jwks.get(domain, (0.0, []))
    if force or not keys or time.time() - at > 3600:
        resp = httpx.get(f"https://{domain}/.well-known/jwks.json", timeout=15)
        resp.raise_for_status()
        keys = resp.json().get("keys", [])
        _jwks[domain] = (time.time(), keys)
    return keys


def verify_id_token(token: str, nonce: str, c: dict) -> dict:
    try:
        head_b64, body_b64, sig_b64 = token.split(".")
        head, claims = json.loads(_unb64(head_b64)), json.loads(_unb64(body_b64))
    except (ValueError, TypeError) as exc:
        raise SsoError("Bad ID token") from exc
    if head.get("alg") != "RS256":
        raise SsoError("ID token must be RS256 (Auth0 application > Advanced > OAuth)")
    kid = head.get("kid")
    key = next((k for k in _keys(c["domain"]) if k.get("kid") == kid), None) or \
        next((k for k in _keys(c["domain"], force=True) if k.get("kid") == kid), None)
    if not key or key.get("kty") != "RSA":
        raise SsoError("Unknown signing key")
    public = rsa.RSAPublicNumbers(int.from_bytes(_unb64(key["e"]), "big"),
                                  int.from_bytes(_unb64(key["n"]), "big")).public_key()
    try:
        public.verify(_unb64(sig_b64), f"{head_b64}.{body_b64}".encode(), padding.PKCS1v15(), hashes.SHA256())
    except InvalidSignature as exc:
        raise SsoError("ID token signature is wrong") from exc
    aud, now = claims.get("aud"), time.time()
    if claims.get("iss") != f"https://{c['domain']}/":
        raise SsoError("ID token issuer is wrong")
    if c["client_id"] not in (aud if isinstance(aud, list) else [aud]):
        raise SsoError("ID token audience is wrong")
    if float(claims.get("exp", 0)) < now - 60 or float(claims.get("iat", now)) > now + 300:
        raise SsoError("ID token expired")
    if not secrets.compare_digest(str(claims.get("nonce", "")), nonce):
        raise SsoError("ID token nonce is wrong")
    return claims


def _exchange(request: Request, c: dict, code: str, saved: dict) -> dict:
    resp = httpx.post(f"https://{c['domain']}/oauth/token", timeout=20, data={
        "grant_type": "authorization_code", "client_id": c["client_id"], "client_secret": c["client_secret"],
        "code": code, "code_verifier": saved["v"], "redirect_uri": callback_url(request)})
    if resp.status_code != 200:
        log.warning("auth0 token exchange failed: HTTP %s", resp.status_code)
        raise SsoError("Auth0 refused the sign-in code")
    return verify_id_token(resp.json().get("id_token", ""), saved["n"], c)


@auth.get("/callback")
def sso_callback(request: Request, code: str = "", state: str = "", error: str = "", error_description: str = ""):
    raw = request.cookies.get(STATE_COOKIE, "")
    try:
        # decrypt() passes plain text through, so only accept values that were encrypted here
        saved = json.loads(decrypt(raw) or "{}") if raw.startswith(PREFIX) else {}
    except ValueError:
        saved = {}
    if not saved.get("s") or float(saved.get("x", 0)) < time.time():
        return _fail("Sign-in took too long or was started in another browser. Try again.")
    if error:
        return _fail((error_description or error)[:200])
    if not code or not secrets.compare_digest(state, saved["s"]):
        return _fail("Sign-in state does not match. Try again.")
    c = _conf()
    if c is None:
        return _fail("Single sign-on is not set up")
    try:
        claims = _exchange(request, c, code, saved)
    except (httpx.HTTPError, SsoError) as exc:
        log.warning("auth0 sign-in failed: %s", exc)
        return _fail(str(exc) if isinstance(exc, SsoError) else "Cannot reach Auth0")
    return _sign_in(request, claims)


def _find(email: str) -> tuple[str, int | None, str]:
    """(tenant, user id, failure reason) of the one active user with this email in any active tenant."""
    hits: list[tuple[str, User]] = []
    for slug in tenancy.slugs():
        with tenancy.session_for(slug) as db:
            hits += [(slug, u) for u in db.scalars(select(User).where(func.lower(User.email) == email)).all()]
    active = [(s, u) for s, u in hits if u.active]
    if len(active) == 1:
        return active[0][0], active[0][1].id, ""
    # Same email in several places: do not guess which one
    reason = "email shared by several users (Auth0)" if active else "disabled (Auth0)" if hits \
        else "unknown email (Auth0)"
    return tenancy.DEFAULT, None, reason


def _sign_in(request: Request, claims: dict) -> RedirectResponse:
    email = str(claims.get("email", "")).strip().lower()
    if not email or not claims.get("email_verified"):
        return _fail("Your Auth0 account has no verified email address")
    ip = client_ip(request)
    device = ("Auth0, " + describe_agent(request.headers.get("user-agent", "")))[:80]
    if login_guard.ip_blocked(ip):
        login_guard.record_failure(email, tenancy.DEFAULT, ip, device, "blocked IP")
        return _fail("Too many failed sign-ins from your network. Try again later.")
    slug, user_id, reason = _find(email)
    with tenancy.session_for(slug) as db:
        user = db.get(User, user_id) if user_id else None
        if user is None:
            audit_log.record(db, request, email, "sign-in failed", "account", email, reason)
            db.commit()
            login_guard.record_failure(email, slug, ip, device, reason)
            # Same answer for every case, so it does not tell which tenants or emails exist
            return _fail("You do not have access yet. Ask an admin to add you.")
        if user.must_change_password:
            # Signed in with Auth0, so retire the temporary password instead of asking for a new one
            user.password_hash, user.must_change_password = "!", False
        new_place = login_guard.is_new_place(db, user, ip, device)
        user.last_login_at, user.failed_logins, user.locked_until = utcnow(), 0, None
        db.add(LoginEvent(user_id=user.id, username=user.username, ip=ip, device=device, success=True))
        audit_log.record(db, request, user.username, "signed in", "account", user.username, device, user.id)
        token = create_session(db, user, ip, device)
        if new_place:
            login_guard.new_place_email(slug, user, ip, device)
    # Fragment: never sent to a server or written to access logs; the sign-in page stores it and clears it
    resp = RedirectResponse("/login#" + urlencode({"sso": token}), status_code=303)
    resp.delete_cookie(STATE_COOKIE, path=STATE_PATH)
    return resp


# ---------- settings (super admin, common for all tenants) ----------

def _out(request: Request, value: dict) -> Auth0Out:
    return Auth0Out(enabled=value["enabled"], domain=value["domain"], client_id=value["client_id"],
                    connection=value["connection"], label=value["label"], has_secret=bool(value["client_secret"]),
                    callback_url=callback_url(request), login_url=f"{_base_url(request)}/login",
                    logout_url=f"{_base_url(request)}/", origin=_base_url(request))


@admin.get("/auth0", response_model=Auth0Out, dependencies=[Depends(require_super)])
def auth0_settings(request: Request):
    with tenancy.session_for(tenancy.DEFAULT) as db:
        return _out(request, get_setting(db, "auth0"))


@admin.put("/auth0", response_model=Auth0Out, dependencies=[Depends(require_super)])
def save_auth0(body: Auth0Settings, request: Request):
    data = body.model_dump()
    if data["client_secret"] is None:
        data.pop("client_secret")  # keep the saved one
    with tenancy.session_for(tenancy.DEFAULT) as db:
        if data["enabled"]:
            secret = data.get("client_secret") or get_setting(db, "auth0")["client_secret"]
            if not (data["domain"] and data["client_id"] and secret):
                raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY,
                                    "Domain, client ID and client secret are needed to turn on Auth0 sign-in")
        return _out(request, put_setting(db, "auth0", data))
