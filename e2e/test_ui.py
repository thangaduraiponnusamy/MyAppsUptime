from playwright.sync_api import expect

from conftest import call, sign_in


def test_sign_in(page, server):
    base, _ = server
    page.goto(f"{base}/login")
    page.locator("input[name=u]").fill("main")
    page.locator("input[name=p]").fill("wrong-password")
    page.locator("button.btn.primary").click()
    expect(page.locator(".auth-error")).to_be_visible()
    sign_in(page, base)
    expect(page).to_have_url(f"{base}/")


def test_dashboard_lists_monitors(page, server):
    base, token = server
    call(base, "POST", "/api/monitors", {"name": "E2E dashboard", "type": "http", "target": f"{base}/health"}, token)
    sign_in(page, base)
    expect(page.locator("a.mrow", has_text="E2E dashboard")).to_be_visible()


def test_monitor_detail(page, server):
    base, token = server
    m = call(base, "POST", "/api/monitors", {"name": "E2E detail", "type": "http", "target": f"{base}/health"}, token)
    sign_in(page, base)
    page.locator("a.mrow", has_text="E2E detail").click()
    expect(page).to_have_url(f"{base}/monitors/{m['id']}")
    expect(page.get_by_role("heading", name="E2E detail")).to_be_visible()
    expect(page.get_by_role("button", name="Check now")).to_be_enabled()
    expect(page.get_by_role("heading", name="Response time")).to_be_visible()


PAGES = ["/", "/activity", "/incidents", "/maintenance", "/monitors/new", "/status-pages", "/automation",
         "/automation/jobs", "/settings/general", "/settings/notifications", "/settings/projects", "/settings/users",
         "/settings/features", "/settings/locations", "/settings/security", "/settings/audit", "/settings/backup",
         "/settings/about"]
SUPER_PAGES = ["/settings/tenants", "/settings/notices", "/automation", "/automation/jobs", "/settings/general",
               "/settings/notifications", "/settings/security", "/settings/audit", "/settings/backup", "/settings/about"]


def _visit_all(page, base: str, paths: list[str], prefix: str = "") -> None:
    """Open every page on desktop and phone size; no page may scroll sideways on the phone."""
    import os
    shots = os.environ.get("E2E_SHOTS")
    for width, height, tag in ((1280, 900, ""), (390, 844, "m_")):
        page.set_viewport_size({"width": width, "height": height})
        for path in paths:
            page.goto(f"{base}{path}")
            page.wait_for_timeout(800)
            expect(page.locator("main.main")).to_be_visible()
            if tag:
                assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1"), \
                    f"{path} scrolls sideways on mobile"
            if shots:
                name = prefix + tag + (path.strip("/").replace("/", "_") or "dashboard")
                page.screenshot(path=os.path.join(shots, name + ".png"), full_page=True)


def test_pages_render_without_errors(page, server):
    base, token = server
    # Data so lists, tables and alerts are filled on every page
    proj = call(base, "POST", "/api/projects", {"name": "Shop platform"}, token)
    down = call(base, "POST", "/api/monitors", {"name": "Billing API with a long service name", "type": "http",
                "target": "http://127.0.0.1:1/very/long/path/to/check", "project_id": proj["id"]}, token)
    for _ in range(4):
        call(base, "POST", f"/api/monitors/{down['id']}/check", None, token)
        page.wait_for_timeout(700)
    # Alerts are only recorded when sent; add a few directly
    import sqlite3
    from datetime import datetime, timezone
    from conftest import DATA
    now = datetime.now(timezone.utc).replace(tzinfo=None).isoformat(sep=" ")
    with sqlite3.connect(DATA["db"]) as db:
        for st, msg in (("down", "Connection refused while connecting to 127.0.0.1:1"), ("up", "Back up after 4 minutes"),
                        ("degraded", "Slow: 2400 ms for 3 checks")):
            db.execute("INSERT INTO alert_events (monitor_id, name, status, message, sent_to, errors, created_at)"
                       " VALUES (?, ?, ?, ?, ?, '', ?)", (down["id"], down["name"], st, msg, '["Team e-mail", "Teams ops channel"]', now))
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    sign_in(page, base)
    _visit_all(page, base, PAGES)
    assert errors == []


def test_super_admin_pages(page, server):
    """admin2 on master: tenants, notices, automation and platform settings; monitor pages send him back to Tenants."""
    base, _ = server
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("response", lambda r: "/api/" in r.url and r.status >= 400 and errors.append(f"{r.status} {r.url}"))
    sign_in(page, base, "admin2", "Tenants")
    expect(page).to_have_url(f"{base}/settings/tenants")
    expect(page.locator("td", has_text="Main").first).to_be_visible()
    for path in ("/", "/settings/users", "/activity"):
        page.goto(f"{base}{path}")
        page.get_by_role("heading", name="Tenants", exact=True).wait_for()
        expect(page).to_have_url(f"{base}/settings/tenants")
    page.goto(f"{base}/settings/general")
    expect(page.get_by_text("Sign-in history rows")).to_be_visible()
    expect(page.get_by_text("Alert rows per page")).to_have_count(0)
    expect(page.get_by_text("Keep audit log for (days)")).to_be_visible()
    page.goto(f"{base}/settings/backup")
    expect(page.get_by_role("button", name="Backup now")).to_be_visible()
    page.goto(f"{base}/settings/security")
    expect(page.get_by_role("heading", name="Monitor targets")).to_be_visible()
    expect(page.get_by_text("All teams, plus unknown user names")).to_be_visible()
    _visit_all(page, base, SUPER_PAGES, "super_")
    assert errors == []


def test_super_admin_creates_tenant_and_opens_it(page, server):
    """New tenant gets a sign-in user named like its ID; the super admin can open it and go back."""
    base, _ = server
    import os
    shots = os.environ.get("E2E_SHOTS")
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    sign_in(page, base, "admin2", "Tenants")
    page.get_by_role("button", name="Add tenant").click()
    page.locator("input[name=nm]").fill("Blue Shop")
    expect(page.locator("input[name=sl]")).to_have_value("blueshop")
    page.locator("input[name=sl]").fill("")
    page.locator("input[name=sl]").press_sequentially("Blue-Shop2")
    expect(page.locator("input[name=sl]")).to_have_value("blueshop2")  # small letters and digits only
    page.locator("input[name=ap]").fill("Temp12345")
    if shots:
        page.screenshot(path=os.path.join(shots, "super_tenant_create.png"), full_page=True)
    page.get_by_role("button", name="Create tenant").click()
    expect(page.get_by_text('Sign in with user name "blueshop2"')).to_be_visible()
    row = page.locator("tr", has_text="Blue Shop")
    expect(row.locator("td.mono")).to_have_text("blueshop2")
    # Set a password for the sign-in user
    row.get_by_role("button", name="Set password").click()
    page.locator("input[name=np]").fill("Other12345")
    page.locator("input[name=mc]").uncheck()
    if shots:
        page.screenshot(path=os.path.join(shots, "super_tenant_password.png"), full_page=True)
    page.locator("form button.btn.primary", has_text="Set password").click()
    expect(page.get_by_text('Password set for "blueshop2"')).to_be_visible()
    # Open the tenant: tenant menu, banner, admin pages; then back to master
    row.get_by_role("button", name="Open").click()
    page.get_by_role("heading", name="Dashboard", exact=True).wait_for()
    expect(page.locator(".notice-bar", has_text="Blue Shop")).to_be_visible()
    page.goto(f"{base}/settings/users")
    expect(page.locator("td", has_text="blueshop2").first).to_be_visible()
    if shots:
        for w, h, tag in ((1280, 900, ""), (390, 844, "m_")):
            page.set_viewport_size({"width": w, "height": h})
            page.wait_for_timeout(400)
            page.screenshot(path=os.path.join(shots, f"super_{tag}open_users.png"), full_page=True)
        page.set_viewport_size({"width": 1280, "height": 900})
    page.locator("main .notice-bar").get_by_role("button", name="Back to master").click()
    page.get_by_role("heading", name="Tenants", exact=True).wait_for()
    expect(page.locator(".notice-bar", has_text="working inside")).to_have_count(0)
    # The tenant's own sign-in works with the new password
    page.context.clear_cookies()
    page.evaluate("localStorage.clear()")
    page.goto(f"{base}/login")
    page.locator("input[name=u]").fill("blueshop2")
    page.locator("input[name=p]").fill("Other12345")
    page.locator("button.btn.primary").click()
    page.get_by_role("heading", name="Dashboard", exact=True).wait_for()
    assert errors == []


def test_platform_notice_shows_in_tenants(page, server):
    base, _ = server
    from conftest import DATA
    root = DATA["root"]
    n = call(base, "POST", "/api/platform/notices", {"message": "Planned downtime Sunday 02:00 UTC",
                                                     "severity": "critical"}, root)
    try:
        sign_in(page, base)
        bar = page.locator(".notice-bar", has_text="Planned downtime")
        expect(bar).to_be_visible()
        expect(bar.locator(".nb-close")).to_have_count(0)  # critical notices cannot be hidden
        page.set_viewport_size({"width": 390, "height": 844})
        expect(bar).to_be_visible()
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")
    finally:
        call(base, "DELETE", f"/api/platform/notices/{n['id']}", None, root)


def test_audit_log_has_sign_ins(page, server):
    base, _ = server
    sign_in(page, base)
    page.goto(f"{base}/settings/audit")
    page.locator(".toolbar app-select .ms-box").click()
    page.locator(".ms-row", has_text="Sign-ins & account").click()
    expect(page.locator("td", has_text="signed in").first).to_be_visible()
