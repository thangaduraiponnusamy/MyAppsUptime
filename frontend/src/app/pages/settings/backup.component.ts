import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService, errorText } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import { ExportData, ServerSettings } from '../../core/models';
import { MonitorStore } from '../../core/monitor-store.service';

@Component({
  selector: 'app-settings-backup',
  standalone: true,
  imports: [FormsModule],
  template: `
    <h2 class="s-title">Backup</h2>

    @if (auth.onMaster()) {
      @if (server(); as s) {
      <section class="s-section">
        <h3>Server</h3>
        <p class="muted">Database backup of the whole server (all tenants) and DNS cache.</p>
        <div class="s-fields">
          <label class="check full"><input type="checkbox" [(ngModel)]="s.backup_enabled" [disabled]="fixed('backup_enabled')" />
            Daily database backup @if (fixed('backup_enabled')) { <small class="muted">(set by environment variable)</small> }</label>
          <label>Keep backups (days)
            <input type="number" min="1" max="90" [(ngModel)]="s.backup_keep_days" [disabled]="fixed('backup_keep_days')" />
            <small class="muted">1 to 90. Default 7. @if (fixed('backup_keep_days')) { Set by environment variable. }
              @if (s.backup_dir) { Saved in <span class="mono">{{ s.backup_dir }}</span>. }</small>
          </label>
          <label class="check full"><input type="checkbox" [(ngModel)]="s.dns_cache" [disabled]="fixed('dns_cache')" />
            DNS cache (60 seconds) @if (fixed('dns_cache')) { <small class="muted">(set by environment variable)</small> }</label>
        </div>
        <div class="row">
          <button class="btn primary" (click)="saveServer()">Save</button>
          <button class="btn" (click)="backupNow()">Backup now</button>
          @if (serverNotice()) { <span class="muted">{{ serverNotice() }}</span> }
        </div>
        @if (s.backups?.length) {
          <div class="table-wrap"><table>
            <thead><tr><th>Backup</th><th>Size</th></tr></thead>
            <tbody>
              @for (b of s.backups; track b.name) {
                <tr><td class="mono">{{ b.name }}</td><td>{{ b.size_kb }} KB</td></tr>
              }
            </tbody>
          </table></div>
        } @else {
          <p class="muted">No backups yet.</p>
        }
      </section>
      }
    } @else {
    <section class="s-section">
      <h3>Export and import</h3>
      <p class="muted">Export saves monitors, projects and alert channels to a JSON file.
        Import adds them to this server. Users and passwords are not included.</p>
      <div class="row">
        <button class="btn" (click)="exportConfig()">Export JSON</button>
        <label class="btn" style="flex-direction: row">Import JSON
          <input type="file" accept="application/json" (change)="importConfig($event)" hidden />
        </label>
      </div>
      @if (notice()) { <p class="muted">{{ notice() }}</p> }
    </section>

    <section class="s-section">
      <h3>Prometheus</h3>
      <p class="muted">Scrape endpoint. Send the API token as a bearer token.</p>
      <div class="code-box mono">{{ origin }}/api/metrics</div>
    </section>
    }
  `,
})
export class BackupSettingsComponent {
  private api = inject(ApiService);
  private store = inject(MonitorStore);
  auth = inject(AuthService);
  readonly origin = location.origin;
  notice = signal('');
  server = signal<ServerSettings | null>(null);
  serverNotice = signal('');

  constructor() {
    if (this.auth.onMaster()) this.api.server().subscribe((s) => this.server.set(s));
  }

  fixed(key: string): boolean {
    return !!this.server()?.env_fixed?.includes(key);
  }

  saveServer(): void {
    const s = this.server()!;
    this.api.saveServer({
      backup_enabled: s.backup_enabled, backup_keep_days: Number(s.backup_keep_days), dns_cache: s.dns_cache,
      allow_private_targets: s.allow_private_targets, allowed_cidrs: s.allowed_cidrs,
    }).subscribe({
      next: (r) => { this.server.set(r); this.serverNotice.set('Saved.'); },
      error: (e) => this.serverNotice.set(errorText(e)),
    });
  }

  backupNow(): void {
    this.serverNotice.set('Backing up...');
    this.api.backupNow().subscribe({
      next: (r) => { this.server.set(r); this.serverNotice.set('Backup done.'); },
      error: (e) => this.serverNotice.set(errorText(e)),
    });
  }

  exportConfig(): void {
    this.api.exportConfig().subscribe((data) => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `myappsuptime-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });
  }

  importConfig(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    file.text().then((text) => {
      input.value = '';
      let data: ExportData;
      try {
        data = JSON.parse(text);
      } catch {
        this.notice.set('File is not valid JSON.');
        return;
      }
      this.api.importConfig(data).subscribe({
        next: (r) => {
          this.notice.set(`Imported ${r.monitors} monitors, ${r.projects} projects and ${r.channels} channels.`);
          this.store.refresh();
        },
        error: (e) => this.notice.set(errorText(e)),
      });
    });
  }
}
