import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService, errorText } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import { ConfirmService } from '../../core/confirm.service';
import { AdminDefaults, DatabaseInfo, GeneralSettings } from '../../core/models';
import { LIMITS, PrefsService } from '../../core/prefs.service';

// Browsers still use some old zone names; show the current ones
const RENAMED: Record<string, string> = {
  'Asia/Calcutta': 'Asia/Kolkata', 'Asia/Saigon': 'Asia/Ho_Chi_Minh', 'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon', 'Europe/Kiev': 'Europe/Kyiv', 'Atlantic/Faeroe': 'Atlantic/Faroe',
  'America/Godthab': 'America/Nuuk', 'Pacific/Ponape': 'Pacific/Pohnpei', 'Pacific/Truk': 'Pacific/Chuuk',
};
const modernZone = (z: string) => RENAMED[z] ?? z;

@Component({
  selector: 'app-settings-general',
  standalone: true,
  imports: [FormsModule],
  template: `
    <h2 class="s-title">General</h2>
    @if (!canChange()) { <p class="muted">Read only. Only an admin can change these settings.</p> }

    <section class="s-section">
      <h3>Refresh, links and logs</h3>
      @if (auth.onMaster()) {
        <p class="muted">Your auto refresh and the platform logs. App address and time zone are the default for tenants that leave them empty.</p>
      } @else {
        <p class="muted">Auto refresh, app address and how long logs are kept. Applies to everyone.</p>
      }
      <div class="s-fields">
        <label>Refresh every (seconds)
          <input type="number" min="5" max="3600" [(ngModel)]="form.refresh_sec" [disabled]="!canChange()" />
          <small class="muted">5 to 3600. Default 5.</small>
        </label>
        <label>App address
          <input [(ngModel)]="form.app_url" [placeholder]="defaults()?.app_url ? 'Platform default: ' + defaults()!.app_url : 'https://uptime.example.com'" [disabled]="!canChange()" />
          <small class="muted">Used for links and buttons in alerts and password reset emails.
            @if (defaults()?.app_url) { Leave empty to use the platform default. }
            @if (canChange() && form.app_url !== origin) {
              <a href="" (click)="$event.preventDefault(); form.app_url = origin">Use {{ origin }}</a>
            }
          </small>
        </label>
        <label>Time zone for alerts
          <input list="tz-list" [(ngModel)]="form.timezone" [disabled]="!canChange()"
                 [placeholder]="defaults()?.timezone ? 'Platform default: ' + defaults()!.timezone : 'Server default (type to search, e.g. Kolkata)'" />
          <datalist id="tz-list">
            @for (z of zones; track z) { <option [value]="z"></option> }
          </datalist>
          <small class="muted">Times shown in all alerts.
            @if (defaults()?.timezone) { Leave empty to use the platform default. }
            @if (canChange() && form.timezone !== localZone) {
              <a href="" (click)="$event.preventDefault(); form.timezone = localZone">Use {{ localZone }}</a>
            }
          </small>
        </label>
        <label>Keep logs for
          <span class="row nowrap">
            <input type="number" min="1" max="3650" [(ngModel)]="form.retention_value" [disabled]="!canChange()" style="flex: 1" />
            <select [(ngModel)]="form.retention_unit" [disabled]="!canChange()" style="width: auto">
              <option value="days">Days</option>
              <option value="months">Months</option>
              <option value="years">Years</option>
            </select>
          </span>
          <small class="muted">{{ auth.onMaster() ? 'Older sign-in history and alerts are deleted.' : 'Older check results and closed incidents are deleted.' }} Max 10 years. Default 1 year.</small>
        </label>
        <label>Keep audit log for (days)
          <input type="number" min="30" max="3650" [(ngModel)]="form.audit_keep_days" [disabled]="!canChange()" />
          <small class="muted">30 to 3650. Default 365. Kept for audits (e.g. ISO 27001); older entries are deleted.</small>
        </label>
        @if (auth.onMaster()) {
          <label>Email code valid for (minutes)
            <input type="number" min="1" max="10" [(ngModel)]="form.email_code_min" [disabled]="!canChange()" />
            <small class="muted">1 to 10. Default 5. Code that verifies the super admin's email.</small>
          </label>
        }
      </div>
      @if (!auth.onMaster()) {
      <h3>Alerts</h3>
      <div class="s-fields">
        <label>Alert after N failed checks in a row
          <input type="number" min="1" max="20" [(ngModel)]="form.down_after_checks" [disabled]="!canChange()" />
          <small class="muted">1 to 20. Default 3. A monitor can override it.</small>
        </label>
        <label>Warn before SSL / domain expiry (days)
          <input [(ngModel)]="warnDays" placeholder="30, 14, 7" [disabled]="!canChange()" />
          <small class="muted">Comma separated, up to 5 values. One alert per step.</small>
        </label>
        <label class="inline"><input type="checkbox" [(ngModel)]="form.domain_expiry" [disabled]="!canChange()" />
          Check domain expiry (RDAP) for website monitors</label>
      </div>
      }
      @if (canChange()) {
        <div class="row"><button class="btn primary" (click)="save()">Save</button>
          @if (notice()) { <span class="muted">{{ notice() }}</span> }</div>
      }
    </section>

    <section class="s-section">
      <h3>Display limits</h3>
      <p class="muted">How many rows to show in lists. Saved in this browser only.</p>
      <div class="s-fields">
        @for (l of limits(); track l.key) {
          <label>{{ l.label }}
            <input type="number" [min]="l.min" [max]="l.max" [value]="prefs.limits()[l.key]" [disabled]="!canChange()"
                   (change)="prefs.set(l, $any($event.target).value); $any($event.target).value = prefs.limits()[l.key]" />
            <small class="muted">{{ l.hint }} ({{ l.min }}&ndash;{{ l.max }}, default {{ l.def }})</small>
          </label>
        }
      </div>
      @if (canChange()) {
        <div class="row"><button class="btn" (click)="prefs.reset()">Reset to defaults</button></div>
      }
    </section>

    @if (auth.isAdmin() && db(); as d) {
      <section class="s-section">
        <h3>Monitor history</h3>
        <p class="muted">Database size {{ d.size_kb }} KB &middot; {{ d.heartbeats }} check results &middot; {{ d.incidents }} incidents</p>
        <div class="row">
          <button class="btn" (click)="shrink()">Shrink database</button>
          <button class="btn danger" (click)="clearStats()">Clear all statistics</button>
          @if (dbNotice()) { <span class="muted">{{ dbNotice() }}</span> }
        </div>
      </section>
    }
  `,
})
export class GeneralSettingsComponent {
  private api = inject(ApiService);
  auth = inject(AuthService);
  prefs = inject(PrefsService);
  readonly canChange = this.auth.canManage;
  // On master there are no monitors, only the sign-in history
  readonly limits = computed(() => (this.auth.onMaster() ? LIMITS.filter((l) => l.key === 'logins') : LIMITS));
  readonly origin = location.origin;
  readonly localZone = modernZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  zones: string[] = [...new Set(['UTC', this.localZone, ...((Intl as any).supportedValuesOf?.('timeZone') ?? []).map(modernZone)])].sort();
  form: GeneralSettings = {
    app_url: '', timezone: '', refresh_sec: 5, retention_value: 1, retention_unit: 'years',
    down_after_checks: 3, expiry_warn_days: [30, 14, 7], domain_expiry: true, audit_keep_days: 365,
    email_code_min: 5,
  };
  warnDays = '30, 14, 7';
  notice = signal('');
  db = signal<DatabaseInfo | null>(null);
  dbNotice = signal('');
  defaults = signal<AdminDefaults | null>(null);
  private confirm = inject(ConfirmService);

  constructor() {
    this.api.general().subscribe((g) => {
      this.setForm(g);
      if (g.timezone && !this.zones.includes(g.timezone)) this.zones = [g.timezone, ...this.zones];
    });
    if (this.auth.isAdmin()) {
      this.api.database().subscribe((d) => this.db.set(d));
      this.api.adminDefaults().subscribe((d) => this.defaults.set(d));
    }
  }

  private setForm(g: GeneralSettings): void {
    this.form = { ...g };
    this.warnDays = g.expiry_warn_days.join(', ');
  }

  save(): void {
    const days = this.warnDays.split(',').map((d) => Number(d.trim())).filter((d) => d > 0);
    this.api.saveGeneral({
      ...this.form, refresh_sec: Number(this.form.refresh_sec), retention_value: Number(this.form.retention_value),
      down_after_checks: Number(this.form.down_after_checks), expiry_warn_days: days,
      audit_keep_days: Number(this.form.audit_keep_days), email_code_min: Number(this.form.email_code_min),
    }).subscribe({
      next: (g) => {
        this.setForm(g);
        this.notice.set('Saved.');
        this.auth.reload();
      },
      error: (e) => this.notice.set(errorText(e)),
    });
  }

  shrink(): void {
    this.dbNotice.set('Shrinking...');
    this.api.shrinkDatabase().subscribe({
      next: (d) => { this.db.set(d); this.dbNotice.set('Done.'); },
      error: (e) => this.dbNotice.set(errorText(e)),
    });
  }

  async clearStats(): Promise<void> {
    const ok = await this.confirm.ask({
      title: 'Clear all statistics?',
      message: 'All check results and incidents of this tenant are deleted.',
      details: ['Monitors, channels and settings are kept.', 'This cannot be undone.'],
      typeToConfirm: 'clear',
      action: 'Clear statistics',
    });
    if (!ok) return;
    this.api.clearStats().subscribe({
      next: (d) => { this.db.set(d); this.dbNotice.set('Statistics cleared.'); },
      error: (e) => this.dbNotice.set(errorText(e)),
    });
  }
}
