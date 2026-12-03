"""Tenant management for the super admin. Each tenant has its own database file and a built-in admin user
named like the tenant ID; any admin of a tenant manages that tenant."""
import logging
import secrets
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from . import tenancy
from .admin_api import _unique_email, _unique_username
from .auth import end_all_sessions, hash_password, require_super
from .config import get_setting, put_setting
from .database import DATABASE_URL
from .models import Monitor, Project, Tenant, User
from .schemas import PlatformSettings, TenantCreate, TenantOut, TenantPassword, TenantUpdate

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api/tenants", dependencies=[Depends(require_super)])


def _login(db: Session, slug: str) -> User | None:
    return db.scalar(select(User).where(func.lower(User.username) == slug))


def _db_file(slug: str) -> Path | None:
    if slug != tenancy.DEFAULT:
        return tenancy.db_path(slug)
    return Path(DATABASE_URL[len("sqlite:///"):]).resolve() if DATABASE_URL.startswith("sqlite:///") else None


def _count(db: Session, model, *where) -> int:
    return db.scalar(select(func.count()).select_from(model).where(*where)) or 0


def _out(t: Tenant) -> TenantOut:
    path = _db_file(t.slug)
    if not tenancy.exists(t.slug):
        return TenantOut(slug=t.slug, name=t.name, active=t.active, is_default=False, created_at=t.created_at,
                         login="", admins=[], users=0, teams=0, monitors=0, down=0, db_file="missing", db_size_kb=0)
    with tenancy.session_for(t.slug) as db:
        admin_role = "superadmin" if t.slug == tenancy.DEFAULT else "admin"
        admins = db.scalars(select(User.username).where(User.role == admin_role).order_by(User.username)).all()
        login = _login(db, t.slug) if t.slug != tenancy.DEFAULT else None
        users, teams, monitors = _count(db, User), _count(db, Project), _count(db, Monitor)
        down = _count(db, Monitor, Monitor.status == "down")
    return TenantOut(slug=t.slug, name=t.name, active=t.active, is_default=t.slug == tenancy.DEFAULT,
                     created_at=t.created_at, login=login.username if login else "", admins=list(admins),
                     users=users, teams=teams, monitors=monitors,
                     down=down, db_file=path.name if path else "database server",
                     db_size_kb=round(path.stat().st_size / 1024) if path and path.exists() else 0)


def _get(db: Session, slug: str) -> Tenant:
    t = db.scalar(select(Tenant).where(Tenant.slug == slug))
    if t is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"Tenant {slug} not found")
    return t


def _unique_name(db: Session, name: str, slug: str | None) -> None:
    """Tenant names are unique (case-insensitive)."""
    other = db.scalar(select(Tenant).where(func.lower(Tenant.name) == name.strip().lower()))
    if (other is not None and other.slug != slug) or (
            name.strip().lower() == tenancy.DEFAULT_NAME.lower() and slug != tenancy.DEFAULT):
        raise HTTPException(status.HTTP_409_CONFLICT, "Tenant name already used")


@router.get("", response_model=list[TenantOut])
def list_tenants():
    with tenancy.session_for(tenancy.DEFAULT) as db:
        rows = db.scalars(select(Tenant)).all()
    rows = sorted(rows, key=lambda t: (t.slug != tenancy.DEFAULT, t.name.lower()))
    return [_out(t) for t in rows]


@router.get("/settings", response_model=PlatformSettings)
def platform_settings():
    with tenancy.session_for(tenancy.DEFAULT) as db:
        return get_setting(db, "platform")


@router.put("/settings", response_model=PlatformSettings)
def save_platform_settings(body: PlatformSettings):
    with tenancy.session_for(tenancy.DEFAULT) as db:
        return put_setting(db, "platform", body.model_dump())


@router.post("", response_model=TenantOut, status_code=status.HTTP_201_CREATED)
def create_tenant(body: TenantCreate):
    with tenancy.session_for(tenancy.DEFAULT) as db:
        if db.scalar(select(Tenant).where(Tenant.slug == body.slug)) or tenancy.db_path(body.slug).exists():
            raise HTTPException(status.HTTP_409_CONFLICT, "Tenant ID already exists")
        _unique_name(db, body.name, None)
        _unique_email(db, body.admin_email, None)
        try:
            _unique_username(db, body.slug, None)
        except HTTPException:
            raise HTTPException(status.HTTP_409_CONFLICT,
                                "A user with this name already exists; pick another tenant ID") from None
    try:
        with tenancy.session_for(body.slug, create=True) as tdb:
            tdb.add(User(username=body.slug, name=body.name.strip(), email=body.admin_email, role="admin",
                         password_hash=hash_password(body.admin_password), must_change_password=True))
            tdb.commit()
        with tenancy.session_for(tenancy.DEFAULT) as db:
            t = Tenant(slug=body.slug, name=body.name.strip())
            db.add(t)
            db.commit()
    except Exception:
        tenancy.archive(body.slug)  # a half-created file would block the tenant ID
        raise
    tenancy.load()
    return _out(t)


@router.put("/{slug}", response_model=TenantOut)
def update_tenant(slug: str, body: TenantUpdate):
    with tenancy.session_for(tenancy.DEFAULT) as db:
        t = _get(db, slug)
        if t.slug == tenancy.DEFAULT:
            raise HTTPException(status.HTTP_409_CONFLICT, f"The {tenancy.DEFAULT_NAME} tenant cannot be changed")
        _unique_name(db, body.name, slug)
        t.name, t.active = body.name.strip(), body.active
        db.commit()
    tenancy.load()
    return _out(t)


@router.delete("/{slug}", status_code=status.HTTP_204_NO_CONTENT)
def delete_tenant(slug: str):
    if slug == tenancy.DEFAULT:
        raise HTTPException(status.HTTP_409_CONFLICT, f"The {tenancy.DEFAULT_NAME} tenant cannot be deleted")
    with tenancy.session_for(tenancy.DEFAULT) as db:
        db.delete(_get(db, slug))
        db.commit()
    tenancy.load()
    tenancy.archive(slug)


@router.put("/{slug}/password", response_model=TenantOut)
def set_login_password(slug: str, body: TenantPassword):
    """New password for the tenant's built-in user; creates the user when it is missing."""
    if slug == tenancy.DEFAULT or not tenancy.exists(slug):
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"Tenant {slug} not found")
    with tenancy.session_for(slug) as db:
        user = _login(db, slug)
        if user is None:
            with tenancy.session_for(tenancy.DEFAULT) as mdb:
                _unique_username(mdb, slug, None)
            user = User(username=slug, name=tenancy.name(slug), role="admin", password_hash="")
            db.add(user)
            db.flush()
        user.role, user.active = "admin", True
        user.password_hash = hash_password(body.password)
        user.must_change_password = body.must_change
        user.failed_logins, user.locked_until = 0, None
        end_all_sessions(db, user.id)
        db.commit()
    with tenancy.session_for(tenancy.DEFAULT) as db:
        return _out(_get(db, slug))


def ensure_tenant_logins() -> None:
    """Older tenants get their built-in admin user; the super admin sets its password on the Tenants page."""
    for slug in tenancy.slugs(active_only=False):
        if slug == tenancy.DEFAULT or not tenancy.exists(slug):
            continue
        with tenancy.session_for(slug) as db:
            user = _login(db, slug)
            if user is not None:
                if user.role != "admin" or not user.active:
                    user.role, user.active = "admin", True
                    db.commit()
                continue
            try:
                with tenancy.session_for(tenancy.DEFAULT) as mdb:
                    _unique_username(mdb, slug, None)
            except HTTPException:
                log.warning("Tenant %s: user name %s is taken in another tenant, no built-in user", slug, slug)
                continue
            db.add(User(username=slug, name=tenancy.name(slug), role="admin", must_change_password=True,
                        password_hash=hash_password(secrets.token_urlsafe(24))))
            db.commit()
            log.warning("Tenant %s: created admin user %s; set its password on the Tenants page", slug, slug)
