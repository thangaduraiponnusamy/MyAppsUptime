"""Auth0 single sign-on per tenant (OpenID Connect authorization code flow with PKCE).

Each tenant sets its own Auth0 application in Settings > Sign-in. Users sign in at /login?org=<tenant>
and are matched by verified email address to an existing active user of that tenant.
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
from sqlalchemy.orm import Session

from . import audit as audit_log
from . import login_guard, notifier, tenancy
from .admin_api import describe_agent
from .auth import LOGIN_IP_PER_MIN, client_ip, create_session, get_db, rate_limit, require_admin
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


def _conf(slug: str) -> dict | None:
    """Auth0 settings of an active tenant, or None when sign-in with Auth0 is off."""
    if not tenancy.is_active(slug):
        return None
    with tenancy.session_for(slug) as db:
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


def _fail(message: str, slug: str = "") -> RedirectResponse:
    query = {"sso_error": message[:200]}
    if slug:
        query["org"] = slug
    resp = RedirectResponse("/login?" + urlencode(query), status_code=303)
    resp.delete_cookie(STATE_COOKIE, path=STATE_PATH)
    return resp


# ---------- public ----------

@auth.get("")
def sso_info(org: str = ""):
    """Tells the sign-in page whether a tenant offers Auth0."""
    slug = org.strip().lower()
    c = _conf(slug) if tenancy.SLUG.match(slug) else None
    if c is None:
        return {"enabled": False}
    return {"enabled": True, "label": c["label"] or "Sign in with Auth0", "tenant_name": tenancy.name(slug)}


@auth.get("/login")
def sso_login(request: Request, org: str = ""):
    rate_limit(f"ip|{client_ip(request)}", LOGIN_IP_PER_MIN)
    slug = org.strip().lower()
    c = _conf(slug) if tenancy.SLUG.match(slug) else None
    if c is None:
        return _fail("Single sign-on is not set up for this organization")
    state, nonce, verifier = (secrets.token_urlsafe(24) for _ in range(3))
    params = {"response_type": "code", "client_id": c["client_id"], "redirect_uri": callback_url(request),
              "scope": "openid profile email", "state": state, "nonce": nonce,
              "code_challenge": _b64url(hashlib.sha256(verifier.encode()).digest()), "code_challenge_method": "S256"}
    if c["connection"]:
        params["connection"] = c["connection"]
    resp = RedirectResponse(f"https://{c['domain']}/authorize?{urlencode(params)}", status_code=303)
    sealed = encrypt(json.dumps({"t": slug, "s": state, "n": nonce, "v": verifier, "x": time.time() + STATE_TTL}))
    # Lax: the cookie must come back on the top-level redirect from Auth0
    resp.set_cookie(STATE_COOKIE, sealed, max_age=STATE_TTL, httponly=True, samesite="lax", path=STATE_PATH,
                    secure=request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https")
    return resp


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
    slug = saved["t"]
    if error:
        return _fail((error_description or error)[:200], slug)
    if not code or not secrets.compare_digest(state, saved["s"]):
        return _fail("Sign-in state does not match. Try again.", slug)
    c = _conf(slug)
    if c is None:
        return _fail("Single sign-on is not set up for this organization", slug)
    try:
        claims = _exchange(request, c, code, saved)
    except (httpx.HTTPError, SsoError) as exc:
        log.warning("auth0 sign-in failed for tenant %s: %s", slug, exc)
        return _fail(str(exc) if isinstance(exc, SsoError) else "Cannot reach Auth0", slug)
    return _sign_in(request, slug, claims)


def _sign_in(request: Request, slug: str, claims: dict) -> RedirectResponse:
    email = str(claims.get("email", "")).strip().lower()
    if not email or not claims.get("email_verified"):
        return _fail("Your Auth0 account has no verified email address", slug)
    ip = client_ip(request)
    device = ("Auth0, " + describe_agent(request.headers.get("user-agent", "")))[:80]
    if login_guard.ip_blocked(ip):
        login_guard.record_failure(email, slug, ip, device, "blocked IP")
        return _fail("Too many failed sign-ins from your network. Try again later.", slug)
    with tenancy.session_for(slug) as db:
        found = db.scalars(select(User).where(func.lower(User.email) == email)).all()
        # Two accounts with the same email: do not guess which one
        user = found[0] if len(found) == 1 else None
        if user is None or not user.active:
            reason = "disabled (Auth0)" if user else "email shared by several users (Auth0)" if found \
                else "unknown email (Auth0)"
            audit_log.record(db, request, email, "sign-in failed", "account", email, reason)
            db.commit()
            login_guard.record_failure(email, slug, ip, device, reason)
            return _fail("No active user with this email in this organization. Ask an admin to add you.", slug)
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


# ---------- settings (tenant admin) ----------

def _out(request: Request, db: Session, value: dict) -> Auth0Out:
    slug = tenancy.tenant_of(db)
    base = _base_url(request)
    return Auth0Out(enabled=value["enabled"], domain=value["domain"], client_id=value["client_id"],
                    connection=value["connection"], label=value["label"], has_secret=bool(value["client_secret"]),
                    callback_url=callback_url(request), login_url=f"{base}/login?{urlencode({'org': slug})}")


@admin.get("/auth0", response_model=Auth0Out, dependencies=[Depends(require_admin)])
def auth0_settings(request: Request, db: Session = Depends(get_db)):
    return _out(request, db, get_setting(db, "auth0"))


@admin.put("/auth0", response_model=Auth0Out, dependencies=[Depends(require_admin)])
def save_auth0(body: Auth0Settings, request: Request, db: Session = Depends(get_db)):
    data = body.model_dump()
    if data["client_secret"] is None:
        data.pop("client_secret")  # keep the saved one
    if data["enabled"]:
        secret = data.get("client_secret") or get_setting(db, "auth0")["client_secret"]
        if not (data["domain"] and data["client_id"] and secret):
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY,
                                "Domain, client ID and client secret are needed to turn on Auth0 sign-in")
    return _out(request, db, put_setting(db, "auth0", data))
