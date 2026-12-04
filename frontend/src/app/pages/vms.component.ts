import { DatePipe } from '@angular/common';
import { Component, OnDestroy, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, IsActiveMatchOptions, RouterLink, RouterLinkActive } from '@angular/router';
import { ApiService, errorText } from '../core/api.service';
import { AuthService } from '../core/auth.service';
import { ConfirmService } from '../core/confirm.service';
import { Machine, Monitor, VmJob, VmJobRun } from '../core/models';
import { MonitorStore } from '../core/monitor-store.service';
import { IconComponent } from '../shared/icon.component';
import { MultiSelectComponent } from '../shared/multi-select.component';

const PILL: Record<string, string> = { up: 'up', ok: 'up', down: 'down', failed: 'down', running: 'maintenance' };
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;

function hostError(value: string): string {
  const h = value.trim();
  if (!h) return 'Enter an IP address or DNS name.';
  if (h.includes(':')) {
    try {
      new URL(`http://[${h.replace(/^\[|\]$/g, '')}]`);
      return '';
    } catch {
      return 'Not a valid IPv6 address.';
    }
  }
  if (/^[\d.]+$/.test(h)) return IPV4.test(h) ? '' : 'Not a valid IPv4 address, e.g. 10.0.0.20.';
  const labels = h.split('.');
  if (h.length > 253 || !labels.every((l) => LABEL.test(l)) || /^\d+$/.test(labels[labels.length - 1])) {
    return 'Not a valid DNS name, e.g. vm1.example.com.';
  }
  return '';
}

function whole(v: unknown, low: number, high: number): boolean {
  const n = Number(v);
  return v !== null && v !== '' && Number.isInteger(n) && n >= low && n <= high;
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Plain-English text for a 5-field cron, e.g. "0 1 * * *" -> "Every day at 01:00". '' when not understood. */
export function cronText(expr: string | null | undefined): string {
  const f = (expr ?? '').trim().split(/\s+/);
  if (f.length !== 5) return '';
  const [mi, hr, dom, mon, dow] = f;
  const pad = (n: number) => String(n).padStart(2, '0');
  const n = (s: string, low: number, high: number) => {
    if (!/^\d+$/.test(s) || +s < low || +s > high) throw new Error();
    return +s;
  };
  const every = (s: string) => /^\*\/\d+$/.test(s) ? n(s.slice(2), 1, 59) : 0;
  const list = (s: string, low: number, high: number, name: (v: number) => string) =>
    s.split(',').map((p) => {
      const r = p.split('-');
      if (r.length === 2) return `${name(n(r[0], low, high))} to ${name(n(r[1], low, high))}`;
      return name(n(p, low, high));
    }).join(', ');
  try {
    let time: string;
    if (mi === '*' && hr === '*') time = 'every minute';
    else if (every(mi) && hr === '*') time = `every ${every(mi)} minutes`;
    else if (hr === '*') time = `every hour at minute ${list(mi, 0, 59, String)}`;
    else if (every(hr)) time = `every ${every(hr)} hours at minute ${list(mi, 0, 59, String)}`;
    else if (/^\d+-\d+$/.test(hr)) time = `every hour from ${list(hr, 0, 23, (h) => `${pad(h)}:${pad(n(mi, 0, 59))}`)}`;
    else time = 'at ' + hr.split(',').map((h) => `${pad(n(h, 0, 23))}:${pad(n(mi, 0, 59))}`).join(', ');
    const days: string[] = [];
    if (dom !== '*') days.push(`on day ${list(dom, 1, 31, String)} of the month`);
    if (dow !== '*') days.push(`${dom !== '*' ? 'or ' : ''}on ${list(dow, 0, 7, (d) => DAYS[d])}`);
    if (mon !== '*') days.push(`in ${list(mon, 1, 12, (m) => MONTHS[m - 1])}`);
    const text = days.length ? `${time}, ${days.join(' ')}` : time.startsWith('at ') ? `every day ${time}` : time;
    return text[0].toUpperCase() + text.slice(1);
  } catch {
    return '';
  }
}

function hostOf(mon: Monitor): string {
  const t = (mon.target || '').trim();
  if (!t || mon.type === 'push' || mon.type === 'docker') return '';
  if (t.includes('://')) {
    try {
      return new URL(t).hostname.toLowerCase();
    } catch {
      return '';
    }
  }
  return t.split('/')[0].replace(/:\d+$/, '').toLowerCase();
}

function newMachine(): Machine {
  return { name: '', local: false, host: '', port: 22, username: '', auth: 'password', check_minutes: 5 };
}

function newJob(): VmJob {
  return {
    name: '', kind: 'command', enabled: true, schedule: '', timeout_sec: 600, alert: true, machine_ids: [], steps: [],
    source: 'paths', source_id: null, paths: [], dest_id: null, dest_dir: 'backups', keep: 14, archive: 'tar.gz',
  };
}

const ARCHIVES: { value: VmJob['archive']; label: string; hint: string }[] = [
  { value: 'tar.gz', label: '.tar.gz', hint: 'Compressed tar. Best for Linux.' },
  { value: 'zip', label: '.zip', hint: 'Opens on Windows and Mac without extra tools.' },
  { value: 'tar', label: '.tar', hint: 'Not compressed. Fast for files that are already compressed.' },
  { value: 'folder', label: 'Plain copy', hint: 'Copies the files as they are into a dated folder. No archive.' },
];

@Component({
  selector: 'app-vms',
  standalone: true,
  imports: [DatePipe, FormsModule, RouterLink, RouterLinkActive, IconComponent, MultiSelectComponent],
  styles: [`
    textarea.code { font-family: var(--font-mono); min-height: 110px; }
    pre.out { background: var(--surface-2); border: 1px solid var(--border); border-radius: 10px; padding: 12px;
              max-height: 420px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12.5px; margin: 0; }
    tr.pick { cursor: pointer; }
    tr.sel td { background: var(--surface-2); }
    th.cb, td.cb { width: 28px; padding-right: 0; }
    .jobs-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 10px; }
    .jobs-bar .search { flex: 1 1 220px; max-width: 320px; }
    .jobs-bar .spacer { flex: 1; }
    td .hint { margin-top: 2px; }
    td .hint.mono { overflow-wrap: normal; word-break: normal; }
    form.s-box { max-width: 760px; }
    .sep { border-top: 1px solid var(--border); padding-top: 14px; margin-top: 4px; }
    .sep .field-label { margin: 0; }
    .field-label.plain { text-transform: none; letter-spacing: 0; font-family: inherit; font-size: 13px; }
    .pick-hint { align-self: end; padding-bottom: 11px; }
    .hp { display: grid; grid-template-columns: minmax(0, 1fr) 92px; gap: 10px; }
    @media (max-width: 720px) { .pick-hint { padding-bottom: 0; margin-top: -8px; } }
    .s-fields .bad { border-color: var(--down); }
    .s-fields small.error { display: block; margin-top: 4px; }
    .pw { position: relative; display: block; }
    .pw input { width: 100%; padding-right: 42px; }
    .pw-eye { position: absolute; right: 4px; top: 50%; transform: translateY(-50%); border: 0; background: transparent;
              color: var(--muted); padding: 6px; border-radius: 8px; cursor: pointer; display: grid; place-items: center; }
    .pw-eye:hover, .pw-eye:focus-visible { color: var(--text); background: var(--surface-2); }
  `],
  template: `
    <div class="page-head"><div><h1>Automation</h1></div></div>
    <div class="settings-layout card">
      <nav class="settings-nav">
        @if (isAdmin()) {
          <a routerLink="/automation" routerLinkActive="active" [routerLinkActiveOptions]="exactPath"><app-icon name="server" [size]="16" /> Servers</a>
        }
        <a routerLink="/automation/jobs" routerLinkActive="active"><app-icon name="clock" [size]="16" /> Jobs</a>
      </nav>
      <div class="settings-body">
      @if (tab() === 'machines') {
        <div>
        <h2 class="s-title">Servers</h2>
        <p class="muted">Servers reached over SSH. Jobs run commands or copy backups on them.</p>

        <section class="s-section">
          <div class="s-head">
            <h3>All servers <span class="count-badge">{{ machines().length }}</span></h3>
            @if (!machineForm()) { <button class="btn primary sm" (click)="editMachine(null)">Add server</button> }
          </div>
          @if (notice() && !(machineForm() && failed())) { <p [class.error]="failed()" [class.muted]="!failed()">{{ notice() }}</p> }

        @if (machineForm()) {
        <form class="s-fields s-box" (ngSubmit)="saveMachine()">
          @if (!m.id) {
            <div class="full">
              <span class="field-label">Add</span>
              <div class="segmented">
                <button type="button" class="chip" [class.active]="source === 'new'" (click)="setSource('new')">New server or device</button>
                <button type="button" class="chip" [class.active]="source === 'monitor'" (click)="setSource('monitor')"
                  [disabled]="!monitoredHosts().length" [title]="monitoredHosts().length ? '' : 'No monitored hosts left to add'">From a monitor</button>
                <button type="button" class="chip" [class.active]="source === 'local'" (click)="setSource('local')">This server</button>
              </div>
            </div>
            @if (source === 'monitor') {
              <label>Monitor
                <select name="pickmon" [ngModel]="pickedHost" (ngModelChange)="useHost($event)">
                  <option [ngValue]="null" disabled>Pick a monitor</option>
                  @for (h of monitoredHosts(); track h.host) { <option [ngValue]="h">{{ h.name }} ({{ h.host }})</option> }
                </select>
              </label>
              <small class="muted pick-hint">Name and address are filled in from the monitor.</small>
            }
          }
          @if (source !== 'monitor' || pickedHost || m.id) {
            <div class="sep full"><span class="field-label">Server</span></div>
            <label>Name <input name="name" [(ngModel)]="m.name" maxlength="120" placeholder="web-01" [class.bad]="bad(mErr, 'name')" (blur)="seen.add('name')" />
              @if (bad(mErr, 'name'); as e) { <small class="error">{{ e }}</small> }</label>
            @if (m.local) {
              <small class="muted pick-hint">The server where MyAppsUptime runs. No SSH needed.</small>
            } @else {
              <div class="hp">
                <label>Address <input name="host" [(ngModel)]="m.host" maxlength="253" placeholder="10.0.0.20 or vm1.example.com" autocomplete="off" spellcheck="false"
                    [class.bad]="bad(mErr, 'host')" (blur)="seen.add('host')" />
                  @if (bad(mErr, 'host'); as e) { <small class="error">{{ e }}</small> }</label>
                <label>Port <input name="port" type="number" min="1" max="65535" [(ngModel)]="m.port" [class.bad]="bad(mErr, 'port')" (blur)="seen.add('port')" />
                  @if (bad(mErr, 'port'); as e) { <small class="error">{{ e }}</small> }</label>
              </div>

              <div class="sep full"><span class="field-label">SSH sign-in</span></div>
              <label>User name <input name="user" [(ngModel)]="m.username" maxlength="64" placeholder="ubuntu" autocomplete="off" spellcheck="false"
                  [class.bad]="bad(mErr, 'user')" (blur)="seen.add('user')" />
                @if (bad(mErr, 'user'); as e) { <small class="error">{{ e }}</small> }</label>
              <div>
                <span class="field-label plain">Sign in with</span>
                <div class="segmented">
                  <button type="button" class="chip" [class.active]="m.auth === 'password'" (click)="m.auth = 'password'">Password</button>
                  <button type="button" class="chip" [class.active]="m.auth === 'key'" (click)="m.auth = 'key'">SSH key</button>
                </div>
              </div>
              @if (m.auth === 'password') {
                <label>Password
                  <span class="pw">
                    <input name="pw" [type]="showPw ? 'text' : 'password'" [(ngModel)]="m.password" maxlength="200" autocomplete="new-password" spellcheck="false"
                      [placeholder]="m.password_set ? 'Saved - leave empty to keep' : ''" [class.bad]="bad(mErr, 'pw')" (blur)="seen.add('pw')" />
                    <button type="button" class="pw-eye" (click)="showPw = !showPw" [attr.aria-label]="showPw ? 'Hide password' : 'Show password'"
                      [title]="showPw ? 'Hide password' : 'Show password'"><app-icon [name]="showPw ? 'eye-off' : 'eye'" [size]="17" /></button>
                  </span>
                  @if (bad(mErr, 'pw'); as e) { <small class="error">{{ e }}</small> }
                </label>
              } @else {
                <label class="full">Private key
                  <textarea class="code" name="key" [(ngModel)]="m.private_key" spellcheck="false" autocomplete="off"
                    [placeholder]="m.private_key_set ? 'Saved - leave empty to keep' : '-----BEGIN OPENSSH PRIVATE KEY-----'"
                    [class.bad]="bad(mErr, 'key')" (blur)="seen.add('key')"></textarea>
                  @if (bad(mErr, 'key'); as e) { <small class="error">{{ e }}</small> }
                  @else { <small class="muted">Ed25519, ECDSA or RSA. Put the matching public key in ~/.ssh/authorized_keys of the user.</small> }
                </label>
                <label>Key passphrase (optional)
                  <span class="pw">
                    <input name="pass" [type]="showPw ? 'text' : 'password'" [(ngModel)]="m.key_passphrase" maxlength="200" autocomplete="new-password" spellcheck="false"
                      [placeholder]="m.key_passphrase_set ? 'Saved - leave empty to keep' : ''" />
                    <button type="button" class="pw-eye" (click)="showPw = !showPw" [attr.aria-label]="showPw ? 'Hide passphrase' : 'Show passphrase'"
                      [title]="showPw ? 'Hide passphrase' : 'Show passphrase'"><app-icon [name]="showPw ? 'eye-off' : 'eye'" [size]="17" /></button>
                  </span>
                </label>
              }
            }

            <div class="sep full"><span class="field-label">Health check</span></div>
            <label>Check every (minutes)
              <input name="chk" type="number" min="0" max="1440" [(ngModel)]="m.check_minutes" [class.bad]="bad(mErr, 'chk')" (blur)="seen.add('chk')" />
              @if (bad(mErr, 'chk'); as e) { <small class="error">{{ e }}</small> }
            </label>
            <small class="muted pick-hint">@if (pickedHost) { Off, because the monitor "{{ pickedHost.name }}" already checks it. }
              @else { 0 = off. You get an alert when it goes down or comes back. }</small>

            @if (!onMaster()) {
            <div class="sep full"><span class="field-label">Sharing</span></div>
            <label class="full">Projects that can use this server
              <app-multi-select [options]="projectItems()" [picked]="serverProjects()" (pickedChange)="serverProjects.set($event)"
                placeholder="None (admins only)" empty="No projects yet." />
              <small class="muted">Users with Automation can run jobs on it for these projects. They never see the password or key.</small>
            </label>
            }
          }
          @if (failed() && notice()) { <p class="error full">{{ notice() }}</p> }
          <div class="row full">
            <button class="btn primary" [disabled]="busy()">{{ m.id ? 'Save' : 'Add server' }}</button>
            <button type="button" class="btn" (click)="machineForm.set(false)">Cancel</button>
          </div>
        </form>
        }

          <table>
            <thead><tr><th>Name</th><th>Status</th><th class="hide-sm">Sign-in</th><th class="hide-sm">Server key</th><th class="hide-sm">Last check</th><th></th></tr></thead>
            <tbody>
              @for (x of machines(); track x.id) {
                <tr>
                  <td><b>{{ x.name }}</b>
                    <div class="hint mono">{{ x.local ? 'Local, no SSH' : x.username + '@' + x.host + (x.port !== 22 ? ':' + x.port : '') }}</div></td>
                  <td><span [class]="pill(x.status)">{{ x.status }}</span></td>
                  <td class="hide-sm">{{ x.local ? '-' : (x.auth === 'key' ? 'SSH key' : 'Password') }}</td>
                  <td class="hide-sm small" [class.mono]="x.host_key" [class.muted]="!x.host_key" [title]="x.host_key || ''">{{ x.local ? '-' : (x.host_key ? x.host_key.slice(0, 19) + '...' : 'Not trusted yet') }}</td>
                  <td class="hide-sm muted small">@if (x.last_checked) { {{ x.last_checked | date: 'MMM d, HH:mm' }} - } {{ x.last_message }}</td>
                  <td class="row nowrap">
                    <button class="btn sm" (click)="testMachine(x)" [disabled]="busy()">Test</button>
                    <button class="btn sm" (click)="editMachine(x)">Edit</button>
                    @if (x.host_key) { <button class="btn sm" (click)="forgetKey(x)">Forget key</button> }
                    <button class="btn sm danger" (click)="removeMachine(x)">Delete</button>
                  </td>
                </tr>
              } @empty {
                <tr><td colspan="6" class="empty">No servers yet. Add one, then click Test to trust its server key.</td></tr>
              }
            </tbody>
          </table>
        </section>
        </div>
      } @else {
        <div>
        <h2 class="s-title">Jobs</h2>
        <p class="muted">Run commands or copy backups on your servers, on a schedule or with Run now.
          @if (!isAdmin()) { You see the jobs of your projects. @if (!canAdd()) { You can view them only. } }</p>

        <section class="s-section">
          <div class="s-head">
            <h3>All jobs <span class="count-badge">{{ jobs().length }}</span></h3>
            @if (!jobForm() && canAdd()) { <button class="btn primary sm" (click)="editJob(null)" [disabled]="!machines().length">Add job</button> }
          </div>
          @if (notice() && !(jobForm() && failed())) { <p [class.error]="failed()" [class.muted]="!failed()">{{ notice() }}</p> }

        @if (jobForm()) {
        <form class="s-fields s-box" (ngSubmit)="saveJob()">
          <div class="full">
            <span class="field-label">Type</span>
            <div class="segmented">
              <button type="button" class="chip" [class.active]="j.kind === 'command'" (click)="j.kind = 'command'">Run commands</button>
              <button type="button" class="chip" [class.active]="j.kind === 'backup'" (click)="j.kind = 'backup'">Backup (copy files)</button>
            </div>
          </div>
          <label>Name <input name="name" [(ngModel)]="j.name" maxlength="120" [placeholder]="j.kind === 'command' ? 'Nightly updates' : 'Nightly backup'"
              [class.bad]="bad(jErr, 'name')" (blur)="seen.add('name')" />
            @if (bad(jErr, 'name'); as e) { <small class="error">{{ e }}</small> }</label>
          @if (!onMaster()) {
          <label>Project
            <select name="proj" [ngModel]="jobProject()" (ngModelChange)="jobProject.set($event); seen.add('proj')" [class.bad]="bad(jErr, 'proj')">
              @if (isAdmin()) { <option [ngValue]="null">None (admins only)</option> }
              @else { <option [ngValue]="null" disabled>Pick a project</option> }
              @for (p of jobProjects(); track p.id) { <option [ngValue]="p.id">{{ p.label }}</option> }
            </select>
            @if (bad(jErr, 'proj'); as e) { <small class="error">{{ e }}</small> }
            @else { <small class="muted">Project members with Automation see this job. Contributors can run and change it.</small> }
          </label>
          }
          <div class="sep full"><span class="field-label">{{ j.kind === 'command' ? 'What to run' : 'What to copy' }}</span></div>
          @if (j.kind === 'command') {
            <label>Servers
              <app-multi-select [options]="machineOptions()" [picked]="picked()" (pickedChange)="picked.set($event); seen.add('servers')" placeholder="Pick servers" />
              @if (bad(jErr, 'servers'); as e) { <small class="error">{{ e }}</small> }
            </label>
            <label class="full">Commands (one per line, run in order, stops at the first failure)
              <textarea class="code" name="steps" [(ngModel)]="script" spellcheck="false" placeholder="sudo apt-get update&#10;df -h"
                [class.bad]="bad(jErr, 'steps')" (blur)="seen.add('steps')"></textarea>
              @if (bad(jErr, 'steps'); as e) { <small class="error">{{ e }}</small> }
              @else { <small class="muted">Lines starting with # are skipped. Each line runs as the server's sign-in user.</small> }
            </label>
          } @else {
            @if (isAdmin()) {
            <div class="full">
              <div class="segmented">
                <button type="button" class="chip" [class.active]="j.source === 'paths'" (click)="j.source = 'paths'">Folders from a server</button>
                <button type="button" class="chip" [class.active]="j.source === 'app'" (click)="j.source = 'app'">MyAppsUptime data</button>
              </div>
            </div>
            }
            @if (j.source === 'paths') {
              <label>Copy from
                <select name="src" [(ngModel)]="j.source_id" [class.bad]="bad(jErr, 'src')" (blur)="seen.add('src')">
                  <option [ngValue]="null" disabled>Pick a server</option>
                  @for (x of jobMachines(); track x.id) { <option [ngValue]="x.id">{{ x.name }}</option> }
                </select>
                @if (bad(jErr, 'src'); as e) { <small class="error">{{ e }}</small> }
              </label>
              <label class="full">Folders or files (one per line)
                <textarea class="code" name="paths" [(ngModel)]="pathText" spellcheck="false" placeholder="/etc/nginx&#10;/var/lib/app/data"
                  [class.bad]="bad(jErr, 'paths')" (blur)="seen.add('paths')"></textarea>
                @if (bad(jErr, 'paths'); as e) { <small class="error">{{ e }}</small> }
                @else { <small class="muted">One folder: only what is inside it is copied. More lines: each goes into a folder with its last name (e.g. nginx, data).</small> }
              </label>
            } @else {
              <small class="muted full">Copies the newest daily backup of this app. The file secret.key is never copied.</small>
            }
            <div class="sep full"><span class="field-label">Where to</span></div>
            <label>Copy to
              <select name="dst" [(ngModel)]="j.dest_id" [class.bad]="bad(jErr, 'dst')" (blur)="seen.add('dst')">
                <option [ngValue]="null" disabled>Pick a server</option>
                @for (x of jobMachines(); track x.id) { <option [ngValue]="x.id">{{ x.name }}</option> }
              </select>
              @if (bad(jErr, 'dst'); as e) { <small class="error">{{ e }}</small> }
            </label>
            <label>Folder there <input name="dir" [(ngModel)]="j.dest_dir" maxlength="200" placeholder="backups" spellcheck="false"
                [class.bad]="bad(jErr, 'dir')" (blur)="seen.add('dir')" />
              @if (bad(jErr, 'dir'); as e) { <small class="error">{{ e }}</small> }
              @else { <small class="muted">Relative to the user's home, or a full path. On this server use a full path.</small> }
            </label>
            <div>
              <span class="field-label plain">Save as</span>
              <div class="segmented">
                @for (f of archives; track f.value) {
                  <button type="button" class="chip" [class.active]="j.archive === f.value" (click)="j.archive = f.value" [title]="f.hint">{{ f.label }}</button>
                }
              </div>
              <small class="muted">{{ archiveHint() }}</small>
            </div>
            <label>Keep copies <input name="keep" type="number" min="1" max="365" [(ngModel)]="j.keep" [class.bad]="bad(jErr, 'keep')" (blur)="seen.add('keep')" />
              @if (bad(jErr, 'keep'); as e) { <small class="error">{{ e }}</small> }
              @else { <small class="muted">Older copies in that folder are deleted.</small> }</label>
          }
          <div class="sep full"><span class="field-label">When</span></div>
          <label>Schedule (cron, server time)
            <input name="cron" class="mono" [(ngModel)]="j.schedule" maxlength="100" placeholder="0 3 * * *" spellcheck="false"
              [class.bad]="bad(jErr, 'cron')" (blur)="seen.add('cron')" />
            @if (bad(jErr, 'cron'); as e) { <small class="error">{{ e }}</small> }
            @else {
              @if (cronText(j.schedule); as t) { <small class="muted"><b>{{ t }}</b> (server time).</small> }
              @else { <small class="muted">minute hour day month weekday. Empty = only when you click Run now.</small> }
            }
          </label>
          <label>{{ j.kind === 'command' ? 'Time limit per command (seconds)' : 'Time limit (seconds)' }}
            <input name="timeout" type="number" min="10" max="86400" [(ngModel)]="j.timeout_sec" [class.bad]="bad(jErr, 'timeout')" (blur)="seen.add('timeout')" />
            @if (bad(jErr, 'timeout'); as e) { <small class="error">{{ e }}</small> }</label>
          <label class="check"><input name="enabled" type="checkbox" [(ngModel)]="j.enabled" /> Run on the schedule</label>
          <label class="check"><input name="alert" type="checkbox" [(ngModel)]="j.alert" /> Alert when it fails or recovers</label>
          @if (failed() && notice()) { <p class="error full">{{ notice() }}</p> }
          <div class="row full">
            <button class="btn primary" [disabled]="busy()">{{ j.id ? 'Save' : 'Add job' }}</button>
            <button type="button" class="btn" (click)="jobForm.set(false)">Cancel</button>
          </div>
        </form>
        }

          @if (jobs().length) {
          <div class="jobs-bar">
            <input class="search" placeholder="Search name, server or project..." [value]="jobQuery()" (input)="jobQuery.set($any($event.target).value)" />
            <div class="segmented">
              @for (f of jobFilters; track f.value) {
                <button type="button" class="chip" [class.active]="jobFilter() === f.value" (click)="jobFilter.set(f.value)">{{ f.label }}</button>
              }
            </div>
            <span class="spacer"></span>
            @if (pickedJobs().length) {
              <span class="muted-strong">{{ pickedJobs().length }} selected</span>
              <button class="btn sm primary" (click)="runSelected()" [disabled]="busy()">Run now</button>
              @if (isAdmin()) { <button class="btn sm danger" (click)="deleteSelected()" [disabled]="busy()">Delete</button> }
              <button class="btn sm" (click)="clearPicked()">Clear</button>
            }
          </div>
          }
          <table>
            <thead><tr>
              @if (canAdd()) { <th class="cb"><input type="checkbox" title="Select all shown" [checked]="allJobsPicked()" (change)="pickAllJobs()" [disabled]="!pickableJobs().length" /></th> }
              <th>Name</th><th>Status</th><th class="hide-sm">Schedule</th><th class="hide-sm">Last run</th><th></th></tr></thead>
            <tbody>
              @for (x of shownJobs(); track x.id) {
                <tr [class.sel]="openJob()?.id === x.id || pickedIds().has(x.id!)">
                  @if (canAdd()) { <td class="cb"><input type="checkbox" [checked]="pickedIds().has(x.id!)" (change)="pickJob(x)" [disabled]="!canChange(x)" [title]="canChange(x) ? 'Select' : 'You can only view this job'" /></td> }
                  <td><b>{{ x.name }}</b><div class="hint">{{ describe(x) }}</div></td>
                  <td><span [class]="pill(x.running ? 'running' : x.status)">{{ x.running ? 'running' : x.status }}</span></td>
                  <td class="hide-sm"><span class="mono" [title]="cronText(x.schedule)">{{ x.schedule || 'Manual' }}</span>
                    @if (x.next_run) { <div class="hint">Next {{ x.next_run | date: 'MMM d, HH:mm' }}</div> }
                    @else if (x.schedule && !x.enabled) { <div class="hint">Off</div> }
                  </td>
                  <td class="hide-sm muted small">@if (x.last) { {{ x.last.started_at | date: 'MMM d, HH:mm' }} - {{ x.last.summary || x.last.status }} } @else { Never }</td>
                  <td class="row nowrap">
                    @if (canChange(x)) { <button class="btn sm primary" (click)="runJob(x)" [disabled]="x.running">Run now</button> }
                    <button class="btn sm" (click)="showRuns(x)">History</button>
                    @if (canChange(x)) { <button class="btn sm" (click)="editJob(x)">Edit</button> }
                    @if (isAdmin()) { <button class="btn sm danger" (click)="removeJob(x)" [disabled]="x.running">Delete</button> }
                  </td>
                </tr>
              } @empty {
                @if (jobs().length) { <tr><td [attr.colspan]="canAdd() ? 6 : 5" class="empty">No jobs match your search.</td></tr> }
                @else { <tr><td [attr.colspan]="canAdd() ? 6 : 5" class="empty">No jobs yet.{{ machines().length || !canAdd() ? '' : (isAdmin() ? ' Add a server first.' : ' No server is shared with your projects yet.') }}</td></tr> }
              }
            </tbody>
          </table>
        </section>

        @if (openJob(); as oj) {
          <section class="s-section" id="vm-history">
            <div class="s-head">
              <h3>History: {{ oj.name }} <span class="count-badge">{{ runs().length }}</span></h3>
              <button class="btn sm" (click)="openJob.set(null)">Close</button>
            </div>
            <p class="muted">The last 50 runs. Click a run to see its output.</p>
            <table>
              <thead><tr><th>Started</th><th>Result</th><th class="hide-sm">Started by</th><th class="hide-sm">Took</th><th class="hide-sm">Summary</th></tr></thead>
              <tbody>
                @for (r of runs(); track r.id) {
                  <tr class="pick" [class.sel]="run()?.id === r.id" (click)="run()?.id === r.id ? run.set(null) : showRun(r)">
                    <td class="nowrap">{{ r.started_at | date: 'MMM d, HH:mm:ss' }}</td>
                    <td><span [class]="pill(r.status)">{{ r.status }}</span></td>
                    <td class="hide-sm">{{ r.trigger === 'manual' ? 'Manual' : 'Schedule' }}</td>
                    <td class="hide-sm">{{ took(r) }}</td>
                    <td class="hide-sm muted small">{{ r.summary }}</td>
                  </tr>
                } @empty {
                  <tr><td colspan="5" class="empty">Not run yet.</td></tr>
                }
              </tbody>
            </table>
            @if (run(); as r) { <pre class="out">{{ r.output ?? 'Loading...' }}</pre> }
          </section>
        }
        </div>
      }
      </div>
    </div>
  `,
})
export class VmsComponent implements OnDestroy {
  private api = inject(ApiService);
  private confirm = inject(ConfirmService);
  private store = inject(MonitorStore);
  private auth = inject(AuthService);
  // Tenant admins, and the super admin on master (his own servers and jobs, no projects there)
  isAdmin = this.auth.canManage;
  onMaster = this.auth.onMaster;
  readonly exactPath: IsActiveMatchOptions = { paths: 'exact', queryParams: 'ignored', fragment: 'ignored', matrixParams: 'ignored' };
  tab = signal<'machines' | 'jobs'>('machines');
  machines = signal<Machine[]>([]);
  jobs = signal<VmJob[]>([]);
  readonly jobFilters = [
    { value: 'all', label: 'All' }, { value: 'failed', label: 'Failed' }, { value: 'running', label: 'Running' }, { value: 'ok', label: 'OK' },
  ] as const;
  jobQuery = signal('');
  jobFilter = signal<'all' | 'failed' | 'running' | 'ok'>('all');
  pickedIds = signal(new Set<number>());
  shownJobs = computed(() => {
    const q = this.jobQuery().trim().toLowerCase();
    const f = this.jobFilter();
    return this.jobs().filter((x) => {
      const state = x.running ? 'running' : x.status;
      if (f !== 'all' && state !== f) return false;
      return !q || `${x.name} ${this.describe(x)}`.toLowerCase().includes(q);
    });
  });
  pickableJobs = computed(() => this.shownJobs().filter((x) => this.canChange(x)));
  // Only jobs still shown by the search and filter count as selected
  pickedJobs = computed(() => this.pickableJobs().filter((x) => this.pickedIds().has(x.id!)));
  allJobsPicked = computed(() => this.pickableJobs().length > 0 && this.pickedJobs().length === this.pickableJobs().length);
  jobProject = signal<number | null>(null);
  serverProjects = signal(new Set<number>());
  projectItems = computed(() => this.store.projects().map((p) => ({ id: p.id!, label: p.name })));
  // Projects a job can belong to: all for admins, else the ones the user can change
  jobProjects = computed(() => this.projectItems().filter((p) => this.auth.canEditProject(p.id)));
  canAdd = computed(() => this.isAdmin() || this.jobProjects().length > 0);
  // Others only use servers shared with the job's project
  jobMachines = computed(() => {
    const p = this.jobProject();
    return this.isAdmin() ? this.machines() : this.machines().filter((x) => p != null && (x.project_ids ?? []).includes(p));
  });
  machineOptions = computed(() => this.jobMachines().map((x) => ({ id: x.id!, label: x.name })));
  // Hosts from this tenant's monitors that are not added as servers yet
  monitoredHosts = computed(() => {
    const added = new Set(this.machines().map((x) => x.host.toLowerCase()));
    const seen = new Map<string, { name: string; host: string }>();
    for (const mon of this.store.monitors()) {
      const host = hostOf(mon);
      if (host && !mon.probe_id && !added.has(host) && !seen.has(host)) seen.set(host, { name: mon.name, host });
    }
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
  });
  pickedHost: { name: string; host: string } | null = null;
  source: 'new' | 'monitor' | 'local' = 'new';
  showPw = false;
  readonly archives = ARCHIVES;
  readonly cronText = cronText;
  tried = false;
  seen = new Set<string>();
  picked = signal(new Set<number>());
  m: Machine = newMachine();
  j: VmJob = newJob();
  script = '';
  pathText = '';
  machineForm = signal(false);
  jobForm = signal(false);
  busy = signal(false);
  notice = signal('');
  failed = signal(false);
  openJob = signal<VmJob | null>(null);
  runs = signal<VmJobRun[]>([]);
  run = signal<VmJobRun | null>(null);
  private timer = setInterval(() => this.refresh(), 5000);

  constructor() {
    inject(ActivatedRoute).data.subscribe((d) => {
      this.tab.set(d['tab'] === 'jobs' ? 'jobs' : 'machines');
      this.notice.set('');
      this.machineForm.set(false);
      this.jobForm.set(false);
    });
    this.loadMachines();
    this.loadJobs();
  }

  ngOnDestroy(): void {
    clearInterval(this.timer);
  }

  pill(s?: string): string {
    return 'pill ' + (PILL[s ?? ''] ?? 'paused');
  }

  private say(text: string, failed = false): void {
    this.notice.set(text);
    this.failed.set(failed);
  }

  private oops = (e: Parameters<typeof errorText>[0]) => {
    this.busy.set(false);
    this.say(errorText(e), true);
  };

  private loadMachines(): void {
    (this.isAdmin() ? this.api.machines() : this.api.jobServers()).subscribe((list) => this.machines.set(list));
  }

  private loadJobs(): void {
    this.api.vmJobs().subscribe((list) => this.jobs.set(list));
  }

  private refresh(): void {
    if (this.tab() === 'machines') {
      this.loadMachines();
      return;
    }
    this.loadJobs();
    const oj = this.openJob();
    if (oj && (oj.running || this.runs().some((r) => r.status === 'running') || this.jobs().find((x) => x.id === oj.id)?.running)) {
      this.loadRuns(oj.id!);
    }
  }

  // ---------- machines ----------

  get mErr(): Record<string, string> {
    const m = this.m;
    const e: Record<string, string> = {};
    const name = m.name.trim();
    if (!name) e['name'] = 'Enter a name.';
    else if (this.machines().some((x) => x.id !== m.id && x.name.toLowerCase() === name.toLowerCase())) {
      e['name'] = 'A server with this name already exists.';
    }
    if (!m.local) {
      const h = hostError(m.host);
      if (h) e['host'] = h;
      if (!whole(m.port, 1, 65535)) e['port'] = '1 to 65535.';
      if (!m.username.trim()) e['user'] = 'Enter the user name.';
      else if (!/^[A-Za-z0-9._-]+$/.test(m.username.trim())) e['user'] = 'Letters, numbers, dot, dash and underscore only.';
      if (m.auth === 'password' && !m.password && !m.password_set) e['pw'] = 'Enter the password.';
      if (m.auth === 'key') {
        if (!m.private_key?.trim() && !m.private_key_set) e['key'] = 'Paste the private key.';
        else if (m.private_key?.trim() && !/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+-----END [A-Z ]*PRIVATE KEY-----/.test(m.private_key)) {
          e['key'] = 'Paste the whole key, including the BEGIN and END lines.';
        }
      }
    }
    if (!whole(m.check_minutes, 0, 1440)) e['chk'] = 'Enter 0 to 1440.';
    return e;
  }

  get jErr(): Record<string, string> {
    const j = this.j;
    const e: Record<string, string> = {};
    const lines = (t: string) => t.split('\n').map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));
    if (!j.name.trim()) e['name'] = 'Enter a name.';
    if (!this.isAdmin() && this.jobProject() == null) e['proj'] = 'Pick a project.';
    if (j.kind === 'command') {
      if (!this.picked().size) e['servers'] = 'Pick at least one server.';
      if (!lines(this.script).length) e['steps'] = 'Enter at least one command.';
    } else {
      if (j.source === 'paths') {
        if (j.source_id == null) e['src'] = 'Pick a server.';
        if (!lines(this.pathText).length) e['paths'] = 'Enter at least one folder or file.';
      }
      if (j.dest_id == null) e['dst'] = 'Pick a server.';
      else if (j.source === 'paths' && j.dest_id === j.source_id) e['dst'] = 'Pick a different server than the source.';
      if (!j.dest_dir.trim()) e['dir'] = 'Enter a folder.';
      else if (j.dest_dir.split(/[\\/]/).includes('..')) e['dir'] = 'Do not use .. in the folder.';
      if (!whole(j.keep, 1, 365)) e['keep'] = 'Enter 1 to 365.';
    }
    const cron = j.schedule.trim();
    if (cron && (cron.split(/\s+/).length !== 5 || !/^[\d*,/\-\s]+$/.test(cron))) {
      e['cron'] = 'Use 5 fields: minute hour day month weekday, e.g. 0 3 * * *';
    }
    if (!whole(j.timeout_sec, 10, 86400)) e['timeout'] = 'Enter 10 to 86400.';
    return e;
  }

  /** Show a field error after the field was left once, or after Save was clicked. */
  bad(errs: Record<string, string>, f: string): string {
    return this.tried || this.seen.has(f) ? errs[f] ?? '' : '';
  }

  private invalid(errs: Record<string, string>): boolean {
    this.tried = true;
    if (!Object.keys(errs).length) return false;
    setTimeout(() => (document.querySelector('form .bad') as HTMLElement | null)?.focus());
    return true;
  }

  private resetChecks(): void {
    this.tried = false;
    this.seen = new Set();
    this.showPw = false;
  }

  saveMachine(): void {
    if (this.invalid(this.mErr)) return;
    this.busy.set(true);
    const body = { ...this.m, project_ids: [...this.serverProjects()] };
    const call = body.id ? this.api.updateMachine(body.id, body) : this.api.createMachine(body);
    call.subscribe({
      next: (saved) => {
        this.busy.set(false);
        this.say(saved.local || saved.host_key ? 'Saved.' : 'Saved. Click Test to trust the server key.');
        this.machineForm.set(false);
        this.loadMachines();
      },
      error: this.oops,
    });
  }

  editMachine(x: Machine | null): void {
    this.m = x ? { ...x, password: '', private_key: '', key_passphrase: '' } : newMachine();
    this.serverProjects.set(new Set(x?.project_ids ?? []));
    this.pickedHost = null;
    this.source = 'new';
    this.resetChecks();
    this.notice.set('');
    this.machineForm.set(true);
  }

  setSource(s: 'new' | 'monitor' | 'local'): void {
    this.source = s;
    this.m = { ...newMachine(), name: s === 'local' ? 'This server' : '', local: s === 'local' };
    this.pickedHost = null;
    this.resetChecks();
  }

  useHost(h: { name: string; host: string } | null): void {
    this.pickedHost = h;
    if (!h) return;
    this.m.name = h.name;
    this.m.host = h.host;
    this.m.check_minutes = 0;
  }

  testMachine(x: Machine): void {
    this.busy.set(true);
    this.say(`Connecting to ${x.name}...`);
    this.api.testMachine(x.id!).subscribe({
      next: (r) => {
        this.busy.set(false);
        this.say(`${r.name}: ${r.last_message}${r.host_key ? '. Server key ' + r.host_key : ''}`);
        this.loadMachines();
      },
      error: (e) => {
        this.oops(e);
        this.loadMachines();
      },
    });
  }

  async forgetKey(x: Machine): Promise<void> {
    const ok = await this.confirm.ask({
      title: 'Forget server key?',
      message: `Jobs on ${x.name} stop until you click Test again and trust the new key.`,
      action: 'Forget key',
    });
    if (ok) this.api.forgetMachineKey(x.id!).subscribe({ next: () => this.loadMachines(), error: this.oops });
  }

  async removeMachine(x: Machine): Promise<void> {
    const ok = await this.confirm.ask({
      title: 'Delete server?',
      message: `You are about to delete the server "${x.name}" and its saved password or key.`,
      typeToConfirm: x.name,
      action: 'Delete server',
    });
    if (ok) this.api.deleteMachine(x.id!).subscribe({ next: () => this.loadMachines(), error: this.oops });
  }

  // ---------- jobs ----------

  private name(id: number | null): string {
    return this.machines().find((x) => x.id === id)?.name ?? '?';
  }

  archiveHint(): string {
    return ARCHIVES.find((a) => a.value === this.j.archive)?.hint ?? '';
  }

  canChange(x: VmJob): boolean {
    return this.isAdmin() || (x.project_id != null && this.auth.canEditProject(x.project_id));
  }

  describe(x: VmJob): string {
    const project = x.project_id != null ? this.projectItems().find((p) => p.id === x.project_id)?.label : null;
    return (project ? `${project}: ` : '') + this.what(x);
  }

  private what(x: VmJob): string {
    if (x.kind === 'command') {
      const n = x.steps.length;
      return `${n} command${n === 1 ? '' : 's'} on ${x.machine_ids.map((id) => this.name(id)).join(', ')}`;
    }
    const from = x.source === 'app' ? 'MyAppsUptime data' : `${this.name(x.source_id)} (${x.paths.length} paths)`;
    const as = x.archive === 'folder' ? 'as plain copy' : `as .${x.archive || 'tar.gz'}`;
    return `Backup ${from} to ${this.name(x.dest_id)}:${x.dest_dir} ${as}, keep ${x.keep}`;
  }

  saveJob(): void {
    if (this.invalid(this.jErr)) return;
    this.busy.set(true);
    const lines = (t: string) => t.split('\n').map((s) => s.trim()).filter(Boolean);
    const body: VmJob = {
      ...this.j, steps: lines(this.script), paths: lines(this.pathText), machine_ids: [...this.picked()],
      timeout_sec: Number(this.j.timeout_sec), keep: Number(this.j.keep), project_id: this.jobProject(),
    };
    const call = body.id ? this.api.updateVmJob(body.id, body) : this.api.createVmJob(body);
    call.subscribe({
      next: () => {
        this.busy.set(false);
        this.say('Saved.');
        this.jobForm.set(false);
        this.loadJobs();
      },
      error: this.oops,
    });
  }

  editJob(x: VmJob | null): void {
    this.j = x ? { ...x, archive: x.archive || 'tar.gz' } : newJob();
    this.script = x ? x.steps.join('\n') : '';
    this.pathText = x ? x.paths.join('\n') : '';
    this.picked.set(new Set(x?.machine_ids ?? []));
    this.jobProject.set(x?.project_id ?? (this.isAdmin() ? null : this.jobProjects()[0]?.id ?? null));
    this.resetChecks();
    this.notice.set('');
    this.jobForm.set(true);
  }

  pickJob(x: VmJob): void {
    const next = new Set(this.pickedIds());
    next.has(x.id!) ? next.delete(x.id!) : next.add(x.id!);
    this.pickedIds.set(next);
  }

  clearPicked(): void {
    this.pickedIds.set(new Set());
  }

  pickAllJobs(): void {
    const all = !this.allJobsPicked();
    const next = new Set(this.pickedIds());
    for (const x of this.pickableJobs()) all ? next.add(x.id!) : next.delete(x.id!);
    this.pickedIds.set(next);
  }

  private names(list: VmJob[]): string[] {
    return [...list.slice(0, 8).map((x) => x.name), ...(list.length > 8 ? [`and ${list.length - 8} more`] : [])];
  }

  private bulk(list: VmJob[], action: 'run' | 'delete'): void {
    this.busy.set(true);
    this.api.bulkVmJobs(list.map((x) => x.id!), action).subscribe({
      next: (r) => {
        this.busy.set(false);
        this.pickedIds.set(new Set());
        if (action === 'delete' && list.some((x) => x.id === this.openJob()?.id)) this.openJob.set(null);
        const did = `${r.done} ${r.done === 1 ? 'job' : 'jobs'} ${action === 'run' ? 'started' : 'deleted'}.`;
        this.say(r.skipped.length ? `${did} Skipped: ${r.skipped.join('; ')}` : did, r.skipped.length > 0);
        this.loadJobs();
      },
      error: this.oops,
    });
  }

  async runSelected(): Promise<void> {
    const list = this.pickedJobs();
    const n = list.length;
    const ok = await this.confirm.ask({
      title: `Run ${n} ${n === 1 ? 'job' : 'jobs'} now?`,
      message: 'They start right away, all at the same time. Jobs that are already running are skipped.',
      details: this.names(list),
      action: `Run ${n} now`,
    });
    if (ok) this.bulk(list, 'run');
  }

  async deleteSelected(): Promise<void> {
    const list = this.pickedJobs();
    const n = list.length;
    const ok = await this.confirm.ask({
      title: `Delete ${n} ${n === 1 ? 'job' : 'jobs'}?`,
      message: `You are about to delete ${n === 1 ? `the job "${list[0].name}"` : `${n} jobs`} and their run history.`,
      details: this.names(list),
      typeToConfirm: 'delete',
      action: `Delete ${n}`,
    });
    if (ok) this.bulk(list, 'delete');
  }

  async runJob(x: VmJob): Promise<void> {
    const ok = await this.confirm.ask({
      title: 'Run job now?',
      message: `"${x.name}" starts right away: ${this.what(x)}.`,
      action: 'Run now',
    });
    if (!ok) return;
    this.api.runVmJob(x.id!).subscribe({
      next: (r) => {
        this.say(`${x.name} started.`);
        this.loadJobs();
        this.openJob.set({ ...x, running: true });
        this.loadRuns(x.id!, r.id);
      },
      error: this.oops,
    });
  }

  showRuns(x: VmJob): void {
    this.openJob.set(x);
    this.run.set(null);
    this.loadRuns(x.id!);
  }

  private loadRuns(jobId: number, select?: number): void {
    this.api.vmJobRuns(jobId).subscribe((list) => {
      this.runs.set(list);
      const current = select ?? this.run()?.id;
      const r = list.find((x) => x.id === current);
      if (r) this.showRun(r);
    });
  }

  showRun(r: VmJobRun): void {
    const job = this.openJob();
    if (!job) return;
    if (this.run()?.id !== r.id) this.run.set({ ...r });
    this.api.vmJobRun(job.id!, r.id).subscribe((full) => this.run.set(full));
  }

  took(r: VmJobRun): string {
    if (!r.finished_at) return '-';
    const s = (new Date(r.finished_at).getTime() - new Date(r.started_at).getTime()) / 1000;
    return s < 60 ? `${s.toFixed(1)} s` : `${Math.round(s / 60)} min`;
  }

  async removeJob(x: VmJob): Promise<void> {
    const ok = await this.confirm.ask({
      title: 'Delete job?',
      message: `You are about to delete the job "${x.name}" and its run history.`,
      typeToConfirm: x.name,
      action: 'Delete job',
    });
    if (!ok) return;
    this.api.deleteVmJob(x.id!).subscribe({
      next: () => {
        if (this.openJob()?.id === x.id) this.openJob.set(null);
        this.loadJobs();
      },
      error: this.oops,
    });
  }
}
