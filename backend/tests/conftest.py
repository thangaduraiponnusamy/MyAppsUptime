import os
import tempfile
from pathlib import Path

# Must be set before the app is imported
DATA = Path(tempfile.mkdtemp(prefix="mau-tests-"))
os.environ["DATABASE_URL"] = f"sqlite:///{(DATA / 'main.db').as_posix()}"
os.environ["BACKUP_DIR"] = str(DATA / "backups")
# All test logins come from one address
os.environ["LOGIN_IP_PER_MIN"] = os.environ["LOGIN_USER_PER_MIN"] = os.environ["LOGIN_BLOCK_FAILS"] = "1000"
for name in ("SECRET_KEY", "DB_PASSWORD", "DB_PASSWORD_FILE", "API_TOKEN", "APP_URL", "TENANT_DATA_DIR"):
    os.environ.pop(name, None)

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import tenancy  # noqa: E402
from app.auth import ensure_default_admin  # noqa: E402
from app.database import upgrade_schema  # noqa: E402
from app.main import app  # noqa: E402

PASSWORD = "Admin12345"
MAIN = "main"  # tenant of the test admin "main" (its built-in user); the master tenant only has the super admin


@pytest.fixture(scope="session")
def client():
    # No lifespan: the scheduler must not run during tests
    upgrade_schema()
    tenancy.load()
    with tenancy.session_for(tenancy.DEFAULT) as db:
        ensure_default_admin(db)
    c = TestClient(app)
    root = c.post("/api/auth/login", json={"username": "admin2", "password": "password"}).json()["token"]
    c.post("/api/auth/password", json={"current": "password", "new": PASSWORD}, headers=auth(root))
    body = {"slug": MAIN, "name": "Main", "admin_password": "Temp12345"}
    assert c.post("/api/tenants", json=body, headers=auth(root)).status_code == 201
    token = c.post("/api/auth/login", json={"username": MAIN, "password": "Temp12345"}).json()["token"]
    c.post("/api/auth/password", json={"current": "Temp12345", "new": PASSWORD}, headers=auth(token))
    c.root = root
    c.token = token
    return c


def auth(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


def new_tenant(client, slug: str) -> dict:
    """Create a tenant as the super admin and return headers of its built-in admin (password PASSWORD)."""
    body = {"slug": slug, "name": slug.title(), "admin_password": "Temp12345"}
    assert client.post("/api/tenants", json=body, headers=auth(client.root)).status_code == 201
    token = client.post("/api/auth/login", json={"username": slug, "password": "Temp12345"}).json()["token"]
    assert client.post("/api/auth/password", json={"current": "Temp12345", "new": PASSWORD},
                       headers=auth(token)).status_code == 200
    return auth(token)


@pytest.fixture
def su(client):
    """The admin of the test tenant."""
    return auth(client.token)


@pytest.fixture
def root(client):
    """The super admin (admin2)."""
    return auth(client.root)


@pytest.fixture
def data_dir():
    return DATA
