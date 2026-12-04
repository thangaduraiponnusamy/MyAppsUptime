import ipaddress
import logging
import os

from sqlalchemy.orm import Session

from .crypto import decrypt, encrypt
from .models import AppSetting
from .timeutil import APP_VERSION  # noqa: F401  (re-exported)

log = logging.getLogger(__name__)

DEFAULTS = {
    "general": {"app_url": "", "timezone": "", "refresh_sec": 5, "retention_value": 1, "retention_unit": "years",
                "down_after_checks": 3, "expiry_warn_days": [30, 14, 7], "domain_expiry": True, "audit_keep_days": 365,
                "email_code_min": 5},
    "smtp": {"host": "", "port": 587, "security": "starttls", "username": "", "password": "", "from_addr": ""},
    # per tenant single sign-on
    "auth0": {"enabled": False, "domain": "", "client_id": "", "client_secret": "", "connection": "", "label": ""},
    # features shared with roles (reader, contributor) or single user ids; admins always have them
    "features": {"maintenance": {"roles": [], "users": []}, "status_pages": {"roles": [], "users": []},
                 "automation": {"roles": [], "users": []}},
    # whole server; set with environment variables (SERVER_ENV), older installs may have it in the master tenant
    "server": {"backup_enabled": True, "backup_keep_days": 7, "dns_cache": True,
               "allow_private_targets": False, "allowed_cidrs": []},
    # master tenant only; set by the super admin on the Tenants page
    "platform": {"open_tenants": True},
    # sign-ins from these networks get no "new sign-in" email; master's list applies to all tenants
    "trusted": {"networks": []},
}

SERVER_ENV = {"backup_enabled": "BACKUP_ENABLED", "backup_keep_days": "BACKUP_KEEP_DAYS", "dns_cache": "DNS_CACHE",
              "allow_private_targets": "ALLOW_PRIVATE_TARGETS", "allowed_cidrs": "ALLOWED_CIDRS"}

UNIT_DAYS = {"days": 1, "months": 30, "years": 365}

# Setting fields stored encrypted
SECRETS = {"smtp": ("password",), "auth0": ("client_secret",)}


def retention_days(general: dict) -> int:
    return int(general["retention_value"]) * UNIT_DAYS.get(general["retention_unit"], 365)


def _server_env() -> dict:
    out = {}
    for key, name in SERVER_ENV.items():
        raw = os.getenv(name, "").strip()
        if not raw:
            continue
        default = DEFAULTS["server"][key]
        if isinstance(default, bool):
            out[key] = raw.lower() in ("1", "true", "yes", "on")
        elif isinstance(default, int):
            try:
                out[key] = max(1, int(raw))
            except ValueError:
                log.warning("%s must be a number", name)
        else:
            cidrs = []
            for part in filter(None, (p.strip() for p in raw.split(","))):
                try:
                    cidrs.append(str(ipaddress.ip_network(part, strict=False)))
                except ValueError:
                    log.warning("%s: %s is not a network", name, part)
            out[key] = cidrs
    return out


def get_setting(db: Session, key: str) -> dict:
    row = db.get(AppSetting, key)
    value = {**DEFAULTS[key], **(row.value if row else {})}
    if key == "server":
        value.update(_server_env())
    for field in SECRETS.get(key, ()):
        value[field] = decrypt(value[field])
    return value


def put_setting(db: Session, key: str, value: dict) -> dict:
    row = db.get(AppSetting, key)
    merged = {**get_setting(db, key), **value}
    stored = {**merged, **{f: encrypt(merged[f]) for f in SECRETS.get(key, ())}}
    if row is None:
        db.add(AppSetting(key=key, value=stored))
    else:
        row.value = stored
    db.commit()
    return merged
