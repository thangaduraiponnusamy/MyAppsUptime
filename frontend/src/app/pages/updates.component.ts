import { DatePipe } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Observable } from 'rxjs';
import { ApiService, errorText } from '../core/api.service';
import { AuthService } from '../core/auth.service';
import { Monitor, WATCH_TYPES } from '../core/models';
import { MonitorStore } from '../core/monitor-store.service';
import { ProjectPickComponent } from '../shared/project-pick.component';

type State = 'new' | 'behind' | 'ok' | 'failed' | 'waiting' | 'paused';
const LABEL: Record<State, string> = {
  new: 'Changed', behind: 'Update available', ok: 'Up to date', failed: 'Check failed', waiting: 'Not checked yet', paused: 'Paused',
};
const PILL: Record<State, string> = {
  new: 'pill degraded', behind: 'pill degraded', ok: 'pill up', failed: 'pill down', waiting: 'pill paused', paused: 'pill paused',
};

@Component({
  selector: 'app-updates',
  standalone: true,
  imports: [DatePipe, RouterLink, ProjectPickComponent],
  template: `
    <div class="page-head">
      <div>
        <h1>Updates</h1>
        <div class="sub">New versions of container images and changed files on your servers.</div>
      </div>
      <span class="spacer"></span>
      <app-project-pick [picked]="store.projectIds()" (pick)="store.setProjects($event)" />
      @if (auth.canEdit()) {
        <a class="btn" [routerLink]="['/monitors/new']" [queryParams]="{ type: 'image' }">Watch an image</a>
        <a class="btn" [routerLink]="['/monitors/new']" [queryParams]="{ type: 'file' }">Watch a file</a>
      }
    </div>

    <section class="card panel">
      <div class="toolbar">
        <h2>Watchers <span class="count-badge">{{ shown().length }}</span></h2>
        <input class="search" placeholder="Search name, image or path..." [value]="query()" (input)="query.set($any($event.target).value)" />
        <span class="spacer"></span>
        <div class="segmented">
          @for (f of filters; track f.value) {
            <button class="chip" [class.active]="filter() === f.value" (click)="filter.set(f.value)">{{ f.label }}</button>
          }
        </div>
      </div>
      @if (error()) { <p class="error">{{ error() }}</p> }
      <table>
        <thead><tr><th>Name</th><th>Watching</th><th>Seen</th><th>Now</th><th class="hide-sm">Changed</th><th>State</th><th></th></tr></thead>
        <tbody>
          @for (w of shown(); track w.m.id) {
            <tr>
              <td><a [routerLink]="['/monitors', w.m.id]"><b>{{ w.m.name }}</b></a>
                <div class="hint">{{ w.m.type === 'image' ? 'Image' : 'File' }}{{ w.m.notify_changes ? '' : ' - no alerts' }}</div></td>
              <td class="mono small">{{ w.m.target }}</td>
              <td class="mono small">{{ short(w.m.watch_seen) }}</td>
              <td class="mono small" [title]="w.m.watch_value ?? ''"><b>{{ short(w.m.watch_value) }}</b></td>
              <td class="hide-sm muted small">{{ w.m.watch_changed_at ? (w.m.watch_changed_at | date: 'MMM d, HH:mm') : '-' }}</td>
              <td><span [class]="pill[w.state]" [title]="w.m.last_message ?? ''">{{ label[w.state] }}</span>
                @if (w.state === 'failed') { <div class="hint">{{ w.m.last_message }}</div> }</td>
              <td class="row nowrap">
                @if (w.state === 'new' && auth.canEditProject(w.m.project_id)) {
                  <button class="btn sm primary" (click)="seen(w.m)" [disabled]="busy()">Mark as seen</button>
                }
                <button class="btn sm" (click)="check(w.m)" [disabled]="busy() || !w.m.active">Check now</button>
              </td>
            </tr>
          } @empty {
            <tr><td colspan="7" class="empty">{{ watchers().length ? 'Nothing matches your search.' : 'No watchers yet. Add one with the buttons above.' }}</td></tr>
          }
        </tbody>
      </table>
    </section>
  `,
})
export class UpdatesComponent {
  private api = inject(ApiService);
  auth = inject(AuthService);
  store = inject(MonitorStore);

  readonly label = LABEL;
  readonly pill = PILL;
  readonly filters: { value: 'all' | 'new' | 'failed'; label: string }[] = [
    { value: 'all', label: 'All' }, { value: 'new', label: 'Needs a look' }, { value: 'failed', label: 'Failed' },
  ];
  filter = signal<'all' | 'new' | 'failed'>('all');
  query = signal('');
  busy = signal(false);
  error = signal('');

  watchers = computed(() => this.store.monitors()
    .filter((m) => WATCH_TYPES.includes(m.type) && this.store.inScope(m.project_id))
    .map((m) => ({ m, state: this.state(m) })));

  shown = computed(() => {
    const q = this.query().trim().toLowerCase();
    const f = this.filter();
    const order: State[] = ['new', 'behind', 'failed', 'waiting', 'ok', 'paused'];
    return this.watchers()
      .filter((w) => f === 'all' || (f === 'failed' ? w.state === 'failed' : w.state === 'new' || w.state === 'behind'))
      .filter((w) => !q || `${w.m.name} ${w.m.target}`.toLowerCase().includes(q))
      .sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state) || a.m.name.localeCompare(b.m.name));
  });

  private state(m: Monitor): State {
    if (!m.active) return 'paused';
    if (m.status === 'down') return 'failed';
    if (!m.watch_value) return 'waiting';
    if (m.watch_value !== m.watch_seen) return 'new';
    return m.watch_behind ? 'behind' : 'ok';
  }

  /** Digests are long; show the start like docker does */
  short(v: string | null | undefined): string {
    if (!v) return '-';
    return v.startsWith('sha256:') ? v.slice(0, 19) : v;
  }

  seen(m: Monitor): void {
    this.run(this.api.markSeen(m.id));
  }

  check(m: Monitor): void {
    this.run(this.api.checkNow(m.id));
  }

  private run(req: Observable<unknown>): void {
    this.busy.set(true);
    this.error.set('');
    req.subscribe({
      next: () => {
        this.busy.set(false);
        this.store.refresh();
      },
      error: (e) => {
        this.busy.set(false);
        this.error.set(errorText(e));
      },
    });
  }
}
