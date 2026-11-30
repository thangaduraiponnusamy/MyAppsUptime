import { HttpClient } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { Observable, catchError, map, of, tap } from 'rxjs';
import { Me } from './models';

const KEY = 'session';
const TENANT_KEY = 'tenant';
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
  tenant_name?: string;
}

@Injectable({ providedIn: 'root' })
export class AuthService {
  private http = inject(HttpClient);
  readonly user = signal<Me | null>(null);
  readonly isAdmin = computed(() => ['admin', 'superadmin'].includes(this.user()?.role ?? ''));
  readonly isSuper = computed(() => this.user()?.role === 'superadmin' && this.user()?.tenant === 'admin');
  /** True while a super admin works inside another tenant. */
  readonly visiting = computed(() => !!this.user() && this.user()!.active_tenant !== this.user()!.tenant);
  readonly refreshMs = computed(() => Math.max(5, this.user()?.refresh_sec ?? 5) * 1000);
  /** Bumped on each sign-in, so per-session UI state (project filter) starts fresh. */
  readonly signIns = signal(0);

  get token(): string | null {
    return localStorage.getItem(KEY);
  }

  /** Tenant a super admin switched into (sent as X-Tenant). */
  get tenant(): string | null {
    return localStorage.getItem(TENANT_KEY);
  }

  switchTenant(slug: string | null): void {
    if (slug && slug !== this.user()?.tenant) localStorage.setItem(TENANT_KEY, slug);
    else localStorage.removeItem(TENANT_KEY);
    window.location.assign('/');
  }

  login(username: string, password: string): Observable<Me> {
    return this.http.post<Me & { token: string }>('/api/auth/login', { username, password }).pipe(
      tap(({ token, ...me }) => {
        localStorage.setItem(KEY, token);
        localStorage.removeItem(TENANT_KEY);
        this.user.set(me);
        this.signIns.update((n) => n + 1);
      }),
    );
  }

  /** Whether a tenant offers Auth0 sign-in. */
  sso(org: string) {
    return this.http.get<SsoInfo>('/api/auth/sso', { params: { org } });
  }

  /** Session token handed back by the Auth0 sign-in redirect. */
  useSsoToken(token: string): Observable<Me> {
    localStorage.setItem(KEY, token);
    localStorage.removeItem(TENANT_KEY);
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
    if (this.token) this.http.post('/api/auth/logout', {}).subscribe({ error: () => undefined });
    this.clear();
  }

  clear(): void {
    localStorage.removeItem(KEY);
    localStorage.removeItem(TENANT_KEY);
    localStorage.removeItem(MAP_STYLE_KEY);
    this.user.set(null);
  }
}
