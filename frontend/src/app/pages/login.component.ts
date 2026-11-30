import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { errorText } from '../core/api.service';
import { AuthService, SsoInfo } from '../core/auth.service';
import { AuthLayoutComponent } from '../shared/auth-layout.component';

// Last organization used for single sign-on, so its button shows next time
const ORG_KEY = 'ssoOrg';

@Component({
  selector: 'app-login',
  standalone: true,
  imports: [FormsModule, AuthLayoutComponent],
  template: `
    @if (mode() === 'login') {
      <app-auth-layout heading="Sign in" sub="Welcome back. Sign in to your account.">
        <form class="auth-form" (ngSubmit)="login()">
          <label>User name <input name="u" [(ngModel)]="username" autocomplete="username" required autofocus /></label>
          <label>
            <span class="label-row">Password <a class="link" (click)="switchMode('forgot')" tabindex="0">Forgot password?</a></span>
            <span class="pw-field">
              <input name="p" [type]="show() ? 'text' : 'password'" [(ngModel)]="password" autocomplete="current-password" required />
              <button type="button" class="pw-toggle" (click)="show.set(!show())">{{ show() ? 'Hide' : 'Show' }}</button>
            </span>
          </label>
          @if (error()) { <p class="auth-error">{{ error() }}</p> }
          <button class="btn primary block" [disabled]="busy() || !username || !password">
            {{ busy() ? 'Signing in...' : 'Sign in' }}
          </button>
        </form>
        @if (ssoInfo(); as s) {
          <div class="auth-or"><span>or</span></div>
          <a class="btn block" [href]="ssoHref(org)">{{ s.label }}</a>
          <p class="auth-foot muted">{{ s.tenant_name }} &middot; <a class="link" (click)="switchMode('sso')" tabindex="0">Other organization</a></p>
        } @else {
          <p class="auth-foot"><a class="link" (click)="switchMode('sso')" tabindex="0">Sign in with single sign-on</a></p>
        }
      </app-auth-layout>
    } @else if (mode() === 'sso') {
      <app-auth-layout heading="Single sign-on" sub="Enter the organization ID from your admin.">
        <form class="auth-form" (ngSubmit)="startSso()">
          <label>Organization ID <input name="o" [(ngModel)]="org" autocomplete="organization" required autofocus /></label>
          @if (error()) { <p class="auth-error">{{ error() }}</p> }
          <button class="btn primary block" [disabled]="busy() || !org.trim()">Continue</button>
        </form>
        <p class="auth-foot"><a class="link" (click)="switchMode('login')" tabindex="0">Back to sign in</a></p>
      </app-auth-layout>
    } @else {
      <app-auth-layout heading="Reset password" sub="Enter your user name or email address.">
        @if (sent()) {
          <div class="auth-ok">
            @if (emailReset()) {
              If the account exists and has an email address, a reset link is on its way. The link works once and expires in 30 minutes.
            } @else {
              Email is not set up on this server, so a link cannot be sent. Ask an administrator to set a new password for you.
            }
          </div>
        } @else {
          <form class="auth-form" (ngSubmit)="forgot()">
            <label>User name or email <input name="f" [(ngModel)]="username" required autofocus /></label>
            @if (!emailReset()) {
              <p class="muted small">Email is not set up on this server. An administrator can reset your password in Settings &gt; Users.</p>
            }
            @if (error()) { <p class="auth-error">{{ error() }}</p> }
            <button class="btn primary block" [disabled]="busy() || !username">Send reset link</button>
          </form>
        }
        <p class="auth-foot"><a class="link" (click)="switchMode('login')" tabindex="0">Back to sign in</a></p>
      </app-auth-layout>
    }
  `,
})
export class LoginComponent {
  private auth = inject(AuthService);
  private router = inject(Router);
  private route = inject(ActivatedRoute);
  mode = signal<'login' | 'forgot' | 'sso'>('login');
  username = '';
  password = '';
  org = '';
  ssoInfo = signal<SsoInfo | null>(null);
  show = signal(false);
  busy = signal(false);
  error = signal('');
  sent = signal(false);
  emailReset = signal(false);

  constructor() {
    this.auth.options().subscribe((o) => this.emailReset.set(o.email_reset));
    const params = this.route.snapshot.queryParamMap;
    this.org = (params.get('org') ?? localStorage.getItem(ORG_KEY) ?? '').trim().toLowerCase();
    if (params.get('sso_error')) this.error.set(params.get('sso_error')!);
    if (this.org) this.loadSso(this.org);
    const token = new URLSearchParams(window.location.hash.slice(1)).get('sso');
    if (token) {
      // Remove the token from the address bar and history right away
      history.replaceState(null, '', '/login');
      this.busy.set(true);
      this.auth.useSsoToken(token).subscribe({
        next: (me) => this.router.navigateByUrl(me.must_change_password ? '/change-password' : '/'),
        error: (e) => {
          this.busy.set(false);
          this.error.set(errorText(e));
        },
      });
    }
  }

  ssoHref(org: string): string {
    return '/api/auth/sso/login?' + new URLSearchParams({ org });
  }

  private loadSso(org: string): void {
    this.auth.sso(org).subscribe({
      next: (s) => {
        this.ssoInfo.set(s.enabled ? s : null);
        if (s.enabled) localStorage.setItem(ORG_KEY, org);
      },
      error: () => this.ssoInfo.set(null),
    });
  }

  startSso(): void {
    const org = this.org.trim().toLowerCase();
    this.busy.set(true);
    this.error.set('');
    this.auth.sso(org).subscribe({
      next: (s) => {
        if (!s.enabled) {
          this.busy.set(false);
          this.error.set('Single sign-on is not set up for this organization.');
          return;
        }
        localStorage.setItem(ORG_KEY, org);
        window.location.assign(this.ssoHref(org));
      },
      error: (e) => {
        this.busy.set(false);
        this.error.set(errorText(e));
      },
    });
  }

  switchMode(mode: 'login' | 'forgot' | 'sso'): void {
    this.mode.set(mode);
    this.error.set('');
    this.sent.set(false);
  }

  login(): void {
    this.busy.set(true);
    this.error.set('');
    this.auth.login(this.username.trim(), this.password).subscribe({
      next: (me) => {
        const next = this.route.snapshot.queryParamMap.get('next');
        // Only follow in-app paths after sign-in
        const target = next && next.startsWith('/') && !next.startsWith('//') ? next : '/';
        this.router.navigateByUrl(me.must_change_password ? '/change-password' : target);
      },
      error: (e) => {
        this.busy.set(false);
        const msg = errorText(e);
        this.error.set(e.status === 401 ? `${msg}. After 3 wrong passwords the account is locked for 15 minutes.`
          : e.status === 429 ? `${msg} Wait a minute before trying again.` : msg);
      },
    });
  }

  forgot(): void {
    this.busy.set(true);
    this.auth.forgot(this.username.trim()).subscribe({
      next: () => {
        this.busy.set(false);
        this.sent.set(true);
      },
      error: (e) => {
        this.busy.set(false);
        this.error.set(errorText(e));
      },
    });
  }
}
