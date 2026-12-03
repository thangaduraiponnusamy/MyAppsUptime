"""Who may do what: roles, contributors per project, and features shared with groups or single users."""
from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from .auth import Principal, visible_monitor_ids
from .config import get_setting
from .models import Monitor, Project

ROLES = ("superadmin", "admin", "contributor", "reader")
GROUPS = ("reader", "contributor")  # roles a feature can be shared with; admins always have every feature
FEATURES = {
    "maintenance": "Maintenance",
    "status_pages": "Status pages",
    "automation": "Automation",
}


def can_use(db: Session, user: Principal, key: str) -> bool:
    if user.is_super and not user.visiting:
        return key == "automation"  # on master only automation; the rest needs an opened tenant
    if user.is_admin:
        return True
    rule = get_setting(db, "features").get(key) or {}
    return user.role in (rule.get("roles") or []) or user.id in (rule.get("users") or [])


def features(db: Session, user: Principal) -> list[str]:
    return [k for k in FEATURES if can_use(db, user, k)]


def need(db: Session, user: Principal, key: str) -> None:
    if not can_use(db, user, key):
        raise HTTPException(status.HTTP_403_FORBIDDEN, f"{FEATURES[key]} is not shared with you")


def member_projects(db: Session, user: Principal) -> set[int] | None:
    """Projects the user is a member of; None = all (admins)."""
    if user.is_admin:
        return None
    return {p.id for p in db.scalars(select(Project)).all() if user.id in (p.member_ids or [])}


def edit_projects(db: Session, user: Principal) -> set[int] | None:
    """Projects where the user may add and change things; None = all (admins)."""
    if user.is_admin:
        return None
    if user.tenant != user.active:
        return set()
    return {p.id for p in db.scalars(select(Project)).all()
            if user.id in (p.member_ids or []) and (user.role == "contributor" or user.id in (p.contributor_ids or [])
                                                     or user.id in (p.admin_ids or []))}


def admin_projects(db: Session, user: Principal) -> set[int]:
    """Projects where a non-admin is project admin (may change the description and the people)."""
    if user.is_admin or user.tenant != user.active:
        return set()
    return {p.id for p in db.scalars(select(Project)).all()
            if user.id in (p.member_ids or []) and user.id in (p.admin_ids or [])}


def editable_monitors(db: Session, user: Principal) -> set[int] | None:
    projects = edit_projects(db, user)
    if projects is None:
        return None
    return set(db.scalars(select(Monitor.id).where(Monitor.project_id.in_(projects))).all()) if projects else set()


def need_project(db: Session, user: Principal, project_id: int | None) -> None:
    projects = edit_projects(db, user)
    if projects is not None and project_id not in projects:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "You can only change services of projects where you are a contributor")


def need_monitors(db: Session, user: Principal, monitor_ids: list[int]) -> None:
    """Non-admins must name the services, and may only pick services they can change."""
    allowed = editable_monitors(db, user)
    if allowed is None:
        return
    if not monitor_ids or not set(monitor_ids) <= allowed:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Pick only services of projects where you are a contributor")


def sees_any(db: Session, user: Principal, monitor_ids: list[int], empty_is_all: bool = False) -> bool:
    visible = visible_monitor_ids(db, user)
    if visible is None or (empty_is_all and not monitor_ids):
        return True
    return bool(set(monitor_ids or []) & visible)
