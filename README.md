<img src="branding/logo-full.svg" alt="MyAppsUptime" width="420" />

# MyAppsUptime

Self-hosted uptime and SLA monitoring for your apps.
Python (FastAPI) backend + Angular frontend, shipped as **one Docker image**.

![Dashboard](preview/ui-overview.png)

## Screenshots

| Light | Dark |
|---|---|
| ![Dashboard, light](preview/ui-overview.png) | ![Dashboard, dark](preview/ui-overview-dark.png) |
| ![History and monitors, light](preview/ui-monitors.png) | ![History and monitors, dark](preview/ui-monitors-dark.png) |

| Monitor details | Public status page |
|---|---|
| ![Monitor details](preview/ui-monitor.png) | ![Public status page](preview/ui-status.png) |

| Sign-in with Auth0 (one for all tenants) |
|---|
| ![Settings > Sign-in (Auth0)](preview/ui-sign-in.png) |

| Tenants (super admin) | Super admin inside a tenant |
|---|---|
| ![Settings > Tenants](preview/ui-tenants.png) | ![Tenant opened by the super admin](preview/ui-tenant-open.png) |

## Why MyAppsUptime (vs Uptime Kuma)

| Feature | Uptime Kuma | MyAppsUptime |
|---|---|---|
| HTTP, keyword, TCP, ping, DNS, push | Yes | Yes |
| JSON assertion (`data.status == ok`) | Yes | Yes |
| SSL expiry tracking | Yes | Yes |
| Status pages, maintenance windows | Yes | Yes |
| **SLA target + error budget per monitor** | No | Yes |
| **Smart latency anomaly detection** | No | Yes |
| **Monitor dependencies** (no alert storm when parent is down) | No | Yes |
| **Incident acknowledge + owner + note** | No | Yes |
| **Alert routing by tag** (team channels) | No | Yes |
| **Projects** (group monitors, members get their project's alerts) | No | Yes |
| **Users and roles** (super admin / admin / contributor / reader) | Single user | Yes |
| Microsoft Teams and email alerts | Yes | Yes |
| **MTTR and P95 response time** | No | Yes |
| Repeat alert while down | Yes | Yes |
| Prometheus `/metrics` | Yes | Yes |
| Badges (SVG) | Yes | Yes |
| Backup / restore (JSON) | Yes | Yes |
| Daily database backup (kept 7 days) | No | Yes |
| Alert only after N failed checks in a row | Retries | Yes |
| SSL and domain expiry warnings (30, 14, 7 days) | SSL only | Yes |
| Status page: custom domain, logo, incident notes | Yes | Yes |
| Shrink database, clear statistics, DNS cache | Yes | Yes |
| Light and dark theme | Yes | Yes |
| **Single sign-on with Auth0**, one for all tenants | No | Yes |
| REST API with OpenAPI docs | Limited | Yes (`/docs`) |
| **Private locations** (probe in your home/office LAN) | No | Yes |
| Docker container status | Yes | Yes |
| **New container image versions** (Docker Hub, GHCR, private registry with password) | No | Yes |
| **File changed on a server** (over SSH) | No | Yes |
| amd64 and arm64 images (Raspberry Pi) | Yes | Yes |

## Quick start (Docker)

```bash
docker compose up -d --build
```

Open http://localhost:8000

Data is stored in the `myappsuptime-data` Docker volume.

## First sign-in

- User name `admin2`, password `password` (the super admin). You must change the password right away.
- Add a tenant in **Settings > Tenants**. Then sign in with the tenant's sign-in user (same name as the tenant ID) and set up the tenant in **Settings**.

| Settings page | What you set |
|---|---|
| General | Auto refresh (default 5 seconds), app URL for links in alerts, how long to keep logs (default 1 year) and the audit log (default 365 days), alert after N failed checks (default 3), expiry warning days (default 30, 14, 7), database shrink / clear. Super admin: app URL and time zone are the default for tenants; how long the email code is valid (default 5 minutes, max 10) |
| Tenants | Super admin only: add, rename, disable or delete tenants, set the password of a tenant's sign-in user, open a tenant |
| Notifications | Teams, email, Telegram, Discord, Google Chat, ntfy, Slack or webhook channels, and the email (SMTP) server. Super admin: his own job and server alerts; his email server is the default for tenants |
| Projects | Projects, their members, contributors and how they send alerts |
| Users | Add users, set role, projects or single services, how they get alerts, reset a password |
| Features | Admins: share Maintenance, Status pages and Automation with readers, contributors or single users |
| Security | Your account, password, how you get alerts (Email, Telegram, ...), active sessions. Readers, contributors and the super admin also see their own sign-ins. Admins: failed sign-ins and trusted networks (IP/CIDR, no new sign-in email from there; master list applies to all teams). Super admin: failed sign-ins of all teams, monitor targets, and his email, shown as Verified or Not verified. To verify, he enters the 6-digit code sent to it. Security alerts and password reset emails go only to a verified email. After a wrong sign-in the password field is cleared |
| Sign-in (Auth0) | Super admin: Auth0 sign-in for all tenants |
| Audit log | Admins and super admin: every sign-in and every change. Search, filter by type and time, CSV export |
| Backup | Export and import as JSON. Super admin: daily database backup, keep days, Backup now, DNS cache |
| About | Version and GitHub link |

## How it works

```mermaid
flowchart LR
    T[Tenant<br/>company or team] --> P1[Project A]
    T --> P2[Project B]
    T --> G[General<br/>services without a project]
    P1 --> S1[Service 1]
    P1 --> S2[Service 2]
    P2 --> S3[Service 3]
    U1((User Anna)) -. member of .-> P1
    U2((User Ben)) -. only this service .-> S3
```

- **Tenant**: one company or team. It has its own users, projects, services and notification channels.
- **Project**: a group of services, for example "Shop" or "Billing". Every service is in exactly one project. Services without one go to **General**.
- **Service** (monitor): one thing that is checked, for example a website, API, server or port.
- **User**: an admin sees everything in the tenant. Readers and contributors see only the projects they belong to, plus single services given to them.

### Who gets an alert

```mermaid
flowchart TD
    D[Service goes down / recovers / is slow / certificate expires] --> P{Project: send alerts by}
    P --> U[Project members<br/>and users given this service]
    U --> K{Each user's choice<br/>Security > My alerts}
    K -->|Email| E[Email to that user]
    K -->|Telegram, Teams, ...| C[Channel message<br/>if at least one user wants it]
```

1. **Project level** (Settings > Projects > Edit > Send alerts by): pick "Email to members" and/or any channels added in Notifications.
2. **User level** (Settings > Security > My alerts, or an admin in Users > Alerts by): each user picks how they get alerts: Email and/or the tenant's channels (Telegram, Teams, ...). All are on by default. A shared channel is skipped only when every user of that service turned it off.
3. A service that is down because the service it depends on is down does not send its own alert.

**See who got an alert:** open **Alerts** and click the **Sent to** cell (admins). It lists every Teams / Telegram / Slack channel, email address and push device, and marks failed ones. Kept as long as "Keep logs for" in Settings > General.

### Set up in 5 steps

1. **Settings > Notifications**: add channels (Telegram, Teams, email server, ...).
2. **Settings > Projects**: add a project, pick its members and how it sends alerts.
3. **New monitor**: add a service and choose its project.
4. **Settings > Users**: add users. Tick whole projects, or open a project and tick single services.
5. **Dashboard**: the status map shows Your watcher > projects > services. A project turns red when any of its services is down, and shows how long all its services have been up. Click a project to show only that project.

**Tenants**

- The default tenant is `master` (fixed, cannot be renamed, disabled or deleted). Only the super admin `admin2` lives there.
- In master the super admin has: Tenants, Platform notices, Automation (his own servers and jobs), and Settings > General, Notifications, Security, Audit log, Backup. Monitors, projects and users need an opened tenant.
- Each tenant has its own projects, services, users, roles and features, and its own database file: `tenants/<tenant>.db` (change the folder with `TENANT_DATA_DIR`).
- A new tenant gets a **sign-in user** with the same name as the tenant ID (for example tenant ID `acme` = user `acme`). It is an admin. It cannot be renamed, deleted, disabled or given another role.
- The sign-in user adds more users and can make them admins. Every admin of a tenant has the same rights.
- Super admin, on Settings > Tenants:
  - **Set password** for a tenant's sign-in user (also unlocks it and ends its sessions).
  - **Open** a tenant to work inside it with admin rights. A blue bar shows this; **Back to master** leaves it.
  - **Super admin access**: turn opening tenants off or on (on by default).
- A deleted tenant's file is moved to `tenants/deleted/`.
- Upgrade: tenants made before this version get their sign-in user at start-up with a random password. The super admin sets its password with **Set password**.

**Names and emails**

| Rule | Where |
|---|---|
| Tenant ID and user name: small letters and digits only (`acme`, `anna2`) | All tenants |
| Tenant names are unique | All tenants |
| User names are unique | All tenants |
| An email belongs to one user only | All tenants |
| `admin` and `administrator` cannot be used | All tenants |
| `admin2` is only the super admin | master only |

Older user names with other characters keep working until they are changed.

**Deleting a user**

- The user and their sessions, devices and project places are removed.
- Sign-in history shows them as `name (deleted)`. The audit log keeps who did what.
- The same user name can be used again, in any tenant. It is a new user: no old permissions, projects or history.
- Every user has a unique `uid` across all tenants, so a new user never gets an old user's identity.

**Roles**

| Role | Can do |
|---|---|
| Super admin | `admin2` in master: tenants, platform notices, his own automation, server backup, failed sign-ins of all teams, audit log. Can open a tenant and work there as admin |
| Admin | Everything inside their own tenant (the sign-in user and every user with the Admin role) |
| Contributor | Sees their projects. Adds, edits, pauses services in them. Cannot delete |
| Reader | Sees their projects and single services, acknowledges incidents, runs a check |

- Old "member" users are now readers.
- To let a reader change one project only: Settings > Projects > Edit > Contributors in this project.
- Only admins delete services and projects, and manage users, channels and settings.

**Features** (Settings > Features)

Admins turn on extra pages for all readers, all contributors, or single users. Off by default.

| Feature | Reader with it | Contributor with it |
|---|---|---|
| Maintenance | Sees windows of their services | Also adds and deletes windows for services they can change |
| Status pages | Sees pages with their services | Also adds, edits and deletes pages for services they can change |
| Automation (admin2 tenant only) | Sees jobs and history of their projects | Also adds, edits and runs jobs of their projects |

- Automation jobs belong to a project. They can only use servers the super admin shared with that project (Automation > Servers > Edit > Projects that can use this server).
- Users with Automation never see server passwords or keys and cannot back up the app's own data.

Deleting a project moves its services to General.

**Audit log**

Settings > Audit log (admins): every sign-in (and failed sign-in) and who created, changed, paused or deleted services, projects, channels, users and settings, with time and IP.

- One place for all sign-ins: pick type "Sign-ins & account". Readers and contributors see only their own sign-ins in Security.
- Search, filter by type, pick 24h / 7d / 30d / custom, export CSV.
- Only names are stored, never passwords or other values. Kept as long as the log retention in General.

**Lists**

All lists look the same: title with count, search box, filters (type, status, time) on the right.

**Project alert channels**

| Send alerts by | Result |
|---|---|
| Not changed | The channels set in Notifications for all projects or this project |
| Picked channels | Only the picked channels; their tag filter still applies |
| Nothing picked | No alerts for this project |

**Tenant defaults**

A tenant that leaves App address, Time zone or the email server empty uses the master tenant's values. The settings pages show this as "Platform default: ...".

**Forgot password**

- "Forgot password?" on the sign-in page is only for the super admin `admin2` (needs email set up: SMTP + app URL in master). The link works once, for 30 minutes.
- Other tenants and users: no reset by email.
- An admin can set a new password in Settings > Users.
- If no admin of a tenant can sign in, the super admin uses **Set password** on Settings > Tenants.
- If the super admin cannot sign in, run on the server:

```bash
cd backend
python -m app.reset_password admin2 'NewPassword123'
```

In Docker: `docker exec -it myappsuptime python -m app.reset_password admin2 'NewPassword123'`

**Single sign-on (Auth0)**

One Auth0 application for all tenants, set by the super admin. User name and password sign-in keeps working.

1. In Auth0, create a Regular Web Application.
2. In MyAppsUptime (admin2 tenant), open Settings > Sign-in (Auth0). Copy the Allowed Callback URLs, Allowed Logout URLs and Allowed Web Origins shown there into the Auth0 application.
3. Enter the Auth0 domain, client ID and client secret, tick "Turn on sign-in with Auth0" and save. Optional: a connection (to skip the Auth0 chooser) and the button text.
4. The Auth0 button shows on the normal sign-in page (`/login`).

- A user signs in only when their verified Auth0 email matches the email of exactly one active user in any tenant, and lands in that tenant. Add the user in Settings > Users first.
- No match: the user is not signed in and sees no tenant.
- Sign out also ends the Auth0 session, so the next Auth0 sign-in asks again.
- The client secret is stored encrypted and never shown again.
- Set the app URL (Settings > General) so the callback URL uses your public address.

**Look**

- Light theme: off-white background, deep navy text, petrol accents (`#007993`).
- Dark theme: dark blue background, white text, teal accents (`#00cccc`).
- Fonts: Inter for text, JetBrains Mono for labels, table headers and buttons.
- Switch theme from the user menu at the bottom of the sidebar. The choice is kept in the browser.
- All colours are CSS variables at the end of `frontend/src/styles.css`.

**Upgrading** keeps your data. On start, every database (main and each tenant) is updated:

1. New tables and columns are added.
2. Pending migrations run once, in order. They are listed in `backend/app/database.py` (`MIGRATIONS`) and tracked in the `schema_migrations` table.
3. Before a migration runs, the database file is copied to `<name>.db.v<old version>.bak`.

To add a migration for a new feature: append a step with the next number. Never change a released step.

**Database backup**

- Daily, on by default. Kept 7 days (Settings > General > Server).
- Saved in `backups/YYYY-MM-DD/` next to the main database (change with `BACKUP_DIR`).
- Restore: stop the app, copy `main.db`, `tenants/*.db` and `secret.key` back, start the app.

**Status page on your own domain**

1. Settings > Status pages > Edit > set "Custom domain" (for example `status.example.com`).
2. Point the domain's DNS to this server.
3. Put HTTPS on your reverse proxy (nginx, Traefik, Caddy). Visitors to the domain see the status page.

**Public incident note**: on the Incidents page, "Acknowledge" has a public note. It is shown on status pages. The internal note stays private.

### Without compose

```bash
docker build -t myappsuptime:latest .
docker run -d --name myappsuptime -p 8000:8000 -v myappsuptime-data:/data myappsuptime:latest
```

### Ready-made image

Every push to `main`, `develop`, `release/*`, `feature/*` and every `v*` tag builds and publishes an image to GitHub Container Registry. Pull requests do not build images. Time stamps are UTC.

| Branch | Tags |
|---|---|
| any | `latest` (newest build of any branch) |
| `main` | `lts`, `20261112-1041` |
| `develop` | `beta`, `beta-20261112-1041` |
| `release/1.2.0` | `1.2.0`, `1.2.0-20261112-1041` |
| `feature/login` | `alpha-login`, `alpha-login-20261112-1041` |
| git tag `v17` | `v17` |

```bash
docker run -d --name myappsuptime -p 8000:8000 -v myappsuptime-data:/data ghcr.io/thangaduraiponnusamy/myappsuptime:latest
```

Production (one command; generate values with `openssl rand -base64 32` and keep them in a password manager):

```bash
docker run -d --name myappsuptime --restart unless-stopped -p 127.0.0.1:8000:8000 -e APP_ENV=production -e APP_URL=https://uptime.example.com -e DB_PASSWORD='<16+ chars>' -e SECRET_KEY='<32+ chars>' -v myappsuptime-data:/data ghcr.io/thangaduraiponnusamy/myappsuptime:latest
```

Start the line with a space so bash does not save it in history. Safer: `--env-file` (see [docs/USAGE.md](docs/USAGE.md#production-setup)).

### Docker container monitors

To monitor containers on the same host, the app needs the Docker socket. Mounts cannot be added to a running container, so remove and run it again with two extra options **before** the image name:

```bash
docker rm -f myappsuptime
docker run -d --name myappsuptime --restart unless-stopped \
  -p 127.0.0.1:8000:8000 \
  -e APP_ENV=production -e APP_URL=https://uptime.example.com \
  -e DB_PASSWORD='<same as before>' -e SECRET_KEY='<same as before>' \
  -v myappsuptime-data:/data \
  -v /var/run/docker.sock:/var/run/docker.sock:ro \
  --group-add $(stat -c %g /var/run/docker.sock) \
  ghcr.io/thangaduraiponnusamy/myappsuptime:latest
```

- Keep the same `DB_PASSWORD`, `SECRET_KEY` and data volume, or existing data cannot be read. To see the current values: `docker inspect myappsuptime --format '{{range .Config.Env}}{{println .}}{{end}}'`
- `--group-add` is needed because the app runs as user 10001, and the socket belongs to the `docker` group.

Check it:

```bash
docker inspect myappsuptime --format '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}'
docker exec myappsuptime ls -l /var/run/docker.sock
```

The first command must list `/var/run/docker.sock -> /var/run/docker.sock`. Then click **Check now** on the monitor.

| Error on the monitor | Fix |
|---|---|
| `Docker socket /var/run/docker.sock not found` | Socket not mounted: run the commands above (a restart is not enough) |
| `Permission denied` | Add `--group-add $(stat -c %g /var/run/docker.sock)` |
| Still not found, mount is listed | Remove any `--tmpfs /run` or `--tmpfs /var/run` option |
| Rootless Docker | Mount its socket: `-v /run/user/1000/docker.sock:/var/run/docker.sock:ro` |
| Monitor runs on a private location | Add the same two options to the probe container |

The socket gives full control of Docker, even with `:ro`. Add it only if you use Docker monitors. Compose example: [docs/USAGE.md](docs/USAGE.md#0-install-without-building).

### Images
| Image | What |
|---|---|
| `ghcr.io/thangaduraiponnusamy/myappsuptime` | Server (UI + API) |
| `ghcr.io/thangaduraiponnusamy/myappsuptime-probe` | Probe for private locations. See [docs/USAGE.md](docs/USAGE.md#13-private-locations-probes) |

Both images are built for amd64 and arm64, with the same tags. `DB_PASSWORD` works only on amd64.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `APP_ENV` | empty | `production` = app does not start unless `DB_PASSWORD`, `SECRET_KEY` and an `https://` `APP_URL` are set (see [docs/USAGE.md](docs/USAGE.md#production-setup)) |
| `API_TOKEN` | empty | Optional token for scripts: `Authorization: Bearer <token>` (acts as admin) |
| `DB_PASSWORD` | empty | Encrypts the whole database file (SQLCipher). Empty = plain database |
| `DB_PASSWORD_FILE` | empty | Read `DB_PASSWORD` from this file (Docker/Kubernetes secrets) |
| `SECRET_KEY` | empty | Key used to encrypt the SMTP password and webhook URLs. If empty, `secret.key` is created next to the DB |
| `SECRET_KEY_FILE` | `secret.key` next to the DB | Where the key file is kept when `SECRET_KEY` is not set |
| `APP_URL` | empty | App address for alert buttons and links, if not set in Settings > General |
| `TZ` | `UTC` | Time zone for alerts (for example `Asia/Kolkata`), if not set in Settings > General |
| `SESSION_DAYS` | `7` | How long a sign-in lasts |
| `DATABASE_URL` | `sqlite:////data/myappsuptime.db` | SQLAlchemy database URL |
| `TENANT_DATA_DIR` | `tenants/` next to the main DB | Where tenant database files live |
| `BACKUP_DIR` | `backups/` next to the main DB | Where daily backups are saved |
| `CORS_ORIGINS` | `http://localhost:4200` | Only for local dev |
| `FORWARDED_ALLOW_IPS` | `127.0.0.1,172.16.0.0/12` | Proxies whose `X-Forwarded-For` is trusted, so sign-in history shows the real visitor IP. The default covers a proxy on the Docker host or in another container. Behind Cloudflare, the `CF-Connecting-IP` header is used (only for requests that come from Cloudflare) |

## Local testing (without Docker)

Runs the API and the built UI together on one port. Commands are for Git Bash on Windows.

**First time only** (install backend and frontend dependencies, build the UI):

```bash
cd MyAppsUptime/backend
python -m venv .venv
.venv/Scripts/python.exe -m pip install -r requirements.txt

cd ../frontend
npm install
NG_CLI_ANALYTICS=false npx ng build
```

**Start the app:**

```bash
cd MyAppsUptime/backend
STATIC_DIR=../frontend/dist/myappsuptime-ui/browser .venv/Scripts/python.exe -m uvicorn app.main:app --port 8000
```

Open http://127.0.0.1:8000. Stop with `Ctrl+C`.

| Task | Command |
|---|---|
| Rebuild UI after frontend changes | `cd ../frontend && NG_CLI_ANALYTICS=false npx ng build` (then restart the app) |
| API docs | http://127.0.0.1:8000/docs |
| Local data file | `backend/myappsuptime.db` |
| Start fresh | Stop the app, delete `backend/myappsuptime.db`, start again |
| "Port 8000 already in use" | Another copy is running. Stop it, or use `--port 8001` |
| Run backend tests | `.venv/Scripts/python.exe -m pip install -r requirements-dev.txt && .venv/Scripts/python.exe -m pytest -q` |
| Run browser tests (UI built first) | From the repo root: `pip install -r e2e/requirements.txt && python -m playwright install chromium && python -m pytest e2e -q` |
| Run a probe locally | From the repo root: `SERVER_URL=http://127.0.0.1:8000 PROBE_TOKEN='<token>' python -m probe` |

On Linux or macOS use `.venv/bin/python` instead of `.venv/Scripts/python.exe`.

## Local development (live reload)

Backend:

```bash
cd backend
.venv/Scripts/python.exe -m uvicorn app.main:app --reload --port 8000
```

Frontend (second terminal):

```bash
cd frontend
npm start
```

Open http://localhost:4200. UI changes reload automatically.

## Sample UI (no backend needed)

| File | Shows |
|---|---|
| [preview/index.html](preview/index.html) | Overview dashboard (add `#dark` for dark mode) |
| [preview/monitor.html](preview/monitor.html) | Monitor details, SLA, chart |
| [preview/status.html](preview/status.html) | Public status page |

Screenshots of the real app are in [Screenshots](#screenshots).

## Folder layout

| Path | What |
|---|---|
| `backend/` | FastAPI app, checks, scheduler, models |
| `frontend/` | Angular 18 app |
| `preview/` | Static sample pages and screenshots |
| `branding/` | Logo files (SVG) and brand sheet |
| `probe/` | Probe for private locations |
| `probe/windows/` | Script that alerts when a Windows service (Docker Desktop, Azure DevOps agent) stops. See [docs/USAGE.md](docs/USAGE.md#windows-services-azure-devops-agent-docker) |
| `e2e/` | Browser tests (Playwright) |
| `docs/USAGE.md` | How to use the app |
| `docs/architecture.drawio` | Architecture diagram (open in draw.io) |
| `Dockerfile` | Builds UI + API into one image |
| `Dockerfile.probe` | Builds the probe image |

How to use it: [docs/USAGE.md](docs/USAGE.md)

## License

MIT. See [LICENSE](LICENSE).
