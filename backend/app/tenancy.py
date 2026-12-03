"""One database file per tenant. The "master" tenant uses DATABASE_URL and holds the tenant list, the super
admins and platform notices; it has no monitoring of its own."""
import logging
import os
import re
import shutil
import threading
from datetime import datetime
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.orm import Session, sessionmaker

from .database import DATABASE_URL, SessionLocal, make_engine, upgrade_schema
from .models import Tenant

log = logging.getLogger(__name__)

DEFAULT = "master"
DEFAULT_NAME = "master"  # fixed: the super admin's tenant cannot be renamed
LEGACY = "admin"  # old ID of the master tenant; still inside old tokens and links
SLUG = re.compile(r"^[a-z0-9][a-z0-9-]{1,29}$")
RESERVED = {DEFAULT, LEGACY}


def _data_dir() -> Path:
    if os.getenv("TENANT_DATA_DIR"):
        return Path(os.environ["TENANT_DATA_DIR"]).resolve()
    if DATABASE_URL.startswith("sqlite:///"):
        return Path(DATABASE_URL[len("sqlite:///"):]).resolve().parent / "tenants"
    return Path("tenants").resolve()


DATA_DIR = _data_dir()
_makers: dict[str, sessionmaker] = {DEFAULT: SessionLocal}
_registry: dict[str, Tenant] = {}
_alias: dict[str, str] = {}  # LEGACY -> tenant that got the old admin-tenant data
_lock = threading.Lock()


def canonical(slug: str) -> str:
    return _alias.get(slug, slug)


def set_alias(target: str | None) -> None:
    _alias.clear()
    if target:
        _alias[LEGACY] = target


def db_path(slug: str) -> Path:
    return DATA_DIR / f"{slug}.db"


def _maker(slug: str, create: bool = False) -> sessionmaker:
    maker = _makers.get(slug)
    if maker is None:
        with _lock:
            maker = _makers.get(slug)
            if maker is None:
                # only create_tenant may make a new file; stops deleted tenants coming back
                if not SLUG.match(slug) or not (create or db_path(slug).exists()):
                    raise LookupError(f"Unknown tenant: {slug}")
                DATA_DIR.mkdir(parents=True, exist_ok=True)
                engine = make_engine(f"sqlite:///{db_path(slug).as_posix()}")
                upgrade_schema(engine)
                maker = _makers[slug] = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    return maker


def session_for(slug: str, create: bool = False) -> Session:
    slug = canonical(slug)
    db = _maker(slug, create)()
    db.info["tenant"] = slug
    return db


def engine_for(slug: str):
    return _maker(canonical(slug)).kw["bind"]


def tenant_of(db: Session) -> str:
    return db.info.get("tenant", DEFAULT)


# ---------- registry (cached copy of the tenants table) ----------

def load() -> None:
    with session_for(DEFAULT) as db:
        default = db.scalar(select(Tenant).where(Tenant.slug == DEFAULT))
        if default is None:
            default = db.scalar(select(Tenant).where(Tenant.slug == LEGACY))
            if default is None:
                default = Tenant(slug=DEFAULT, name=DEFAULT_NAME)
                db.add(default)
        if (default.slug, default.name, default.active) != (DEFAULT, DEFAULT_NAME, True):
            default.slug, default.name, default.active = DEFAULT, DEFAULT_NAME, True
        db.commit()
        rows = db.scalars(select(Tenant)).all()
        db.expunge_all()
    _registry.clear()
    _registry.update({t.slug: t for t in rows})
    for slug in _registry:
        if not _usable(slug):
            log.warning("Tenant %s is skipped: database file %s is missing", slug, db_path(slug))


def _usable(slug: str) -> bool:
    # a tenant whose file was removed by hand must not break the other tenants
    return slug in _registry and (slug == DEFAULT or slug in _makers or db_path(slug).exists())


def get(slug: str) -> Tenant | None:
    return _registry.get(canonical(slug))


def name(slug: str) -> str:
    t = _registry.get(canonical(slug))
    return t.name if t else slug


def exists(slug: str) -> bool:
    return _usable(canonical(slug))


def is_active(slug: str) -> bool:
    slug = canonical(slug)
    return _usable(slug) and _registry[slug].active


def slugs(active_only: bool = True) -> list[str]:
    """Default tenant first."""
    found = [s for s, t in _registry.items() if s != DEFAULT and (t.active or not active_only) and _usable(s)]
    return [DEFAULT, *sorted(found)]


def archive(slug: str) -> Path | None:
    """Close the tenant database and move its file to tenants/deleted (kept as a backup)."""
    with _lock:
        maker = _makers.pop(slug, None)
        if maker is not None:
            maker.kw["bind"].dispose()
    src = db_path(slug)
    if not src.exists():
        return None
    target = DATA_DIR / "deleted" / f"{slug}-{datetime.now():%Y%m%d-%H%M%S}.db"
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(src), target)
    log.info("Tenant %s archived to %s", slug, target)
    return target
