"""Master tenant: platform notices shown to every tenant, and the one-time move of old admin-tenant data."""
import logging
from datetime import datetime
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field, model_validator
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from . import audit as audit_log
from . import backup, tenancy
from .auth import SUPER_NAME, Principal, current_user, require_super
from .database import DATABASE_URL
from .models import (AlertEvent, AppSetting, AuthToken, BlockedIp, FailedLogin, Heartbeat, Incident, IncidentAck,
                     Machine, MaintenanceWindow, Monitor, NotificationChannel, PlatformNotice, Probe, Project,
                     PushSubscription, StatusPage, Tenant, User, VmJob, VmJobRun, aware, utcnow)
from .schemas import Utc

log = logging.getLogger(__name__)

# ---------- platform notices ----------

router = APIRouter(prefix="/api/platform")


class NoticeIn(BaseModel):
    message: str = Field(min_length=1, max_length=500)
    severity: Literal["info", "warning", "critical"] = "info"
    starts_at: datetime | None = None  # empty = now
    ends_at: datetime | None = None  # empty = until switched off
    active: bool = True

    @model_validator(mode="after")
    def check_times(self):
        if self.starts_at and self.ends_at and aware(self.ends_at) <= aware(self.starts_at):
            raise ValueError("End must be after start")
        return self


class NoticeOut(BaseModel):
    id: int
    message: str
    severity: str
    starts_at: Utc | None
    ends_at: Utc | None
    active: bool
    created_by: str
    created_at: Utc
    live: bool  # shown to tenants right now


def _live(n: PlatformNotice, now: datetime) -> bool:
    return (n.active and (n.starts_at is None or aware(n.starts_at) <= now)
            and (n.ends_at is None or aware(n.ends_at) > now))


def _out(n: PlatformNotice, now: datetime) -> NoticeOut:
    return NoticeOut(id=n.id, message=n.message, severity=n.severity, starts_at=n.starts_at, ends_at=n.ends_at,
                     active=n.active, created_by=n.created_by, created_at=n.created_at, live=_live(n, now))


def _get(db: Session, notice_id: int) -> PlatformNotice:
    n = db.get(PlatformNotice, notice_id)
    if n is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Notice not found")
    return n


@router.get("/notices/current", response_model=list[NoticeOut])
def current_notices(_: Principal = Depends(current_user)):
    """Live notices for the top bar of every signed-in user."""
    now = utcnow()
    with tenancy.session_for(tenancy.DEFAULT) as db:
        rows = db.scalars(select(PlatformNotice).where(PlatformNotice.active.is_(True))
                          .order_by(PlatformNotice.id.desc())).all()
        return [_out(n, now) for n in rows if _live(n, now)]


@router.get("/notices", response_model=list[NoticeOut], dependencies=[Depends(require_super)])
def list_notices():
    now = utcnow()
    with tenancy.session_for(tenancy.DEFAULT) as db:
        return [_out(n, now) for n in db.scalars(select(PlatformNotice).order_by(PlatformNotice.id.desc())).all()]


@router.post("/notices", response_model=NoticeOut, status_code=status.HTTP_201_CREATED)
def create_notice(body: NoticeIn, request: Request, me: Principal = Depends(require_super)):
    with tenancy.session_for(tenancy.DEFAULT) as db:
        n = PlatformNotice(**body.model_dump(), created_by=me.username)
        db.add(n)
        db.flush()
        audit_log.record(db, request, me.username, "created", "notice", body.message[:80], body.severity, n.id)
        db.commit()
        return _out(n, utcnow())


@router.put("/notices/{notice_id}", response_model=NoticeOut)
def update_notice(notice_id: int, body: NoticeIn, request: Request, me: Principal = Depends(require_super)):
    with tenancy.session_for(tenancy.DEFAULT) as db:
        n = _get(db, notice_id)
        for key, value in body.model_dump().items():
            setattr(n, key, value)
        audit_log.record(db, request, me.username, "updated", "notice", body.message[:80],
                         "on" if body.active else "off", n.id)
        db.commit()
        return _out(n, utcnow())


@router.delete("/notices/{notice_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_notice(notice_id: int, request: Request, me: Principal = Depends(require_super)):
    with tenancy.session_for(tenancy.DEFAULT) as db:
        n = _get(db, notice_id)
        audit_log.record(db, request, me.username, "deleted", "notice", n.message[:80], "", n.id)
        db.delete(n)
        db.commit()


# ---------- one-time move: master keeps tenants and super admins only ----------

SPLIT_KEY = "master_split"
# Child tables first
TENANT_DATA = (VmJobRun, VmJob, Machine, IncidentAck, AlertEvent, Incident, Heartbeat, PushSubscription,
               MaintenanceWindow, StatusPage, Monitor, Probe, NotificationChannel, Project)


def _has_data(db: Session) -> bool:
    if db.scalar(select(User.id).where(User.role != "superadmin").limit(1)) is not None:
        return True
    return any(db.scalar(select(m.id).limit(1)) is not None
               for m in (Monitor, NotificationChannel, Probe, StatusPage, Machine, VmJob))


def _free_slug(db: Session) -> str:
    taken = set(db.scalars(select(Tenant.slug)).all())
    return next(s for s in ("default", *(f"default{i}" for i in range(2, 100)))
                if s not in taken and not tenancy.db_path(s).exists())


def split_master() -> None:
    """Older versions kept monitoring data next to the super admin. Move it once to its own tenant
    ("default"), where the former super admins become tenant admins; the master keeps admin2."""
    with tenancy.session_for(tenancy.DEFAULT) as db:
        done = db.get(AppSetting, SPLIT_KEY)
        if done is not None:
            tenancy.set_alias((done.value or {}).get("slug"))
            return
        builtin = db.scalar(select(User).where(User.role == "superadmin").order_by(User.id).limit(1))
        if not _has_data(db):
            if builtin is not None and builtin.username != SUPER_NAME:
                builtin.username = SUPER_NAME
            db.add(AppSetting(key=SPLIT_KEY, value={"slug": None}))
            db.commit()
            return
        if not backup.supported():
            log.error("Tenant data is still in the master database: moving it needs SQLite")
            return
        slug = _free_slug(db)
    main = Path(DATABASE_URL[len("sqlite:///"):]).resolve()
    engine = tenancy.engine_for(tenancy.DEFAULT)
    backup._copy(engine, main.with_name(main.name + ".before-master.bak"))
    backup._copy(engine, tenancy.db_path(slug))

    with tenancy.session_for(slug) as tdb:
        for model in (Tenant, FailedLogin, BlockedIp, PlatformNotice):
            tdb.execute(delete(model))
        tdb.execute(delete(AppSetting).where(AppSetting.key.in_(("server", SPLIT_KEY))))
        for user in tdb.scalars(select(User).where(User.role == "superadmin")).all():
            user.role = "admin"
            if user.name == "Super Admin":
                user.name = "Admin"
            if user.username.lower() == SUPER_NAME:
                user.username = "admin"
        tdb.commit()

    with tenancy.session_for(tenancy.DEFAULT) as db:
        for model in TENANT_DATA:
            db.execute(delete(model))
        builtin = db.scalar(select(User).where(User.role == "superadmin").order_by(User.id).limit(1))
        keep = builtin.id if builtin else -1
        db.execute(delete(AuthToken))
        db.execute(delete(User).where(User.id != keep))
        if builtin is not None:
            builtin.username, builtin.name = SUPER_NAME, "Super Admin"
        db.add(Tenant(slug=slug, name="Default"))
        db.add(AppSetting(key=SPLIT_KEY, value={"slug": slug}))
        db.commit()
    tenancy.load()
    tenancy.set_alias(slug)
    log.warning("Moved tenant data from the master database to tenant %s; super admin is now %s", slug, SUPER_NAME)
