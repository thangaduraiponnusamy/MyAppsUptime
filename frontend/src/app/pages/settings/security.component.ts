import { Component, computed, effect, inject, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { ApiService, errorText } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import { BlockedIp, LockedAccount, FailedLogin, LoginEvent, ROLE_LABEL, ServerSettings, SessionInfo, TrustedNetwork } from '../../core/models';
import { ConfirmService } from '../../core/confirm.service';
import { PrefsService } from '../../core/prefs.service';
import { IconComponent } from '../../shared/icon.component';
import { MultiSelectComponent } from '../../shared/multi-select.component';
import { DayRange, RangePickerComponent, rangeQuery } from '../../shared/range-picker.component';

@Component({
  selector: 'app-settings-security',
  standalone: true,
  imports: [FormsModule, DatePipe, RouterLink, IconComponent, MultiSelectComponent, RangePickerComponent],
  template: `
    <h2 class="s-title">Security</h2>

    <section class="s-section">
      <h3>My account</h3>
      <dl class="s-facts">
        <dt>User name</dt><dd>{{ auth.user()?.username }}</dd>
        <dt>Name</dt><dd>{{ auth.user()?.name || '-' }}</dd>
        @if (!auth.isSuper()) { <dt>Email</dt><dd>{{ auth.user()?.email || '-' }}</dd> }
        <dt>Role</dt><dd>{{ roleLabel[auth.user()?.role ?? ''] }}</dd>
      </dl>
      @if (auth.isSuper()) {
        <form class="s-fields" (ngSubmit)="saveEmail()">
          <label>Email for security alerts
            <input name="email" type="email" [(ngModel)]="email" placeholder="you@example.com" autocomplete="email" />
            @if (auth.user()?.email) {
              <span>@if (auth.user()?.email_verified) { <span class="pill up">Verified</span> }
                @else { <span class="pill down">Not verified</span> }</span>
            }
          </label>
          <div class="row full">
            <button class="btn primary">Save email</button>
            @if (auth.user()?.email && !auth.user()?.email_verified) {
              <button type="button" class="btn" (click)="sendCode()">Send code</button>
            }
            @if (emailNotice()) { <span class="muted">{{ emailNotice() }}</span> }
          </div>
        </form>
        @if (auth.user()?.email && !auth.user()?.email_verified) {
          <p class="muted">Security alerts and password reset emails go only to a verified email.
            Click "Send code" and enter the 6-digit code from the email.</p>
          @if (codeSent()) {
            <form class="row" (ngSubmit)="verify()">
              <input name="code" [(ngModel)]="code" inputmode="numeric" maxlength="6" placeholder="6-digit code"
                     autocomplete="one-time-code" style="width: 10rem" />
              <button class="btn primary" [disabled]="!isCode()">Verify</button>
            </form>
          }
        }
      }
    </section>

    @if (!auth.isSuper()) {
    <section class="s-section">
      <h3>My alerts</h3>
      <div class="row">
        <app-multi-select class="grow" [options]="alertOptions()" [picked]="myAlerts()" (pickedChange)="saveAlerts($event)" placeholder="No alerts" />
        @if (alertsNotice()) { <span class="muted small">{{ alertsNotice() }}</span> }
      </div>
    </section>
    }

    @if (auth.isAdmin()) {
    <section class="s-section">
      <h3>Sign-in history</h3>
      <p class="muted">Sign-ins of all users are in the <a class="link" routerLink="/settings/audit">Audit log</a> (type "Sign-ins &amp; account").</p>
    </section>
    } @else {
    <section class="s-section">
      <h3>My sign-ins</h3>
      <p class="muted">Your last {{ prefs.limits().logins }} sign-ins (change in General).</p>
      @if (logins().length) {
        <div class="table-wrap"><table>
          <thead><tr><th>Time</th><th>Device</th><th class="hide-sm">IP address</th><th>Result</th></tr></thead>
          <tbody>
            @for (l of logins(); track l.id) {
              <tr>
                <td>{{ l.created_at | date: 'MMM d, y, HH:mm:ss' }}</td>
                <td>@if (l.device) {
                  <span class="device"><app-icon [name]="isPhone(l.device) ? 'phone' : 'monitor'" [size]="15" />{{ l.device }}</span>
                } @else { - }</td>
                <td class="hide-sm mono">{{ l.ip || '-' }}</td>
                <td><span class="pill" [class.up]="l.success" [class.down]="!l.success">{{ l.success ? 'Success' : 'Failed' }}</span></td>
              </tr>
            }
          </tbody>
        </table></div>
      } @else {
        <p class="muted">No sign-ins yet.</p>
      }
    </section>
    }

    <section class="s-section">
      <h3>Active sessions</h3>
      <p class="muted">Browsers where you are signed in.</p>
      @if (sessions().length) {
        <div class="table-wrap"><table>
          <thead><tr><th>Device</th><th class="hide-sm">IP address</th><th>Signed in</th><th>Last used</th><th></th></tr></thead>
          <tbody>
            @for (s of sessions(); track s.id) {
              <tr>
                <td><span class="device"><app-icon [name]="isPhone(s.device) ? 'phone' : 'monitor'" [size]="15" />{{ s.device || 'Unknown' }}</span>
                  @if (s.current) { <span class="pill up">This browser</span> }</td>
                <td class="hide-sm mono">{{ s.ip || '-' }}</td>
                <td class="nowrap">{{ s.created_at | date: 'MMM d, y, HH:mm' }}</td>
                <td class="nowrap">{{ s.last_used_at | date: 'MMM d, y, HH:mm' }}</td>
                <td>@if (!s.current) { <button class="btn sm" (click)="revoke(s)">Revoke</button> }</td>
              </tr>
            }
          </tbody>
        </table></div>
        @if (sessions().length > 1) {
          <button class="btn sm" (click)="revokeOthers()">Sign out all other sessions</button>
        }
      } @else {
        <p class="muted">No sessions (signed in with an API token).</p>
      }
      @if (sessionNotice()) { <span class="muted small">{{ sessionNotice() }}</span> }
    </section>

    @if (auth.canManage()) {
      <section class="s-section">
        <div class="s-head">
          <h3>Failed sign-ins <span class="count-badge">{{ shownFails().length }}</span></h3>
        </div>
        @if (auth.onMaster()) {
          <p class="muted">All teams, plus unknown user names. Accounts lock after several wrong passwords in a row, and an
            address with many failed sign-ins is blocked for a while. You get a mail when this happens (email above).
            The super admin is never locked.</p>
        } @else {
        <p class="muted">Users of this tenant. Accounts lock after several wrong passwords in a row, and an address with
          many failed sign-ins is blocked for a while. Admins with an email get a mail when this happens.</p>
        }
        @if (blocked().length) {
          <div class="table-wrap"><table>
            <thead><tr><th>Blocked address</th><th>Until</th><th class="hide-sm">Reason</th><th></th></tr></thead>
            <tbody>
              @for (b of blocked(); track b.ip) {
                <tr>
                  <td class="mono"><b>{{ b.ip }}</b></td>
                  <td class="nowrap">{{ b.until | date: 'MMM d, HH:mm' }}</td>
                  <td class="hide-sm">{{ b.reason }}</td>
                  <td><button class="btn sm" (click)="unblockIp(b)">Unblock</button></td>
                </tr>
              }
            </tbody>
          </table></div>
        }
        @if (locked().length) {
          <div class="table-wrap"><table>
            <thead><tr><th>Locked account</th>@if (auth.onMaster()) { <th>Team</th> }<th>Until</th><th></th></tr></thead>
            <tbody>
              @for (a of locked(); track a.tenant + '/' + a.username) {
                <tr>
                  <td><b>{{ a.username }}</b></td>
                  @if (auth.onMaster()) { <td>{{ a.tenant_name || a.tenant }}</td> }
                  <td class="nowrap">@if (a.reported) { <span class="pill down">Reported by user</span> }
                    @else { {{ a.locked_until | date: 'MMM d, HH:mm' }} }</td>
                  <td><button class="btn sm" (click)="unlock(a)">Unlock</button></td>
                </tr>
              }
            </tbody>
          </table></div>
        }
        <div class="toolbar">
          <input class="search" [placeholder]="auth.onMaster() ? 'Search user, team or IP...' : 'Search user or IP...'" [value]="failQ()" (input)="failQ.set($any($event.target).value)" />
          <span class="spacer"></span>
          <app-range-picker [hours]="failHours()" [custom]="failCustom()" (pick)="failHours.set($event); failCustom.set(null); loadFails()" (range)="failCustom.set($event); loadFails()" />
        </div>
        @if (failNotice()) { <p class="muted small">{{ failNotice() }}</p> }
        @if (shownFails().length) {
          <div class="table-wrap"><table>
            <thead><tr><th>Time</th><th>User</th>@if (auth.onMaster()) { <th>Team</th> }<th>IP address</th><th class="hide-sm">Device</th><th>Reason</th></tr></thead>
            <tbody>
              @for (f of shownFails(); track f.id) {
                <tr>
                  <td class="nowrap">{{ f.created_at | date: 'MMM d, y, HH:mm:ss' }}</td>
                  <td>{{ f.username }}</td>
                  @if (auth.onMaster()) { <td>{{ f.tenant_name || '-' }}</td> }
                  <td class="mono">{{ f.ip || '-' }}</td>
                  <td class="hide-sm">{{ f.device || '-' }}</td>
                  <td><span class="pill" [class.down]="f.reason !== 'unknown user'">{{ f.reason }}</span></td>
                </tr>
              }
            </tbody>
          </table></div>
        } @else {
          <p class="muted">No failed sign-ins.</p>
        }
      </section>
    }

    @if (auth.canManage()) {
      <section class="s-section">
        <h3>Trusted networks</h3>
        <p class="muted">Sign-ins from these networks get no "new sign-in" email
          ({{ auth.onMaster() ? 'applies to all teams' : 'applies to this team' }}). Failed sign-in alerts are still sent.
          One per line: IP or CIDR (IPv4 or IPv6), then an optional note. Host names are not supported.</p>
        <div class="s-fields">
          <label class="full">Networks
            <textarea rows="6" [(ngModel)]="trustedText" placeholder="165.225.122.0/23 Zscaler&#10;2400:7aa0:1700::/40"></textarea>
          </label>
        </div>
        <div class="row"><button class="btn primary" (click)="saveTrusted()">Save</button>
          @if (trustedNotice()) { <span class="muted">{{ trustedNotice() }}</span> }</div>
      </section>
    }

    @if (auth.onMaster() && server(); as s) {
      <section class="s-section">
        <h3>Monitor targets</h3>
        <p class="muted">Checks run by this server cannot reach private, local or cloud metadata addresses.
          Private locations are not limited. Applies to all tenants.</p>
        <div class="s-fields">
          <label class="check full"><input type="checkbox" [(ngModel)]="s.allow_private_targets" [disabled]="fixed('allow_private_targets')" />
            Allow private targets @if (fixed('allow_private_targets')) { <small class="muted">(set by environment variable)</small> }</label>
          <label class="full">Always allowed networks (CIDR, one per line)
            <textarea rows="3" [(ngModel)]="cidrs" placeholder="10.20.0.0/16" [disabled]="fixed('allowed_cidrs')"></textarea>
            @if (fixed('allowed_cidrs')) { <small class="muted">Set by environment variable.</small> }
          </label>
        </div>
        <div class="row"><button class="btn primary" (click)="saveTargets()">Save</button>
          @if (targetNotice()) { <span class="muted">{{ targetNotice() }}</span> }</div>
      </section>
    }

    <section class="s-section">
      <h3>Change password</h3>
      <form class="s-fields" (ngSubmit)="change()">
        <label>Current password <input name="c" type="password" [(ngModel)]="current" autocomplete="current-password" /></label>
        <label>New password <input name="n" type="password" [(ngModel)]="next" autocomplete="new-password" />
          <small class="muted">At least 8 characters.</small></label>
        <label>Repeat new password <input name="r" type="password" [(ngModel)]="repeat" autocomplete="new-password" /></label>
        <div class="row full">
          <button class="btn primary" [disabled]="!current || next.length < 8 || next !== repeat">Change password</button>
          @if (notice()) { <span class="muted">{{ notice() }}</span> }
        </div>
      </form>
    </section>

    <section class="s-section">
      <h3>Forgot password</h3>
      @if (auth.isSuper()) {
        <p class="muted">Use "Forgot password?" on the sign-in page (needs an email above and a mail server).
          Otherwise run this on the server:</p>
        <div class="code-box mono">python -m app.reset_password admin2 NEW_PASSWORD</div>
      } @else if (auth.isAdmin()) {
        <p class="muted">An admin sets a new password in Users.
          If every admin of this tenant is locked out, ask the super admin to set a new password for the tenant's sign-in user.</p>
      } @else {
        <p class="muted">Ask an admin to set a new password for you.</p>
      }
    </section>

    @if (auth.isAdmin()) {
    <section class="s-section">
      <h3>API access</h3>
      <p class="muted">Scripts and Prometheus can use a fixed token: start the server with
        <span class="mono">API_TOKEN</span> set and send it as <span class="mono">Authorization: Bearer ...</span>.
        It has admin rights, so keep it secret.</p>
    </section>
    }

  `,
})
export class SecuritySettingsComponent {
  auth = inject(AuthService);
  readonly roleLabel = ROLE_LABEL;
  prefs = inject(PrefsService);
  private api = inject(ApiService);
  private confirm = inject(ConfirmService);
  logins = signal<LoginEvent[]>([]);
  sessions = signal<SessionInfo[]>([]);
  sessionNotice = signal('');
  email = '';
  emailNotice = signal('');
  code = '';
  codeSent = signal(false);
  current = '';
  next = '';
  repeat = '';
  notice = signal('');
  alertOptions = computed(() => (this.auth.user()?.alert_options ?? []).map((o) => ({ id: o.id, label: o.name })));
  myAlerts = computed(() => new Set<number>(this.auth.user()?.alert_channels ?? this.alertOptions().map((o) => o.id)));
  alertsNotice = signal('');
  fails = signal<FailedLogin[]>([]);
  locked = signal<LockedAccount[]>([]);
  blocked = signal<BlockedIp[]>([]);
  failQ = signal('');
  failHours = signal(24);
  failCustom = signal<DayRange | null>(null);
  failNotice = signal('');
  shownFails = computed(() => {
    const q = this.failQ().trim().toLowerCase();
    return q ? this.fails().filter((f) => `${f.username} ${f.ip} ${f.tenant_name}`.toLowerCase().includes(q)) : this.fails();
  });
  server = signal<ServerSettings | null>(null);
  cidrs = '';
  targetNotice = signal('');
  trustedText = '';
  trustedNotice = signal('');

  constructor() {
    effect(() => {
      if (this.auth.isAdmin()) return;
      this.api.logins(this.prefs.limits().logins).subscribe((l) => this.logins.set(l));
    });
    this.loadSessions();
    this.email = this.auth.user()?.email ?? '';
    if (this.auth.canManage()) this.loadFails();
    if (this.auth.canManage()) this.api.trusted().subscribe((t) => this.setTrusted(t));
    if (this.auth.onMaster()) this.api.server().subscribe((s) => this.setServer(s));
  }

  private setServer(s: ServerSettings): void {
    this.server.set({ ...s });
    this.cidrs = s.allowed_cidrs.join('\n');
  }

  fixed(key: string): boolean {
    return !!this.server()?.env_fixed?.includes(key);
  }

  private setTrusted(t: { networks: TrustedNetwork[] }): void {
    this.trustedText = t.networks.map((n) => `${n.network} ${n.note}`.trim()).join('\n');
  }

  saveTrusted(): void {
    const networks = this.trustedText.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
      .map((l) => { const [network, ...note] = l.split(/\s+/); return { network, note: note.join(' ') }; });
    this.api.saveTrusted({ networks }).subscribe({
      next: (t) => { this.setTrusted(t); this.trustedNotice.set('Saved.'); },
      error: (e) => this.trustedNotice.set(errorText(e)),
    });
  }

  saveTargets(): void {
    const s = this.server()!;
    this.api.saveServer({
      backup_enabled: s.backup_enabled, backup_keep_days: s.backup_keep_days, dns_cache: s.dns_cache,
      allow_private_targets: s.allow_private_targets, allowed_cidrs: this.cidrs.split(/[\s,]+/).filter(Boolean),
    }).subscribe({
      next: (r) => { this.setServer(r); this.targetNotice.set('Saved.'); },
      error: (e) => this.targetNotice.set(errorText(e)),
    });
  }

  saveEmail(): void {
    const changed = (this.email.trim() || null) !== (this.auth.user()?.email ?? null);
    this.auth.setEmail(this.email.trim() || null).subscribe({
      next: (me) => {
        this.emailNotice.set('Saved.');
        if (changed) this.codeSent.set(false);
        if (changed && me.email) this.sendCode();
      },
      error: (e) => this.emailNotice.set(errorText(e)),
    });
  }

  sendCode(): void {
    this.auth.sendEmailCode().subscribe({
      next: (r) => {
        this.codeSent.set(true);
        this.code = '';
        this.emailNotice.set(`Code sent to ${r.sent_to}. It expires in ${r.minutes} minutes.`);
      },
      error: (e) => this.emailNotice.set(errorText(e)),
    });
  }

  isCode(): boolean {
    return /^\d{6}$/.test(this.code.trim());
  }

  verify(): void {
    this.auth.verifyEmail(this.code.trim()).subscribe({
      next: () => { this.codeSent.set(false); this.code = ''; this.emailNotice.set('Email verified.'); },
      error: (e) => this.emailNotice.set(errorText(e)),
    });
  }

  loadSessions(): void {
    this.api.sessions().subscribe((s) => this.sessions.set(s));
  }

  loadFails(): void {
    this.api.failedLogins(rangeQuery(this.failHours(), this.failCustom())).subscribe({
      next: (r) => { this.fails.set(r.events); this.locked.set(r.locked); this.blocked.set(r.blocked ?? []); },
      error: (e) => this.failNotice.set(errorText(e)),
    });
  }

  async unblockIp(b: BlockedIp): Promise<void> {
    const ok = await this.confirm.ask({ title: 'Unblock address', message: `Unblock ${b.ip}?`, action: 'Unblock' });
    if (!ok) return;
    this.api.unblockIp(b.ip).subscribe({
      next: () => { this.failNotice.set(`${b.ip} unblocked.`); this.loadFails(); },
      error: (e) => this.failNotice.set(errorText(e)),
    });
  }

  async unlock(a: LockedAccount): Promise<void> {
    const ok = await this.confirm.ask({ title: 'Unlock account', message: `Unlock ${a.username}?`, action: 'Unlock' });
    if (!ok) return;
    this.api.unlockAccount(a.tenant, a.username).subscribe({
      next: () => { this.failNotice.set(`${a.username} unlocked.`); this.loadFails(); },
      error: (e) => this.failNotice.set(errorText(e)),
    });
  }

  async revoke(s: SessionInfo): Promise<void> {
    const ok = await this.confirm.ask({ title: 'Revoke session', message: `Sign out ${s.device || 'this session'}?`, action: 'Revoke' });
    if (!ok) return;
    this.api.revokeSession(s.id).subscribe({
      next: () => this.loadSessions(),
      error: (e) => this.sessionNotice.set(errorText(e)),
    });
  }

  async revokeOthers(): Promise<void> {
    const ok = await this.confirm.ask({ title: 'Sign out other sessions', message: 'Sign out everywhere except this browser?', action: 'Sign out' });
    if (!ok) return;
    this.api.revokeOtherSessions().subscribe({
      next: (r) => { this.sessionNotice.set(`${r.revoked} signed out.`); this.loadSessions(); },
      error: (e) => this.sessionNotice.set(errorText(e)),
    });
  }

  isPhone(device: string): boolean {
    return /Android|iPhone|iPad/.test(device);
  }

  saveAlerts(picked: Set<number>): void {
    this.auth.setAlerts([...picked]).subscribe({
      next: () => this.alertsNotice.set('Saved.'),
      error: (e) => this.alertsNotice.set(errorText(e)),
    });
  }

  change(): void {
    this.auth.changePassword(this.current, this.next).subscribe({
      next: () => {
        this.current = this.next = this.repeat = '';
        this.notice.set('Password changed.');
      },
      error: (e) => this.notice.set(errorText(e)),
    });
  }
}
