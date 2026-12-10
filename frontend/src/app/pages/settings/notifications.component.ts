import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { ApiService, errorText } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import { ConfirmService } from '../../core/confirm.service';
import { Channel, ChannelType, Project, SmtpSettings } from '../../core/models';
import { MultiSelectComponent } from '../../shared/multi-select.component';

const TYPE_LABELS: Record<ChannelType, string> = {
  teams: 'Microsoft Teams', email: 'Email', telegram: 'Telegram', discord: 'Discord', googlechat: 'Google Chat',
  ntfy: 'ntfy (phone push)', slack: 'Slack / Mattermost / Rocket.Chat', webhook: 'Webhook',
};

const URL_HELP: Partial<Record<ChannelType, [string, string, string]>> = {
  teams: ['Teams workflow / incoming webhook URL', 'https://...',
    'In Teams: channel > Workflows > "Post to a channel when a webhook request is received". Alerts arrive as cards.'],
  discord: ['Discord webhook URL', 'https://discord.com/api/webhooks/...',
    'In Discord: Server settings > Integrations > Webhooks > New webhook > Copy webhook URL.'],
  googlechat: ['Google Chat webhook URL', 'https://chat.googleapis.com/v1/spaces/...',
    'In Google Chat: space name > Apps & integrations > Webhooks > Add webhook, copy the URL.'],
  ntfy: ['ntfy server and topic', 'https://ntfy.sh/my-team-alerts',
    'Install the ntfy app and subscribe to the same topic. Use a long, hard-to-guess topic name: anyone who knows it can read the alerts.'],
  slack: ['Incoming webhook URL', 'https://hooks.slack.com/services/...', 'Also works with Mattermost and Rocket.Chat incoming webhooks.'],
};

const TG_PREFIX = 'https://api.telegram.org/bot';

type PushState = 'unsupported' | 'blocked' | 'off' | 'on' | 'busy';

function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(message)), ms)));
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

function b64ToBytes(value: string): Uint8Array {
  const raw = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

const emptyChannel = (): Channel => ({
  name: '', type: 'teams', url: '', recipients: [], tags: [], project_ids: [], active: true,
});

@Component({
  selector: 'app-settings-notifications',
  standalone: true,
  imports: [FormsModule, MultiSelectComponent],
  template: `
    <h2 class="s-title">Notifications</h2>
    @if (auth.onMaster()) {
      <p class="muted">Your alerts: failed or recovered automation jobs and servers. Channels without tags get them.</p>
    } @else {
    <p class="muted">Alerts go out when a monitor goes down, becomes degraded or recovers.
      Members of a project also get emails for that project (see Projects).</p>
    }

    <section class="s-section">
      <div class="s-head">
        <h3>Alert channels <span class="count-badge">{{ channels().length }}</span></h3>
        @if (!editing()) { <button class="btn primary sm" (click)="edit(null)">Add channel</button> }
      </div>

      @if (editing(); as c) {
        <form class="s-fields s-box" (ngSubmit)="saveChannel()">
          <label>Name <input name="name" [(ngModel)]="c.name" placeholder="Project 1 on-call" required /></label>
          <label>Type
            <select name="type" [(ngModel)]="c.type">
              @for (t of types; track t) { <option [value]="t">{{ typeLabels[t] }}</option> }
            </select>
          </label>
          @if (c.type === 'email') {
            <label class="full">Email addresses (comma separated)
              <input name="rcpt" [(ngModel)]="recipientsText" placeholder="ops@example.com, lead@example.com" />
            </label>
          } @else if (c.type === 'telegram') {
            <label>Bot token
              <input name="tgToken" type="password" [(ngModel)]="tgToken" placeholder="123456789:AA..." autocomplete="off" />
            </label>
            <label>Chat ID
              <input name="tgChat" [(ngModel)]="tgChat" placeholder="-1001234567890 or @mychannel" />
            </label>
            <small class="muted full">1. In Telegram, message &#64;BotFather, send /newbot and copy the token.
              2. Add the bot to your group or channel (as admin for channels) and send it a message.
              3. Open https://api.telegram.org/bot&lt;token&gt;/getUpdates and copy "chat":{{ '{' }}"id": ...{{ '}' }}.</small>
          } @else {
            <label class="full">{{ urlHelp[c.type]?.[0] ?? 'Webhook URL' }}
              <input name="url" [(ngModel)]="c.url" [placeholder]="urlHelp[c.type]?.[1] ?? 'https://...'" />
              @if (urlHelp[c.type]; as h) {
                <small class="muted">{{ h[2] }}</small>
              }
            </label>
          }
          @if (!auth.onMaster()) {
          <label class="full">Projects
            <app-multi-select [options]="projectOptions()" [picked]="chanProjects()" (pickedChange)="setProjects(c, $event)"
              placeholder="All projects" empty="No projects yet." />
            <small class="muted">None selected = all projects. A project can also pick its own channels in Projects.</small>
          </label>
          }
          <label class="full">Only for tags (optional, comma separated)
            <input name="tags" [(ngModel)]="tagsText" placeholder="prod, critical" />
          </label>
          <label class="check full"><input type="checkbox" name="active" [(ngModel)]="c.active" /> Active</label>
          @if (error()) { <p class="error full">{{ error() }}</p> }
          <div class="row full">
            <button class="btn primary" [disabled]="!c.name">Save</button>
            <button type="button" class="btn" (click)="editing.set(null)">Cancel</button>
          </div>
        </form>
      }

      <table>
        <thead><tr><th>Name</th><th>Type</th><th>Sends to</th>@if (!auth.onMaster()) { <th class="hide-sm">Projects</th> }<th></th></tr></thead>
        <tbody>
          @for (c of channels(); track c.id) {
            <tr [class.muted]="!c.active">
              <td><b>{{ c.name }}</b> @if (!c.active) { <span class="tag">off</span> }</td>
              <td><span class="type-badge">{{ typeLabels[c.type] }}</span></td>
              <td class="ellipsis">{{ sendsTo(c) }}</td>
              @if (!auth.onMaster()) {
              <td class="hide-sm">
                @for (n of projectNames(c); track n) { <span class="tag">{{ n }}</span> } @empty { <span class="muted">All</span> }
                @for (t of c.tags; track t) { <span class="tag">#{{ t }}</span> }
              </td>
              }
              <td class="row nowrap">
                <button class="btn sm" (click)="test(c)">Test</button>
                <button class="btn sm" (click)="edit(c)">Edit</button>
                <button class="btn sm danger" (click)="remove(c)">Delete</button>
              </td>
            </tr>
          } @empty {
            <tr><td [attr.colspan]="auth.onMaster() ? 4 : 5" class="empty">No channels yet. Add Teams or email to get alerts.</td></tr>
          }
        </tbody>
      </table>
      @if (notice()) { <p class="muted">{{ notice() }}</p> }
    </section>

    <section class="s-section">
      <h3>Push on this device</h3>
      <p class="muted">Get {{ auth.onMaster() ? 'your alerts' : 'down, up and warning alerts for your services' }} as browser notifications on this device.
        Needs HTTPS (or localhost).</p>
      <p>Status: <b>{{ pushLabels[pushState()] }}</b></p>
      @if (pushState() === 'blocked') {
        <small class="muted">To allow: click the icon left of the address bar > Notifications > Allow, then reload this page.</small>
      }
      <div class="row">
        @if (pushState() === 'off') { <button class="btn primary" (click)="enablePush()">Enable</button> }
        @if (pushState() === 'on') {
          <button class="btn" (click)="testPush()">Send test</button>
          <button class="btn" (click)="localTest()">Local test</button>
          <button class="btn danger" (click)="disablePush()">Disable</button>
        }
      </div>
      @if (pushState() === 'on') {
        <small class="muted">Send test goes through the server. Local test only checks that this browser can show notifications.
          If neither shows: Windows Settings > System > Notifications - turn on Google Chrome (or your browser) and turn off
          Do not disturb / Focus assist. If only Local test shows, the network may block the browser's push service.</small>
      }
      @if (pushNotice()) { <p class="muted">{{ pushNotice() }}</p> }
    </section>

    <section class="s-section">
      <h3>Email server (SMTP)</h3>
      <p class="muted">Needed for email alerts and password reset emails. Office 365: smtp.office365.com, 587, STARTTLS.
        Gmail: smtp.gmail.com, 465, SSL/TLS, with an app password (Google account > Security > App passwords).
        @if (auth.onMaster()) { <b>This is also the default email server for tenants that have none.</b> }
        @if (adminSmtp() && !smtp.host) { <b>Not set: the admin's email server is used.</b> }</p>
      <form class="s-fields" (ngSubmit)="saveSmtp()">
        <label>Host <input name="host" [(ngModel)]="smtp.host" placeholder="smtp.office365.com" /></label>
        <label>Port <input name="port" type="number" min="1" max="65535" [(ngModel)]="smtp.port" /></label>
        <label>Security
          <select name="sec" [ngModel]="smtp.security" (ngModelChange)="smtp.security = $event; smtp.port = SMTP_PORTS[$event]">
            <option value="starttls">STARTTLS</option><option value="ssl">SSL/TLS</option><option value="none">None</option>
          </select>
        </label>
        <label>From address <input name="from" [(ngModel)]="smtp.from_addr" placeholder="uptime@example.com" /></label>
        <label>User name <input name="user" [(ngModel)]="smtp.username" autocomplete="off" /></label>
        <label>Password
          <input name="pw" type="password" [(ngModel)]="smtpPassword" autocomplete="new-password"
                 [placeholder]="smtp.has_password ? 'Saved - leave empty to keep' : ''" />
        </label>
        <div class="row full">
          <button class="btn primary">Save</button>
          <input name="to" [(ngModel)]="testTo" placeholder="Send test to..." style="max-width: 240px" />
          <button type="button" class="btn" [disabled]="!testTo" (click)="testSmtp()">Send test email</button>
        </div>
        @if (smtpNotice()) { <p class="muted full">{{ smtpNotice() }}</p> }
      </form>
    </section>
  `,
})
export class NotificationSettingsComponent {
  private api = inject(ApiService);
  auth = inject(AuthService);
  private confirm = inject(ConfirmService);
  readonly types: ChannelType[] = ['teams', 'email', 'telegram', 'discord', 'googlechat', 'ntfy', 'slack', 'webhook'];
  readonly typeLabels = TYPE_LABELS;
  readonly urlHelp = URL_HELP;
  readonly SMTP_PORTS: Record<string, number> = { starttls: 587, ssl: 465, none: 25 };
  channels = signal<Channel[]>([]);
  projects = signal<Project[]>([]);
  projectOptions = computed(() => this.projects().map((p) => ({ id: p.id!, label: p.name })));
  chanProjects = signal(new Set<number>());
  editing = signal<Channel | null>(null);
  recipientsText = '';
  tagsText = '';
  tgToken = '';
  tgChat = '';
  error = signal('');
  notice = signal('');
  smtp: SmtpSettings = { host: '', port: 587, security: 'starttls', username: '', from_addr: '' };
  smtpPassword = '';
  testTo = '';
  smtpNotice = signal('');
  adminSmtp = signal(false);
  private projectById = computed(() => new Map(this.projects().map((p) => [p.id!, p.name])));

  readonly pushLabels: Record<PushState, string> = {
    unsupported: 'Not available in this browser (or no HTTPS)', blocked: 'Blocked in the browser settings',
    off: 'Off', on: 'On', busy: 'Working...',
  };
  pushState = signal<PushState>('unsupported');
  pushNotice = signal('');

  constructor() {
    this.load();
    this.refreshPush();
    this.api.smtp().subscribe((s) => (this.smtp = s));
    if (this.auth.onMaster()) return;  // no projects on master; its SMTP is the default itself
    this.api.projects().subscribe((p) => this.projects.set(p));
    this.api.adminDefaults().subscribe((d) => this.adminSmtp.set(d.smtp));
  }

  private async registration(): Promise<ServiceWorkerRegistration | undefined> {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !window.isSecureContext) return undefined;
    // main.ts registers on page load; this page may open before that
    const reg = await withTimeout(navigator.serviceWorker.getRegistration('/'), 5000, 'The service worker did not answer.');
    return reg ?? withTimeout(navigator.serviceWorker.register('/sw.js', { scope: '/' }), 10000, 'The service worker could not be loaded.');
  }

  async refreshPush(): Promise<void> {
    try {
      const reg = await this.registration();
      if (!reg) return this.pushState.set('unsupported');
      if (Notification.permission === 'denied') return this.pushState.set('blocked');
      const sub = await withTimeout(reg.pushManager.getSubscription(), 5000, 'The browser did not answer.');
      this.pushState.set(sub && Notification.permission === 'granted' ? 'on' : 'off');
    } catch (e: any) {
      this.pushState.set('off');
      this.pushNotice.set(errorText(e));
    }
  }

  async enablePush(): Promise<void> {
    this.pushState.set('busy');
    this.pushNotice.set('');
    try {
      if (!(await this.registration())) return void this.refreshPush();
      const permission = await withTimeout(Notification.requestPermission(), 60000,
        'No answer to the notification prompt. Allow notifications with the icon in the address bar, then try again.');
      if (permission !== 'granted') return void this.refreshPush();
      const reg = await withTimeout(navigator.serviceWorker.ready, 10000, 'The service worker is not active. Reload the page and try again.');
      const { public_key } = await withTimeout(firstValueFrom(this.api.pushKey()), 15000, 'The server did not answer.');
      const old = await withTimeout(reg.pushManager.getSubscription(), 5000, 'The browser did not answer.');
      if (old) {  // it may belong to an older server key; also drop it on the server
        await withTimeout(firstValueFrom(this.api.pushUnsubscribe(old.endpoint)), 15000, '').catch(() => undefined);
        await withTimeout(old.unsubscribe(), 10000, '').catch(() => undefined);
      }
      const sub = await withTimeout(
        reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(public_key) }), 20000,
        'The browser push service did not answer. In Brave turn on "Use Google services for push messaging"; company networks may block it.');
      await withTimeout(firstValueFrom(this.api.pushSubscribe(sub.toJSON())), 15000, 'The server did not answer.');
      this.pushNotice.set('Push is on for this device. Click Send test to check it.');
    } catch (e: any) {
      this.pushNotice.set(errorText(e));
    }
    this.refreshPush();
  }

  async disablePush(): Promise<void> {
    this.pushState.set('busy');
    try {
      const sub = await (await this.registration())?.pushManager.getSubscription();
      if (sub) {
        await withTimeout(firstValueFrom(this.api.pushUnsubscribe(sub.endpoint)), 15000, 'The server did not answer.');
        await withTimeout(sub.unsubscribe(), 10000, 'The browser did not answer.');
        this.pushNotice.set('Push is off for this device.');
      }
    } catch (e: any) {
      this.pushNotice.set(errorText(e));
    }
    this.refreshPush();
  }

  async testPush(): Promise<void> {
    this.pushNotice.set('Sending test...');
    try {
      const sub = await (await this.registration())?.pushManager.getSubscription();
      const r = await firstValueFrom(this.api.pushTest(sub?.endpoint ?? ''));
      const here = r.results.find((x) => x.this_device);
      if (r.this_device === false) {
        this.pushNotice.set('This device is not registered on the server. Click Disable, then Enable.');
      } else if (here && !here.ok) {
        this.pushNotice.set(`Push service refused it (${here.error || 'HTTP ' + here.status}). Click Disable, then Enable.`);
      } else {
        const list = r.results.map((x) => `${x.device}${x.this_device ? ' (this device)' : ''}: ${x.ok ? 'sent' : x.error}`).join('; ');
        this.pushNotice.set(`Push service: ${list}. Nothing shown within a minute? See the hints above and try Local test.`);
      }
    } catch (e: any) {
      this.pushNotice.set(errorText(e));
    }
  }

  async localTest(): Promise<void> {
    try {
      const reg = await this.registration();
      if (!reg) return;
      await withTimeout(reg.showNotification('MyAppsUptime', { body: 'Local test: this browser can show notifications.', tag: 'local-test' }),
        5000, 'The browser did not show it.');
      this.pushNotice.set('Local test shown. If you see nothing, notifications are blocked in Windows or the browser.');
    } catch (e: any) {
      this.pushNotice.set(errorText(e));
    }
  }

  load(): void {
    this.api.channels().subscribe((list) => this.channels.set(list));
  }

  projectNames(c: Channel): string[] {
    return c.project_ids.map((id) => this.projectById().get(id) ?? `#${id}`);
  }

  host(url: string): string {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  }

  sendsTo(c: Channel): string {
    if (c.type === 'email') return c.recipients.join(', ');
    if (c.type === 'telegram') return `Chat ${c.url.split('?chat_id=')[1] ?? ''}`;
    if (c.type === 'ntfy') return c.url.replace(/^https?:\/\//, '');
    return this.host(c.url);
  }

  edit(c: Channel | null): void {
    const copy = c ? { ...c, project_ids: [...c.project_ids] } : emptyChannel();
    this.recipientsText = copy.recipients.join(', ');
    this.tagsText = copy.tags.join(', ');
    const tg = copy.type === 'telegram' ? copy.url.slice(TG_PREFIX.length).split('/sendMessage?chat_id=') : [];
    this.tgToken = tg[0] ?? '';
    this.tgChat = tg[1] ?? '';
    this.error.set('');
    this.chanProjects.set(new Set(copy.project_ids));
    this.editing.set(copy);
  }

  setProjects(c: Channel, ids: Set<number>): void {
    c.project_ids = [...ids];
    this.chanProjects.set(ids);
  }

  saveChannel(): void {
    const c = this.editing()!;
    const split = (s: string) => s.split(',').map((t) => t.trim()).filter(Boolean);
    const body: Channel = { ...c, recipients: split(this.recipientsText), tags: split(this.tagsText) };
    if (c.type === 'telegram') {
      body.url = `${TG_PREFIX}${this.tgToken.trim()}/sendMessage?chat_id=${encodeURIComponent(this.tgChat.trim()).replace('%40', '@')}`;
    }
    const call = c.id ? this.api.updateChannel(c.id, body) : this.api.createChannel(body);
    call.subscribe({
      next: () => {
        this.editing.set(null);
        this.load();
      },
      error: (e) => this.error.set(errorText(e)),
    });
  }

  test(c: Channel): void {
    this.notice.set(`Sending test to ${c.name}...`);
    this.api.testChannel(c.id!).subscribe({
      next: () => this.notice.set(`Test sent to ${c.name}.`),
      error: (e) => this.notice.set(errorText(e)),
    });
  }

  async remove(c: Channel): Promise<void> {
    const ok = await this.confirm.ask({
      title: 'Delete notification channel?',
      message: `You are about to delete the channel "${c.name}".`,
      details: ['Alerts will no longer be sent through this channel.'],
      typeToConfirm: c.name,
      action: 'Delete channel',
    });
    if (ok) this.api.deleteChannel(c.id!).subscribe(() => this.load());
  }

  saveSmtp(then?: () => void): void {
    const body = { ...this.smtp, port: Number(this.smtp.port), password: this.smtpPassword || null };
    delete body.has_password;
    this.api.saveSmtp(body).subscribe({
      next: (s) => {
        this.smtp = s;
        this.smtpPassword = '';
        this.smtpNotice.set('Saved.');
        then?.();
      },
      error: (e) => this.smtpNotice.set(errorText(e)),
    });
  }

  testSmtp(): void {
    this.saveSmtp(() => {
      this.smtpNotice.set('Sending...');
      this.api.testSmtp(this.testTo.trim()).subscribe({
        next: () => this.smtpNotice.set(`Test email sent to ${this.testTo}.`),
        error: (e) => this.smtpNotice.set(errorText(e)),
      });
    });
  }
}
