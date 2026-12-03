import { Component, inject, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ApiService, errorText } from '../../core/api.service';
import { ConfirmService } from '../../core/confirm.service';
import { Notice, NoticeSeverity } from '../../core/models';

type Form = { id?: number; message: string; severity: NoticeSeverity; start: string; end: string; active: boolean };

const SEVERITY: Record<NoticeSeverity, string> = { info: 'Info', warning: 'Warning', critical: 'Critical' };

/** ISO time to the value of a datetime-local input (local time). */
function toInput(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

@Component({
  selector: 'app-settings-notices',
  standalone: true,
  imports: [FormsModule, DatePipe],
  template: `
    <h2 class="s-title">Platform notices</h2>
    <p class="muted">A notice shows in the top bar of every tenant, for example planned downtime.
      Users can hide Info and Warning notices until they sign out; Critical ones always stay.</p>

    <section class="s-section">
      <div class="s-head">
        <h3>All notices <span class="count-badge">{{ notices().length }}</span></h3>
        @if (!form()) { <button class="btn primary sm" (click)="edit(null)">Add notice</button> }
      </div>

      @if (form(); as f) {
        <form class="s-fields s-box" (ngSubmit)="save()">
          <label class="full">Message
            <textarea name="msg" [(ngModel)]="f.message" maxlength="500" rows="2" required
              placeholder="Planned maintenance on Sunday 02:00-04:00 UTC. The app may be unavailable."></textarea>
          </label>
          <label>Type
            <select name="sev" [(ngModel)]="f.severity">
              @for (s of severities; track s) { <option [value]="s">{{ label[s] }}</option> }
            </select>
          </label>
          <label class="check"><input type="checkbox" name="act" [(ngModel)]="f.active" /> On</label>
          <label>Show from <input type="datetime-local" name="st" [(ngModel)]="f.start" />
            <small class="muted">Empty = now.</small></label>
          <label>Show until <input type="datetime-local" name="en" [(ngModel)]="f.end" />
            <small class="muted">Empty = until you switch it off.</small></label>
          @if (error()) { <p class="error full">{{ error() }}</p> }
          <div class="row full">
            <button class="btn primary" [disabled]="!f.message.trim()">{{ f.id ? 'Save' : 'Add notice' }}</button>
            <button type="button" class="btn" (click)="form.set(null)">Cancel</button>
          </div>
        </form>
      }

      <div class="table-wrap"><table>
        <thead><tr><th>Message</th><th>Type</th><th class="hide-sm">When</th><th>Status</th><th></th></tr></thead>
        <tbody>
          @for (n of notices(); track n.id) {
            <tr [class.muted]="!n.active">
              <td>{{ n.message }}<div class="muted small">by {{ n.created_by }} · {{ n.created_at | date: 'MMM d, y, HH:mm' }}</div></td>
              <td>{{ label[n.severity] }}</td>
              <td class="hide-sm small">{{ n.starts_at ? (n.starts_at | date: 'MMM d, HH:mm') : 'Now' }} -
                {{ n.ends_at ? (n.ends_at | date: 'MMM d, HH:mm') : 'until off' }}</td>
              <td><span [class]="n.live ? 'pill up' : 'pill paused'">{{ n.live ? 'Showing' : n.active ? 'Scheduled' : 'Off' }}</span></td>
              <td class="row nowrap">
                <button class="btn sm" (click)="toggle(n)">{{ n.active ? 'Turn off' : 'Turn on' }}</button>
                <button class="btn sm" (click)="edit(n)">Edit</button>
                <button class="btn sm danger" (click)="remove(n)">Delete</button>
              </td>
            </tr>
          } @empty {
            <tr><td colspan="5" class="empty">No notices yet.</td></tr>
          }
        </tbody>
      </table></div>
    </section>
  `,
})
export class NoticeSettingsComponent {
  private api = inject(ApiService);
  private confirm = inject(ConfirmService);
  readonly severities: NoticeSeverity[] = ['info', 'warning', 'critical'];
  readonly label = SEVERITY;
  notices = signal<Notice[]>([]);
  form = signal<Form | null>(null);
  error = signal('');

  constructor() {
    this.load();
  }

  load(): void {
    this.api.notices().subscribe((n) => this.notices.set(n));
  }

  edit(n: Notice | null): void {
    this.error.set('');
    this.form.set(n
      ? { id: n.id, message: n.message, severity: n.severity, start: toInput(n.starts_at), end: toInput(n.ends_at), active: n.active }
      : { message: '', severity: 'info', start: '', end: '', active: true });
  }

  save(): void {
    const f = this.form()!;
    const body: Notice = {
      message: f.message.trim(), severity: f.severity, active: f.active,
      starts_at: f.start ? new Date(f.start).toISOString() : null,
      ends_at: f.end ? new Date(f.end).toISOString() : null,
    };
    const call = f.id ? this.api.updateNotice(f.id, body) : this.api.createNotice(body);
    call.subscribe({
      next: () => { this.form.set(null); this.load(); },
      error: (e) => this.error.set(errorText(e)),
    });
  }

  toggle(n: Notice): void {
    const body: Notice = { message: n.message, severity: n.severity, starts_at: n.starts_at, ends_at: n.ends_at, active: !n.active };
    this.api.updateNotice(n.id!, body).subscribe({ next: () => this.load(), error: (e) => alert(errorText(e)) });
  }

  async remove(n: Notice): Promise<void> {
    const ok = await this.confirm.ask({
      title: 'Delete notice?',
      message: 'The notice disappears from all tenants.',
      details: [n.message],
      action: 'Delete notice',
    });
    if (!ok) return;
    this.api.deleteNotice(n.id!).subscribe({ next: () => this.load(), error: (e) => alert(errorText(e)) });
  }
}
