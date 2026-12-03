import { Component, computed, inject, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ApiService, errorText } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import { ConfirmService } from '../../core/confirm.service';
import { ALERT_EMAIL, Project, ROLE_LABEL, User } from '../../core/models';
import { MonitorStore } from '../../core/monitor-store.service';
import { MultiSelectComponent } from '../../shared/multi-select.component';
import { ServiceTreeComponent } from '../../shared/service-tree.component';

@Component({
  selector: 'app-settings-users',
  standalone: true,
  imports: [FormsModule, DatePipe, ServiceTreeComponent, MultiSelectComponent],
  template: `
    <h2 class="s-title">Users</h2>
    <p class="muted">Readers see their projects and single services given to them, and can acknowledge incidents.
      Contributors can also add and change services in their projects. Admins manage everything.
      Share more (maintenance, status pages, automation) in Features.</p>

    <section class="s-section">
      <div class="s-head">
        <h3>All users <span class="count-badge">{{ shown().length }}</span></h3>
        @if (!editing()) { <button class="btn primary sm" (click)="edit(null)">Add user</button> }
      </div>

      @if (editing(); as u) {
        <form class="s-fields s-box" (ngSubmit)="save()">
          @if (u.builtin) { <p class="muted small full">{{ builtinHint() }}</p> }
          <label>User name <input name="un" [ngModel]="u.username" (input)="nameInput(u, $event)" autocomplete="off" autocapitalize="none"
                                  required [disabled]="!!u.builtin" />
            @if (!u.builtin) { <small class="muted">Small letters and digits only. Must be unique in all tenants.</small> }</label>
          <label>Full name <input name="nm" [(ngModel)]="u.name" /></label>
          <label>Email <input name="em" type="email" [(ngModel)]="u.email" placeholder="Needed for alerts and password reset" />
            <small class="muted">Each email can belong to one user only.</small></label>
          <label>Role
            <select name="role" [(ngModel)]="u.role" [disabled]="!!u.builtin">
              <option value="reader">Reader</option>
              <option value="contributor">Contributor</option>
              <option value="admin">Admin</option>
            </select>
          </label>
          <label>{{ u.id ? 'New password (optional)' : 'Password' }}
            <input name="pw" type="password" [(ngModel)]="u.password" autocomplete="new-password" />
            <small class="muted">At least 8 characters. The user must change it at next sign-in.</small>
          </label>
          @if (!u.builtin) { <label class="check"><input type="checkbox" name="act" [(ngModel)]="u.active" /> Active (can sign in)</label> }
          <label>Alerts by
            <app-multi-select [options]="alertOptions()" [picked]="alerts()" (pickedChange)="alerts.set($event)" placeholder="No alerts" />
          </label>
          @if (!isAdminRole(u.role)) {
            <div class="full">
              <span class="field-label">Access and alerts</span>
              <app-service-tree [projects]="projects()" [monitors]="store.monitors()" [whole]="whole()" [picked]="extra()"
                (wholeChange)="whole.set($event)" (pickedChange)="extra.set($event)" />
              <small class="muted">Tick a project for all its services (also ones added later), or open a project and tick single services.
                The user sees them and gets their email alerts when the project has "Email members" on.
                @if (u.role === 'contributor') { A contributor can change services of the ticked projects (not single services). }
                @else { To let a reader change one project only, tick them as contributor in Projects. }</small>
            </div>
          } @else {
            <p class="muted small full">Admins see every project and service.</p>
          }
          @if (error()) { <p class="error full">{{ error() }}</p> }
          <div class="row full">
            <button class="btn primary" [disabled]="!nameOk(u) || (!u.id && (u.password?.length ?? 0) < 8)">Save</button>
            <button type="button" class="btn" (click)="editing.set(null)">Cancel</button>
          </div>
        </form>
      }

      @if (resetting(); as r) {
        <form class="s-fields s-box" (ngSubmit)="resetPassword()">
          <label>New password for <b>{{ r.user.username }}</b>
            <input name="rpw" type="password" [(ngModel)]="r.password" autocomplete="new-password" required />
            <small class="muted">At least 8 characters. The user is signed out and must change it at next sign-in.</small>
          </label>
          @if (error()) { <p class="error full">{{ error() }}</p> }
          <div class="row full">
            <button class="btn primary" [disabled]="r.password.length < 8">Reset password</button>
            <button type="button" class="btn" (click)="resetting.set(null)">Cancel</button>
          </div>
        </form>
      }

      <div class="toolbar">
        <input class="search" [value]="query()" (input)="query.set($any($event.target).value)" placeholder="Search user, name or email..." />
      </div>
      <div class="table-wrap"><table>
        <thead><tr><th>User</th><th>Role</th><th class="hide-sm">Access</th><th class="hide-sm">Email</th><th class="hide-sm">Last sign-in</th><th class="hide-sm">Status</th><th></th></tr></thead>
        <tbody>
          @for (u of shown(); track u.id) {
            <tr [class.muted]="!u.active">
              <td><b>{{ u.username }}</b> @if (u.name) { <div class="muted small">{{ u.name }}</div> }</td>
              <td>{{ roleLabel[u.role] }}</td>
              <td class="hide-sm">{{ access(u) }}</td>
              <td class="hide-sm">{{ u.email || '-' }}</td>
              <td class="hide-sm">{{ u.last_login_at ? (u.last_login_at | date: 'MMM d, y, HH:mm') : 'Never' }}</td>
              <td class="hide-sm">
                {{ !u.active ? 'Disabled' : u.must_change_password ? 'Must change password' : 'Active' }}
                <div class="muted small">since {{ u.created_at | date: 'MMM d, y' }}</div>
              </td>
              <td class="row nowrap">
                <button class="btn sm" (click)="edit(u)">Edit</button>
                <button class="btn sm" (click)="startReset(u)">Reset password</button>
                @if (!u.builtin && !isMe(u)) { <button class="btn sm danger" (click)="remove(u)">Delete</button> }
              </td>
            </tr>
          } @empty {
            <tr><td colspan="7" class="empty">No user matches.</td></tr>
          }
        </tbody>
      </table></div>
    </section>
  `,
})
export class UserSettingsComponent {
  private api = inject(ApiService);
  auth = inject(AuthService);
  private confirm = inject(ConfirmService);
  store = inject(MonitorStore);
  readonly roleLabel = ROLE_LABEL;
  users = signal<User[]>([]);
  projects = signal<Project[]>([]);
  whole = signal<number[]>([]);
  extra = signal(new Set<number>());
  alerts = signal(new Set<number>());
  alertOptions = signal([{ id: ALERT_EMAIL, label: 'Email' }]);
  editing = signal<User | null>(null);
  resetting = signal<{ user: User; password: string } | null>(null);
  error = signal('');
  query = signal('');
  shown = computed(() => {
    const q = this.query().trim().toLowerCase();
    return q ? this.users().filter((u) => [u.username, u.name ?? '', u.email ?? ''].some((s) => s.toLowerCase().includes(q))) : this.users();
  });

  constructor() {
    this.load();
  }

  load(): void {
    this.api.users().subscribe((u) => this.users.set(u));
    this.api.projects().subscribe((p) => this.projects.set(p));
    this.api.channels().subscribe((c) => this.alertOptions.set([{ id: ALERT_EMAIL, label: 'Email' },
      ...c.filter((x) => x.active).sort((a, b) => a.name.localeCompare(b.name)).map((x) => ({ id: x.id!, label: x.name }))]));
  }

  projectName(id: number | null): string {
    return this.projects().find((p) => p.id === id)?.name ?? '-';
  }

  isAdminRole(role: string): boolean {
    return role === 'admin' || role === 'superadmin';
  }

  /** The signed-in account (not a same-id user of a tenant the super admin opened). */
  isMe(u: User): boolean {
    const me = this.auth.user();
    return !!me && me.tenant === me.active_tenant && u.id === me.id;
  }

  builtinHint(): string {
    return this.auth.user()?.active_tenant === 'master'
      ? 'Super admin: user name, role and status cannot change.'
      : 'Built-in sign-in user of this tenant (same name as the tenant ID): user name, role and status cannot change.';
  }

  nameInput(u: User, e: Event): void {
    const el = e.target as HTMLInputElement;
    el.value = u.username = el.value.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 60);
  }

  /** New or changed names: small letters and digits; older names may stay as they are. */
  nameOk(u: User): boolean {
    const old = u.id ? this.users().find((x) => x.id === u.id)?.username : undefined;
    return u.username === old || (/^[a-z0-9]{2,60}$/.test(u.username) && !['admin', 'administrator'].includes(u.username));
  }

  access(u: User): string {
    if (this.isAdminRole(u.role)) return 'Everything';
    const names = (u.project_ids ?? []).map((id) => this.projectName(id));
    const extra = (u.monitor_ids ?? []).length;
    const text = names.join(', ') + (extra ? `${names.length ? ' + ' : ''}${extra} ${extra === 1 ? 'service' : 'services'}` : '');
    return text || 'Nothing yet';
  }

  startReset(u: User): void {
    this.error.set('');
    this.editing.set(null);
    this.resetting.set({ user: u, password: '' });
  }

  resetPassword(): void {
    const { user: u, password } = this.resetting()!;
    const body: User = { username: u.username, name: u.name, email: u.email, role: u.role, active: u.active, password };
    this.api.updateUser(u.id!, body).subscribe({
      next: () => {
        this.resetting.set(null);
        this.load();
      },
      error: (e) => this.error.set(errorText(e)),
    });
  }

  edit(u: User | null): void {
    this.error.set('');
    this.resetting.set(null);
    this.whole.set([...(u?.project_ids ?? [])]);
    this.extra.set(new Set(u?.monitor_ids ?? []));
    this.alerts.set(new Set(u?.alert_channels ?? this.alertOptions().map((o) => o.id)));
    this.editing.set(u
      ? { ...u, password: '' }
      : { username: '', name: '', email: '', role: 'reader', active: true, password: '' });
  }

  save(): void {
    const u = this.editing()!;
    const body: User = {
      username: u.username.trim(), name: u.name, email: u.email?.trim() || null, role: u.role, active: u.active,
      password: u.password || null, project_ids: this.whole(), monitor_ids: [...this.extra()], alert_channels: [...this.alerts()],
    };
    const call = u.id ? this.api.updateUser(u.id, body) : this.api.createUser(body);
    call.subscribe({
      next: () => {
        this.editing.set(null);
        this.load();
        if (u.id === this.auth.user()?.id) this.auth.reload();
      },
      error: (e) => this.error.set(errorText(e)),
    });
  }

  async remove(u: User): Promise<void> {
    const ok = await this.confirm.ask({
      title: 'Delete user?',
      message: `You are about to delete the user "${u.username}".`,
      details: ['They can no longer sign in.', 'They are removed from all projects and stop getting alerts.',
        'History keeps their name, marked as deleted. The user name can be used again for a new user.'],
      typeToConfirm: u.username,
      action: 'Delete user',
    });
    if (!ok) return;
    this.api.deleteUser(u.id!).subscribe({ next: () => this.load(), error: (e) => alert(errorText(e)) });
  }
}
