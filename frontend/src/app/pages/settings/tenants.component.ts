import { Component, inject, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ApiService, errorText } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import { ConfirmService } from '../../core/confirm.service';
import { Tenant, TenantCreate } from '../../core/models';

// Not allowed as tenant ID (the sign-in user gets the same name)
const RESERVED = ['master', 'admin', 'admin2', 'administrator'];

@Component({
  selector: 'app-settings-tenants',
  standalone: true,
  imports: [FormsModule, DatePipe],
  template: `
    <h2 class="s-title">Tenants</h2>
    <p class="muted">Each tenant has its own database file, projects, services and users.
      Every tenant gets a built-in sign-in user with the same name as the tenant ID. It is an admin, and it can add
      users and make them admins too. Only you (super admin) can add, rename, disable or delete tenants.</p>

    <section class="s-section">
      <div class="s-head">
        <h3>All tenants <span class="count-badge">{{ tenants().length }}</span></h3>
        @if (!creating()) { <button class="btn primary sm" (click)="startCreate()">Add tenant</button> }
      </div>

      @if (creating(); as t) {
        <form class="s-fields s-box" (ngSubmit)="create()">
          <label>Tenant name <input name="nm" [(ngModel)]="t.name" (ngModelChange)="autoSlug($event)" required placeholder="Acme Corp" />
            <small class="muted">Must be unique.</small></label>
          <label>Tenant ID <input name="sl" [ngModel]="t.slug" (input)="slugInput(t, $event)"
                                  required placeholder="acme" autocomplete="off" autocapitalize="none" />
            <small class="muted">Small letters and digits only. Also the sign-in user name. Cannot be changed.</small>
          </label>
          <label>Email <input name="ae" type="email" [(ngModel)]="t.admin_email" placeholder="Optional" />
            <small class="muted">For password reset mails. Must not be used by another user.</small></label>
          <label>Password <input name="ap" type="password" [(ngModel)]="t.admin_password" autocomplete="new-password" />
            <small class="muted">At least 8 characters. Must be changed at first sign-in.</small>
          </label>
          @if (error()) { <p class="error full">{{ error() }}</p> }
          <div class="row full">
            <button class="btn primary" [disabled]="!t.name.trim() || !slugOk(t.slug) || t.admin_password.length < 8">Create tenant</button>
            <button type="button" class="btn" (click)="creating.set(null)">Cancel</button>
          </div>
        </form>
      }

      @if (editing(); as e) {
        <form class="s-fields s-box" (ngSubmit)="saveEdit()">
          <label>Tenant name <input name="en" [(ngModel)]="e.name" required /></label>
          <label class="check"><input type="checkbox" name="ea" [(ngModel)]="e.active" /> Active (users can sign in, checks run)</label>
          @if (error()) { <p class="error full">{{ error() }}</p> }
          <div class="row full">
            <button class="btn primary" [disabled]="!e.name">Save</button>
            <button type="button" class="btn" (click)="editing.set(null)">Cancel</button>
          </div>
        </form>
      }

      @if (pwFor(); as p) {
        <form class="s-fields s-box" (ngSubmit)="savePassword()">
          <p class="full">New password for <b>{{ p.login }}</b> (sign-in user of {{ p.name }}). Its sessions end.</p>
          <label>New password <input name="np" type="password" [(ngModel)]="pw" autocomplete="new-password" />
            <small class="muted">At least 8 characters.</small></label>
          <label class="check"><input type="checkbox" name="mc" [(ngModel)]="mustChange" /> Must change it at next sign-in</label>
          @if (error()) { <p class="error full">{{ error() }}</p> }
          <div class="row full">
            <button class="btn primary" [disabled]="pw.length < 8">Set password</button>
            <button type="button" class="btn" (click)="pwFor.set(null)">Cancel</button>
          </div>
        </form>
      }
      @if (notice()) { <p class="muted small">{{ notice() }}</p> }

      <div class="table-wrap"><table>
        <thead><tr><th>Tenant</th><th>Sign-in user</th><th class="hide-sm">Admins</th><th class="hide-sm">Usage</th><th></th></tr></thead>
        <tbody>
          @for (t of tenants(); track t.slug) {
            <tr [class.muted]="!t.active">
              <td>
                <b>{{ t.name }}</b>
                <div class="muted small">{{ t.slug }} · {{ t.is_default ? 'Super admin only' : t.active ? 'Active' : 'Disabled' }} · since {{ t.created_at | date: 'MMM d, y' }}</div>
                <div class="muted small hide-sm"><code>{{ t.db_file }}</code> · {{ t.db_size_kb }} KB</div>
              </td>
              <td class="mono">{{ t.login || '--' }}</td>
              <td class="hide-sm">{{ t.admins.join(', ') || '--' }}</td>
              <td class="hide-sm">@if (t.is_default) { -- } @else {
                <div class="nowrap">{{ count(t.users, 'user') }}</div><div class="nowrap">{{ count(t.teams, 'project') }}</div>
                <div class="nowrap">{{ count(t.monitors, 'service') }}</div>
                @if (t.down) { <div class="small error">{{ t.down }} down</div> } }
              </td>
              <td class="row wrap-actions">
                @if (!t.is_default) {
                  @if (openTenants() && t.active) { <button class="btn sm primary" (click)="open(t)">Open</button> }
                  <button class="btn sm" (click)="startPassword(t)">Set password</button>
                  <button class="btn sm" (click)="edit(t)">Edit</button>
                  <button class="btn sm danger" (click)="remove(t)">Delete</button>
                }
              </td>
            </tr>
          }
        </tbody>
      </table></div>
    </section>

    <section class="s-section">
      <h3>Super admin access</h3>
      <label class="check"><input type="checkbox" [ngModel]="openTenants()" (ngModelChange)="saveOpen($event)" />
        Super admin can open tenants (work inside a tenant with admin rights)</label>
      <p class="muted small">Turn off to keep the super admin out of tenants. Setting a sign-in password still works.</p>
    </section>
  `,
  styles: [`.wrap-actions { flex-wrap: wrap; gap: 6px; min-width: 150px; }`],
})
export class TenantSettingsComponent {
  private api = inject(ApiService);
  private confirm = inject(ConfirmService);
  private auth = inject(AuthService);
  tenants = signal<Tenant[]>([]);
  creating = signal<TenantCreate | null>(null);
  editing = signal<Tenant | null>(null);
  pwFor = signal<Tenant | null>(null);
  pw = '';
  mustChange = true;
  openTenants = signal(false);
  notice = signal('');
  error = signal('');
  slugTouched = false;

  count(n: number, word: string): string {
    return `${n} ${word}${n === 1 ? '' : 's'}`;
  }

  constructor() {
    this.load();
    this.api.tenantSettings().subscribe((s) => this.openTenants.set(s.open_tenants));
  }

  load(): void {
    this.api.tenants().subscribe((t) => this.tenants.set(t));
  }

  private closeForms(): void {
    this.error.set('');
    this.notice.set('');
    this.creating.set(null);
    this.editing.set(null);
    this.pwFor.set(null);
  }

  startCreate(): void {
    this.closeForms();
    this.slugTouched = false;
    this.creating.set({ slug: '', name: '', admin_email: '', admin_password: '' });
  }

  clean(v: string): string {
    return (v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 30);
  }

  slugInput(t: TenantCreate, e: Event): void {
    const el = e.target as HTMLInputElement;
    el.value = t.slug = this.clean(el.value);
    this.slugTouched = true;
  }

  slugOk(v: string): boolean {
    return /^[a-z0-9]{2,30}$/.test(v) && !RESERVED.includes(v);
  }

  autoSlug(name: string): void {
    const t = this.creating();
    if (!t || this.slugTouched) return;
    t.slug = this.clean(name);
  }

  create(): void {
    const t = this.creating()!;
    this.slugTouched = true;
    const body = { ...t, name: t.name.trim(), slug: t.slug.trim(), admin_email: t.admin_email?.trim() || null };
    this.api.createTenant(body).subscribe({
      next: (made) => {
        this.creating.set(null);
        this.notice.set(`Tenant created. Sign in with user name "${made.login}" and the password you set.`);
        this.load();
      },
      error: (e) => this.error.set(errorText(e)),
    });
  }

  edit(t: Tenant): void {
    this.closeForms();
    this.editing.set({ ...t });
  }

  startPassword(t: Tenant): void {
    this.closeForms();
    this.pw = '';
    this.mustChange = true;
    this.pwFor.set({ ...t, login: t.login || t.slug });
  }

  savePassword(): void {
    const t = this.pwFor()!;
    this.api.setTenantPassword(t.slug, this.pw, this.mustChange).subscribe({
      next: () => {
        this.pwFor.set(null);
        this.pw = '';
        this.notice.set(`Password set for "${t.login}".`);
        this.load();
      },
      error: (e) => this.error.set(errorText(e)),
    });
  }

  open(t: Tenant): void {
    this.auth.switchTenant(t.slug);
  }

  saveOpen(on: boolean): void {
    this.openTenants.set(on);
    this.api.saveTenantSettings({ open_tenants: on }).subscribe({
      next: (s) => this.openTenants.set(s.open_tenants),
      error: (e) => { this.openTenants.set(!on); alert(errorText(e)); },
    });
  }

  saveEdit(): void {
    const e = this.editing()!;
    this.api.updateTenant(e.slug, { name: e.name.trim(), active: e.active }).subscribe({
      next: () => {
        this.editing.set(null);
        this.load();
      },
      error: (err) => this.error.set(errorText(err)),
    });
  }

  async remove(t: Tenant): Promise<void> {
    const ok = await this.confirm.ask({
      title: 'Delete tenant?',
      message: `You are about to delete the tenant "${t.name}".`,
      details: [
        `${this.count(t.users, 'user')}, ${this.count(t.teams, 'project')} and ${this.count(t.monitors, 'service')} stop working.`,
        'Nobody in this tenant can sign in any more.',
        `The database file ${t.db_file} is moved to tenants/deleted as a backup.`,
      ],
      typeToConfirm: t.slug,
      action: 'Delete tenant',
    });
    if (!ok) return;
    this.api.deleteTenant(t.slug).subscribe({
      next: () => this.load(),
      error: (e) => alert(errorText(e)),
    });
  }
}
