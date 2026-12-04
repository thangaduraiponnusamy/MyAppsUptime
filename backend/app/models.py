import uuid
from datetime import datetime

from sqlalchemy import JSON, DateTime, ForeignKey, String, Text, event
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .crypto import EncryptedText
from .database import Base
from .timeutil import aware, utcnow  # noqa: F401  (re-exported)


class Monitor(Base):
    __tablename__ = "monitors"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(120))
    type: Mapped[str] = mapped_column(String(20))  # http | keyword | json | security | tcp | ping | dns | ssl | push | docker | image | file
    target: Mapped[str] = mapped_column(String(500), default="")
    port: Mapped[int | None]
    keyword: Mapped[str | None] = mapped_column(String(200))
    json_path: Mapped[str | None] = mapped_column(String(200))
    json_expected: Mapped[str | None] = mapped_column(String(200))
    method: Mapped[str] = mapped_column(String(10), default="GET")
    expected_status: Mapped[str] = mapped_column(String(50), default="200-399")
    interval_sec: Mapped[int] = mapped_column(default=60)
    timeout_sec: Mapped[int] = mapped_column(default=10)
    retries: Mapped[int] = mapped_column(default=0)
    latency_threshold_ms: Mapped[int | None]
    ssl_expiry_warn_days: Mapped[int] = mapped_column(default=14)
    sla_target: Mapped[float] = mapped_column(default=99.9)
    anomaly_detection: Mapped[bool] = mapped_column(default=True)
    notify_repeat_min: Mapped[int | None]
    parent_id: Mapped[int | None] = mapped_column(ForeignKey("monitors.id", ondelete="SET NULL"))
    project_id: Mapped[int | None] = mapped_column(ForeignKey("projects.id", ondelete="SET NULL"), index=True)
    tags: Mapped[list] = mapped_column(JSON, default=list)
    push_token: Mapped[str | None] = mapped_column(String(64), unique=True)
    down_after: Mapped[int | None]  # failed checks in a row before DOWN; empty = General default
    probe_id: Mapped[int | None] = mapped_column(index=True)  # private location; empty = this server
    min_grade: Mapped[str] = mapped_column(String(1), default="B")  # security monitors
    # Watchers (image, file): registry sign-in, the server a file is on, last value and the value the user saw
    watch_user: Mapped[str | None] = mapped_column(String(200))
    watch_secret: Mapped[str | None] = mapped_column(EncryptedText, nullable=True)
    machine_id: Mapped[int | None]
    notify_changes: Mapped[bool] = mapped_column(default=True)
    watch_value: Mapped[str | None] = mapped_column(String(300))
    watch_seen: Mapped[str | None] = mapped_column(String(300))
    watch_changed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))

    active: Mapped[bool] = mapped_column(default=True)
    status: Mapped[str] = mapped_column(String(12), default="pending")
    last_checked: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_push_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_notified_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_latency_ms: Mapped[float | None]
    last_message: Mapped[str | None] = mapped_column(String(300))
    ssl_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    fail_count: Mapped[int] = mapped_column(default=0)
    domain_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    expiry_checked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    ssl_warned_days: Mapped[int | None]  # last expiry warning level sent
    domain_warned_days: Mapped[int | None]
    last_timings: Mapped[dict | None] = mapped_column(JSON, nullable=True)  # ms per phase of the last check
    security_findings: Mapped[dict | None] = mapped_column(JSON, nullable=True)  # last security grade
    snoozed_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))  # no alerts until then
    badge_token: Mapped[str | None] = mapped_column(String(80), unique=True)  # "<tenant>.<random>"; empty = no badges
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)

    heartbeats: Mapped[list["Heartbeat"]] = relationship(back_populates="monitor", cascade="all, delete-orphan")
    incidents: Mapped[list["Incident"]] = relationship(back_populates="monitor", cascade="all, delete-orphan")


class Probe(Base):
    """Private location: a small program on another network that runs checks and reports back."""
    __tablename__ = "probes"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(60), unique=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    version: Mapped[str | None] = mapped_column(String(20))
    last_ip: Mapped[str | None] = mapped_column(String(64))
    last_seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    online_since: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    offline_notified: Mapped[bool] = mapped_column(default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class Heartbeat(Base):
    __tablename__ = "heartbeats"

    id: Mapped[int] = mapped_column(primary_key=True)
    monitor_id: Mapped[int] = mapped_column(ForeignKey("monitors.id", ondelete="CASCADE"), index=True)
    status: Mapped[str] = mapped_column(String(12))
    latency_ms: Mapped[float | None]
    message: Mapped[str | None] = mapped_column(String(300))
    timings: Mapped[dict | None] = mapped_column(JSON, nullable=True)  # only for failed or slow checks
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, index=True)

    monitor: Mapped[Monitor] = relationship(back_populates="heartbeats")


class Incident(Base):
    __tablename__ = "incidents"

    id: Mapped[int] = mapped_column(primary_key=True)
    monitor_id: Mapped[int] = mapped_column(ForeignKey("monitors.id", ondelete="CASCADE"), index=True)
    cause: Mapped[str | None] = mapped_column(String(300))
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    acknowledged_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    acknowledged_by: Mapped[str | None] = mapped_column(String(120))
    note: Mapped[str | None] = mapped_column(String(1000))
    public_note: Mapped[str | None] = mapped_column(String(1000))  # shown on status pages

    monitor: Mapped[Monitor] = relationship(back_populates="incidents")
    acks: Mapped[list["IncidentAck"]] = relationship(
        cascade="all, delete-orphan", lazy="selectin", order_by="IncidentAck.created_at")


class IncidentAck(Base):
    __tablename__ = "incident_acks"

    id: Mapped[int] = mapped_column(primary_key=True)
    incident_id: Mapped[int] = mapped_column(ForeignKey("incidents.id", ondelete="CASCADE"), index=True)
    by: Mapped[str] = mapped_column(String(120))
    note: Mapped[str | None] = mapped_column(String(1000))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class AlertEvent(Base):
    """Every alert the server sent (down, up, degraded, expiry warnings, private locations)."""
    __tablename__ = "alert_events"

    id: Mapped[int] = mapped_column(primary_key=True)
    monitor_id: Mapped[int | None] = mapped_column(index=True)  # no foreign key: history stays after a delete
    name: Mapped[str] = mapped_column(String(160))
    status: Mapped[str] = mapped_column(String(12))
    message: Mapped[str] = mapped_column(String(300), default="")
    sent_to: Mapped[list | None] = mapped_column(JSON, nullable=True)  # None = unknown (older history)
    recipients: Mapped[list | None] = mapped_column(JSON, nullable=True)  # [{channel, to, error}], None = older history
    errors: Mapped[str] = mapped_column(String(500), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, index=True)


class NotificationChannel(Base):
    __tablename__ = "notification_channels"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(120))
    type: Mapped[str] = mapped_column(String(20))  # webhook | slack | teams | telegram | discord | googlechat | ntfy | email
    url: Mapped[str] = mapped_column(EncryptedText, default="")  # webhook URLs contain secrets
    recipients: Mapped[list] = mapped_column(JSON, default=list)  # email addresses for email channels
    tags: Mapped[list] = mapped_column(JSON, default=list)  # empty = all monitors
    project_ids: Mapped[list] = mapped_column(JSON, default=list)  # empty = all projects
    active: Mapped[bool] = mapped_column(default=True)


class PushSubscription(Base):
    """Browser push on one device of one user."""
    __tablename__ = "push_subscriptions"

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    endpoint_hash: Mapped[str] = mapped_column(String(64), unique=True)
    endpoint: Mapped[str] = mapped_column(EncryptedText)
    keys: Mapped[str] = mapped_column(EncryptedText)  # JSON {p256dh, auth}
    device: Mapped[str] = mapped_column(String(80), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class MaintenanceWindow(Base):
    __tablename__ = "maintenance_windows"

    id: Mapped[int] = mapped_column(primary_key=True)
    title: Mapped[str] = mapped_column(String(120))
    monitor_ids: Mapped[list] = mapped_column(JSON, default=list)  # empty = all monitors
    starts_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    ends_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class StatusPage(Base):
    __tablename__ = "status_pages"

    id: Mapped[int] = mapped_column(primary_key=True)
    slug: Mapped[str] = mapped_column(String(60), unique=True)
    title: Mapped[str] = mapped_column(String(120))
    description: Mapped[str | None] = mapped_column(String(500))
    monitor_ids: Mapped[list] = mapped_column(JSON, default=list)
    domain: Mapped[str | None] = mapped_column(String(200))  # custom domain that opens this page
    logo: Mapped[str | None] = mapped_column(Text)  # data:image/... URL


class Project(Base):
    __tablename__ = "projects"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(120), unique=True)
    description: Mapped[str | None] = mapped_column(String(500))
    member_ids: Mapped[list] = mapped_column(JSON, default=list)  # user ids: see the project and get its alerts
    contributor_ids: Mapped[list] = mapped_column(JSON, default=list, server_default="[]")  # members who may also change things here
    admin_ids: Mapped[list] = mapped_column(JSON, default=list, server_default="[]")  # members who may also edit the project and its members
    email_members: Mapped[bool] = mapped_column(default=True)
    channel_ids: Mapped[list | None] = mapped_column(JSON, nullable=True)  # None = channels decide


class User(Base):
    __tablename__ = "users"
    __table_args__ = {"sqlite_autoincrement": True}  # ids of deleted users are never given again

    id: Mapped[int] = mapped_column(primary_key=True)
    uid: Mapped[str | None] = mapped_column(String(32), unique=True)  # unique across all tenants, never reused
    username: Mapped[str] = mapped_column(String(60), unique=True)
    name: Mapped[str] = mapped_column(String(120), default="")
    email: Mapped[str | None] = mapped_column(String(200))
    email_verified: Mapped[bool] = mapped_column(default=False)  # confirmed with an emailed code
    role: Mapped[str] = mapped_column(String(20), default="reader")  # superadmin | admin | contributor | reader
    monitor_ids: Mapped[list] = mapped_column(JSON, default=list)  # extra services outside the user's projects
    alert_channels: Mapped[list | None] = mapped_column(JSON)  # channel ids, -1 = email; None = all
    password_hash: Mapped[str] = mapped_column(String(200))
    must_change_password: Mapped[bool] = mapped_column(default=False)
    active: Mapped[bool] = mapped_column(default=True)
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    failed_logins: Mapped[int] = mapped_column(default=0)  # wrong passwords in a row
    locked_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


@event.listens_for(User, "before_insert")
def _new_uid(_mapper, _conn, user: User) -> None:
    user.uid = user.uid or uuid.uuid4().hex


class AuditEvent(Base):
    """Who changed what. Append-only: there is no API to edit or delete rows."""
    __tablename__ = "audit_events"

    id: Mapped[int] = mapped_column(primary_key=True)
    username: Mapped[str] = mapped_column(String(60))
    action: Mapped[str] = mapped_column(String(20))
    kind: Mapped[str] = mapped_column(String(30))
    target: Mapped[str] = mapped_column(String(200), default="")
    detail: Mapped[str] = mapped_column(String(300), default="")
    ip: Mapped[str] = mapped_column(String(64), default="")
    tenant: Mapped[str] = mapped_column(String(30), default="")
    user_agent: Mapped[str] = mapped_column(String(200), default="")
    object_id: Mapped[str] = mapped_column(String(40), default="")
    changes: Mapped[str] = mapped_column(Text, default="")  # JSON {field: [old, new]}, secrets masked
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, index=True)


class LoginEvent(Base):
    __tablename__ = "login_events"

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int | None] = mapped_column(index=True)  # no foreign key: history stays after a user is deleted
    username: Mapped[str] = mapped_column(String(60))
    ip: Mapped[str] = mapped_column(String(64), default="")
    device: Mapped[str] = mapped_column(String(80), default="")
    success: Mapped[bool] = mapped_column(default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, index=True)


class FailedLogin(Base):
    """Failed sign-ins of all tenants, for the super admin; only used in the default (admin) database."""
    __tablename__ = "failed_logins"

    id: Mapped[int] = mapped_column(primary_key=True)
    username: Mapped[str] = mapped_column(String(60), index=True)  # as typed, lower case
    tenant: Mapped[str] = mapped_column(String(30), default="")  # empty for unknown user names
    ip: Mapped[str] = mapped_column(String(64), default="", index=True)
    device: Mapped[str] = mapped_column(String(80), default="")
    reason: Mapped[str] = mapped_column(String(20))  # wrong password | locked | disabled | unknown user | blocked IP
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, index=True)


class BlockedIp(Base):
    """Addresses that may not sign in (except super admins) until `until`; only in the default (admin) database."""
    __tablename__ = "blocked_ips"

    ip: Mapped[str] = mapped_column(String(64), primary_key=True)
    until: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    reason: Mapped[str] = mapped_column(String(120), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class AuthToken(Base):
    __tablename__ = "auth_tokens"

    token_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    kind: Mapped[str] = mapped_column(String(10), default="session")  # session | reset | email
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow)
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    ip: Mapped[str] = mapped_column(String(64), default="")
    device: Mapped[str] = mapped_column(String(80), default="")


class AppSetting(Base):
    __tablename__ = "app_settings"

    key: Mapped[str] = mapped_column(String(60), primary_key=True)
    value: Mapped[dict] = mapped_column(JSON, default=dict)


class Machine(Base):
    """A server reached over SSH (or this server itself when local); admin database only."""
    __tablename__ = "machines"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(120))
    local: Mapped[bool] = mapped_column(default=False)
    host: Mapped[str] = mapped_column(String(253), default="")
    port: Mapped[int] = mapped_column(default=22)
    username: Mapped[str] = mapped_column(String(64), default="")
    auth: Mapped[str] = mapped_column(String(10), default="password")  # password | key
    password: Mapped[str] = mapped_column(EncryptedText, default="")
    private_key: Mapped[str] = mapped_column(EncryptedText, default="")
    key_passphrase: Mapped[str] = mapped_column(EncryptedText, default="")
    host_key: Mapped[str] = mapped_column(Text, default="")
    check_minutes: Mapped[int] = mapped_column(default=5)  # 0 = no reachability check
    status: Mapped[str] = mapped_column(String(12), default="pending")  # up | down | pending
    last_checked: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_message: Mapped[str] = mapped_column(String(300), default="")
    project_ids: Mapped[list] = mapped_column(JSON, default=list, server_default="[]")  # jobs of these projects may use it


class VmJob(Base):
    """Command or backup job run on machines; admin database only."""
    __tablename__ = "vm_jobs"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(120))
    kind: Mapped[str] = mapped_column(String(10), default="command")  # command | backup
    project_id: Mapped[int | None]  # admin-tenant project whose contributors may run and change it
    enabled: Mapped[bool] = mapped_column(default=True)
    schedule: Mapped[str] = mapped_column(String(100), default="")  # cron; empty = manual only
    timeout_sec: Mapped[int] = mapped_column(default=600)
    alert: Mapped[bool] = mapped_column(default=True)
    machine_ids: Mapped[list] = mapped_column(JSON, default=list)  # command: run on these
    steps: Mapped[list] = mapped_column(JSON, default=list)  # command: shell lines, stop at first failure
    source_id: Mapped[int | None]  # backup: copy from
    source: Mapped[str] = mapped_column(String(10), default="paths")  # paths | app (MyAppsUptime backup)
    paths: Mapped[list] = mapped_column(JSON, default=list)
    dest_id: Mapped[int | None]
    dest_dir: Mapped[str] = mapped_column(String(200), default="backups")
    keep: Mapped[int] = mapped_column(default=14)
    archive: Mapped[str] = mapped_column(String(10), default="tar.gz")  # tar.gz | tar | zip
    status: Mapped[str] = mapped_column(String(12), default="pending")  # ok | failed | running | pending
    last_run: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class VmJobRun(Base):
    __tablename__ = "vm_job_runs"

    id: Mapped[int] = mapped_column(primary_key=True)
    job_id: Mapped[int] = mapped_column(ForeignKey("vm_jobs.id", ondelete="CASCADE"), index=True)
    trigger: Mapped[str] = mapped_column(String(10), default="manual")  # manual | schedule
    status: Mapped[str] = mapped_column(String(12), default="running")  # running | ok | failed
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    summary: Mapped[str] = mapped_column(String(300), default="")
    output: Mapped[str] = mapped_column(Text, default="")


class Tenant(Base):
    """Tenant registry; only used in the master database."""
    __tablename__ = "tenants"

    id: Mapped[int] = mapped_column(primary_key=True)
    slug: Mapped[str] = mapped_column(String(30), unique=True)
    name: Mapped[str] = mapped_column(String(120))
    active: Mapped[bool] = mapped_column(default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class PlatformNotice(Base):
    """Downtime or maintenance notice from the super admin, shown to every tenant; master database only."""
    __tablename__ = "platform_notices"

    id: Mapped[int] = mapped_column(primary_key=True)
    message: Mapped[str] = mapped_column(String(500))
    severity: Mapped[str] = mapped_column(String(10), default="info")  # info | warning | critical
    starts_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))  # None = now
    ends_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))  # None = until switched off
    active: Mapped[bool] = mapped_column(default=True)
    created_by: Mapped[str] = mapped_column(String(60), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)