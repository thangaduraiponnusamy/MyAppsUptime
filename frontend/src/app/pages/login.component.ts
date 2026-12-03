import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { errorText } from '../core/api.service';
import { AuthService, SsoInfo } from '../core/auth.service';
import { ThemeService } from '../core/theme.service';
import { AuthLayoutComponent } from '../shared/auth-layout.component';
import { IconComponent } from '../shared/icon.component';

@Component({
  selector: 'app-login',
  standalone: true,
  imports: [FormsModule, AuthLayoutComponent, IconComponent],
  template: `
    @if (mode() === 'login') {
      <app-auth-layout heading="Sign in" sub="Welcome back.">
        @if (ssoInfo(); as s) {
          <a class="btn block sso" href="/api/auth/sso/login"><app-icon name="shield" [size]="16" /> {{ s.label }}</a>
          <div class="auth-or"><span>or</span></div>
        }
        <form class="auth-form" (ngSubmit)="login(pw)">
          <label>User name <input name="u" [(ngModel)]="username" autocomplete="username" required autofocus /></label>
          <label>
            <span class="label-row">Password <a class="link" (click)="switchMode('forgot')" tabindex="0">Forgot password?</a></span>
            <span class="pw-field">
              <input #pw name="p" [type]="show() ? 'text' : 'password'" [(ngModel)]="password" autocomplete="current-password" required />
              <button type="button" class="pw-toggle" (click)="show.set(!show())">{{ show() ? 'Hide' : 'Show' }}</button>
            </span>
          </label>
          @if (error()) { <p class="auth-error">{{ error() }}</p> }
          <button class="btn primary block" [disabled]="busy()">
            {{ busy() ? 'Signing in...' : 'Sign in' }}
          </button>
        </form>
        <button type="button" class="icon-btn auth-theme" (click)="theme.toggle()" [title]="theme.theme() === 'dark' ? 'Light mode' : 'Dark mode'">
          <app-icon [name]="theme.theme() === 'dark' ? 'sun' : 'moon'" [size]="16" />
        </button>
      </app-auth-layout>
    } @else {
      <app-auth-layout heading="Reset password" sub="Only for the super admin. Other users: ask your admin to set a new password.">
        @if (sent()) {
          <div class="auth-ok">
            @if (emailReset()) {
              If this is the super admin and it has an email address, a reset link is on its way. The link works once and expires in 30 minutes.
            } @else {
              Email is not set up on this server, so a link cannot be sent. Run the reset command on the server.
            }
          </div>
        } @else {
          <form class="auth-form" (ngSubmit)="forgot()">
            <label>Super admin user name or email <input name="f" [(ngModel)]="username" required autofocus /></label>
            @if (!emailReset()) {
              <p class="muted small">Email is not set up on this server. Run the reset command on the server.</p>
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
  theme = inject(ThemeService);
  mode = signal<'login' | 'forgot'>('login');
  username = '';
  password = '';
  ssoInfo = signal<SsoInfo | null>(null);
  show = signal(false);
  busy = signal(false);
  error = signal('');
  sent = signal(false);
  emailReset = signal(false);

  constructor() {
    this.auth.options().subscribe((o) => this.emailReset.set(o.email_reset));
    const params = this.route.snapshot.queryParamMap;
    if (params.get('sso_error')) this.error.set(params.get('sso_error')!);
    localStorage.removeItem('ssoOrg');
    this.auth.sso().subscribe({
      next: (s) => this.ssoInfo.set(s.enabled ? s : null),
      error: () => this.ssoInfo.set(null),
    });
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

  switchMode(mode: 'login' | 'forgot'): void {
    this.mode.set(mode);
    this.error.set('');
    this.sent.set(false);
  }

  login(pw?: HTMLInputElement): void {
    if (!this.username.trim() || !this.password) {
      this.error.set('Enter your user name and password.');
      return;
    }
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
        this.password = '';
        pw?.focus();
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
