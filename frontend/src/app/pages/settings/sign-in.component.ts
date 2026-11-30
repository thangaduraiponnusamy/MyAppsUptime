import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService, errorText } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import { Auth0Settings } from '../../core/models';

@Component({
  selector: 'app-settings-sign-in',
  standalone: true,
  imports: [FormsModule],
  styles: ['.code-box.wrap { overflow-wrap: anywhere; color: var(--text); }'],
  template: `
    <h2 class="s-title">Sign-in (Auth0)</h2>
    <p class="muted">Let users of <b>{{ auth.user()?.active_tenant_name }}</b> sign in with Auth0. Applies to this tenant only.
      A user signs in when their verified Auth0 email matches the email of an active user here. User name and password
      sign-in keeps working.</p>

    @if (form(); as f) {
      <section class="s-section">
        <h3>1. Auth0 application</h3>
        <p class="muted">In Auth0, create a <b>Regular Web Application</b> and add these URLs to it.</p>
        <div class="s-fields">
          <label class="full">Allowed Callback URL
            <span class="code-box mono wrap">{{ f.callback_url }}</span>
          </label>
          <label class="full">Sign-in link for your users
            <span class="code-box mono wrap">{{ f.login_url }}</span>
            <small class="muted">Share it, or users type the organization ID <b class="mono">{{ auth.user()?.active_tenant }}</b> on the sign-in page.</small>
          </label>
        </div>
      </section>

      <section class="s-section">
        <h3>2. Connection</h3>
        <form class="s-fields" (ngSubmit)="save(f)">
          <label>Domain
            <input name="domain" [(ngModel)]="f.domain" placeholder="my-team.eu.auth0.com" autocomplete="off" />
          </label>
          <label>Client ID
            <input name="cid" [(ngModel)]="f.client_id" autocomplete="off" />
          </label>
          <label>Client secret
            <input name="secret" type="password" [(ngModel)]="secret" autocomplete="new-password"
                   [placeholder]="f.has_secret ? 'Saved - leave empty to keep' : ''" />
          </label>
          <label>Connection (optional)
            <input name="conn" [(ngModel)]="f.connection" placeholder="e.g. google-oauth2" autocomplete="off" />
            <small class="muted">Skip the Auth0 chooser and go straight to one login method.</small>
          </label>
          <label>Button text
            <input name="label" [(ngModel)]="f.label" placeholder="Sign in with Auth0" maxlength="60" />
          </label>
          <label class="inline full"><input name="on" type="checkbox" [(ngModel)]="f.enabled" /> Turn on sign-in with Auth0</label>
          <div class="row full">
            <button class="btn primary" [disabled]="busy()">Save</button>
            @if (f.enabled && f.login_url) { <a class="btn" [href]="f.login_url" target="_blank" rel="noopener">Open sign-in page</a> }
          </div>
          @if (notice()) { <p class="full" [class.error]="failed()" [class.muted]="!failed()">{{ notice() }}</p> }
        </form>
      </section>
    } @else if (notice()) {
      <p class="error">{{ notice() }}</p>
    }
  `,
})
export class SignInSettingsComponent {
  private api = inject(ApiService);
  auth = inject(AuthService);
  form = signal<Auth0Settings | null>(null);
  secret = '';
  busy = signal(false);
  notice = signal('');
  failed = signal(false);

  constructor() {
    this.api.auth0().subscribe({
      next: (s) => this.form.set(s),
      error: (e) => this.notice.set(errorText(e)),
    });
  }

  save(f: Auth0Settings): void {
    this.busy.set(true);
    this.notice.set('');
    const body: Auth0Settings = {
      enabled: f.enabled, domain: f.domain.trim(), client_id: f.client_id.trim(), client_secret: this.secret || null,
      connection: f.connection.trim(), label: f.label.trim(),
    };
    this.api.saveAuth0(body).subscribe({
      next: (s) => {
        this.form.set(s);
        this.secret = '';
        this.busy.set(false);
        this.failed.set(false);
        this.notice.set(s.enabled ? 'Saved. Auth0 sign-in is on.' : 'Saved. Auth0 sign-in is off.');
      },
      error: (e) => {
        this.busy.set(false);
        this.failed.set(true);
        this.notice.set(errorText(e));
      },
    });
  }
}
