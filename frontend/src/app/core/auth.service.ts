import { HttpClient } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { Observable, catchError, map, of, tap } from 'rxjs';
import { FeatureKey, Me } from './models';

const KEY = 'session';
const SSO_KEY = 'ssoSession';
// Tenant the super admin has opened (sent as X-Tenant)
const OPEN_KEY = 'openTenant';
export const HIDDEN_NOTICES_KEY = 'hiddenNotices';
// Status map style; cleared on sign-out so each sign-in starts with the default
export const MAP_STYLE_KEY = 'mapStyle';

export interface AuthOptions {
  version: string;
  email_reset: boolean;
  refresh_sec: number;
}

export interface SsoInfo {
  enabled: boolean;
  label?: string;
}

@Injectable({ providedIn: 'root' })
export class AuthService {
  private http = inject(HttpClient);
  readonly user = signal<Me | null>(null);
  /** The super admin (admin2) manages tenants and platform notices. */
  readonly isSuper = computed(() => this.user()?.role === 'superadmin' && this.user()?.tenant === 'master');
  /** The super admin is working inside a tenant he opened. */
  readonly visiting = computed(() => !!this.user() && this.user()!.active_tenant !== this.user()!.tenant);
  /** Admin of the tenant being worked on (the super admin only while he has a tenant open). */
  readonly isAdmin = computed(() => ['admin', 'superadmin'].includes(this.user()?.role ?? '') && (!this.isSuper() || this.visiting()));
  /** Signed in as the super admin and on the master pages (tenants, notices). */
  readonly onMaster = computed(() => this.isSuper() && !this.visiting());
  /** Tenant admin, or the super admin on master (general, notifications, automation, backup, audit log). */
  readonly canManage = computed(() => this.isAdmin() || this.onMaster());
  /** Projects where the user is project admin (may change members and roles). */
  readonly adminProjects = computed(() => this.user()?.admin_project_ids ?? []);
  /** Projects where the user may add and change services; null = all. */
  readonly editProjects = computed(() => this.user()?.edit_project_ids ?? (this.isAdmin() ? null : []));
  /** Can add services (admin, or contributor in at least one project). */
  readonly canEdit = computed(() => this.editProjects() === null || this.editProjects()!.length > 0);
  readonly refreshMs = computed(() => Math.max(5, this.user()?.refresh_sec ?? 5) * 1000);
  /** Bumped on each sign-in, so per-session UI state (project filter) starts fresh. */
  readonly signIns = signal(0);

  get token(): string | null {
    return localStorage.getItem(KEY);
  }

  /** Tenant the super admin has opened, if any. */
  get openTenant(): string | null {
    return localStorage.getItem(OPEN_KEY);
  }

  /** Super admin: open a tenant (null = back to master). Reloads so every page starts clean. */
  switchTenant(slug: string | null): void {
    if (slug) localStorage.setItem(OPEN_KEY, slug);
    else localStorage.removeItem(OPEN_KEY);
    window.location.assign(slug ? '/' : '/settings/tenants');
  }

  login(username: string, password: string): Observable<Me> {
    return this.http.post<Me & { token: string }>('/api/auth/login', { username, password }).pipe(
      tap(({ token, ...me }) => {
        localStorage.setItem(KEY, token);
        localStorage.removeItem(OPEN_KEY);
        sessionStorage.removeItem(HIDDEN_NOTICES_KEY);
        this.user.set(me);
        this.signIns.update((n) => n + 1);
      }),
    );
  }

  /** Whether Auth0 sign-in is on (one setting for all tenants). */
  sso() {
    return this.http.get<SsoInfo>('/api/auth/sso');
  }

  /** Session token handed back by the Auth0 sign-in redirect. */
  useSsoToken(token: string): Observable<Me> {
    localStorage.setItem(KEY, token);
    localStorage.setItem(SSO_KEY, '1');
    return this.http.get<Me>('/api/auth/me').pipe(
      tap((me) => {
        this.user.set(me);
        this.signIns.update((n) => n + 1);
      }),
      catchError((e) => {
        this.clear();
        throw e;
      }),
    );
  }

  /** Loads the signed-in user once; false when there is no valid session. */
  ensure(): Observable<boolean> {
    if (this.user()) return of(true);
    if (!this.token) return of(false);
    return this.http.get<Me>('/api/auth/me').pipe(
      tap((me) => this.user.set(me)),
      map(() => true),
      catchError(() => of(false)),
    );
  }

  reload(): void {
    this.http.get<Me>('/api/auth/me').subscribe((me) => this.user.set(me));
  }

  has(feature: FeatureKey): boolean {
    return !!this.user()?.features?.includes(feature);
  }

  canEditProject(id: number | null | undefined): boolean {
    const ids = this.editProjects();
    return ids === null || (id != null && ids.includes(id));
  }

  /** Super admin only: the email for security alerts. */
  setEmail(email: string | null): Observable<Me> {
    return this.http.put<Me>('/api/auth/email', { email }).pipe(tap((me) => this.user.set(me)));
  }

  sendEmailCode(): Observable<{ sent_to: string; minutes: number }> {
    return this.http.post<{ sent_to: string; minutes: number }>('/api/auth/email/code', {});
  }

  verifyEmail(code: string): Observable<Me> {
    return this.http.post<Me>('/api/auth/email/verify', { code }).pipe(tap((me) => this.user.set(me)));
  }

  changePassword(current: string, next: string): Observable<Me> {
    return this.http.post<Me>('/api/auth/password', { current, new: next }).pipe(tap((me) => this.user.set(me)));
  }

  setAlerts(channels: number[]): Observable<Me> {
    return this.http.put<Me>('/api/auth/alerts', { alert_channels: channels }).pipe(tap((me) => this.user.set(me)));
  }

  options(): Observable<AuthOptions> {
    return this.http.get<AuthOptions>('/api/auth/options');
  }

  forgot(username: string) {
    return this.http.post('/api/auth/forgot', { username });
  }

  reset(token: string, password: string) {
    return this.http.post('/api/auth/reset', { token, new: password });
  }

  logout(): void {
    const sso = localStorage.getItem(SSO_KEY);
    // Signed in with Auth0: end that session too, Auth0 sends the browser back to /login
    const done = () => { if (sso) window.location.assign('/api/auth/sso/logout'); };
    if (this.token) this.http.post('/api/auth/logout', {}).subscribe({ complete: done, error: done });
    else done();
    this.clear();
  }

  clear(): void {
    localStorage.removeItem(KEY);
    localStorage.removeItem(SSO_KEY);
    localStorage.removeItem(OPEN_KEY);
    localStorage.removeItem('tenant'); // tenant switch of older versions
    localStorage.removeItem(MAP_STYLE_KEY);
    sessionStorage.removeItem(HIDDEN_NOTICES_KEY);
    this.user.set(null);
  }
}
