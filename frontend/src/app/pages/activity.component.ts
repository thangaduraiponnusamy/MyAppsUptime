import { DatePipe } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { EMPTY, catchError, combineLatest, switchMap, timer } from 'rxjs';
import { ApiService } from '../core/api.service';
import { AuthService } from '../core/auth.service';
import { AlertEvent } from '../core/models';
import { PrefsService } from '../core/prefs.service';
import { short } from '../shared/time';
import { IconComponent } from '../shared/icon.component';
import { ProjectPickComponent, parseProject } from '../shared/project-pick.component';
import { DAY, DayRange, RANGES, RangePickerComponent, rangeLabel, rangeQuery } from '../shared/range-picker.component';
import { MonitorStore } from '../core/monitor-store.service';

interface Row {
  key: number;
  monitorId: number | null;
  name: string;
  kind: string;
  at: string;
  detail: string;
  message: string;
  sentTo: string;
  errors: string;
  who: { label: string; list: { to: string; error: string }[] }[];
}

const CHANNELS: Record<string, string> = {
  email: 'Email', teams: 'Teams', slack: 'Slack', telegram: 'Telegram', discord: 'Discord',
  googlechat: 'Google Chat', ntfy: 'ntfy', webhook: 'Webhook', push: 'Push',
};

function groupWho(list: AlertEvent['recipients']): Row['who'] {
  const groups = new Map<string, { to: string; error: string }[]>();
  for (const r of list ?? []) {
    const label = CHANNELS[r.channel] ?? r.channel;
    groups.set(label, [...(groups.get(label) ?? []), { to: r.to, error: r.error }]);
  }
  return [...groups].map(([label, l]) => ({ label, list: l }));
}

const ICONS: Record<string, string> = { up: 'trend-up', down: 'trend-down', degraded: 'activity', warning: 'alert' };
const LABELS: Record<string, string> = { up: 'Up', down: 'Down', degraded: 'Degraded', warning: 'Warning' };
const STATES = ['up', 'down', 'degraded'];

// Newest first; each up/down/degraded alert lasts until the next alert of that service with another state
function toRows(list: AlertEvent[]): Row[] {
  const later = new Map<string, { kind: string; at: string; end: string | null }>();
  return list.map((a) => {
    const key = a.monitor_id === null ? `n:${a.name}` : `m:${a.monitor_id}`;
    let detail = '--';
    if (STATES.includes(a.status)) {
      const next = later.get(key);
      const end = next ? (next.kind !== a.status ? next.at : next.end) : null;
      later.set(key, { kind: a.status, at: a.created_at, end });
      const label = LABELS[a.status];
      detail = end ? `${label} for ${short(a.created_at, end)}`
        : a.status === 'up' ? `Up for ${short(a.created_at)} · running` : `Still ${a.status} · ${short(a.created_at)}`;
    }
    const who = groupWho(a.recipients);
    const sentTo = who.length ? who.map((g) => `${g.label} ${g.list.length}`).join(' · ')
      : a.sent_to === null ? '--' : a.sent_to.length ? a.sent_to.join(', ') : 'No channel';
    return { key: a.id, monitorId: a.monitor_id, name: a.name, kind: a.status, at: a.created_at, detail,
             message: a.message, sentTo, errors: a.errors, who };
  });
}

@Component({
  selector: 'app-activity',
  standalone: true,
  imports: [DatePipe, RouterLink, IconComponent, RangePickerComponent, ProjectPickComponent],
  template: `
    <div class="page-head">
      <div>
        <h1>Alerts</h1>
        <div class="sub">Every alert notification that was sent &middot; {{ rangeText() }}</div>
      </div>
      <span class="spacer"></span>
      <app-project-pick [picked]="store.projectIds()" (pick)="store.setProjects($event)" />
      <app-range-picker [hours]="hours()" [custom]="custom()" (pick)="pickHours($event)" (range)="applyCustom($event)" />
    </div>

    <section class="card panel">
      <div class="toolbar">
        <h2>All alerts <span class="count-badge">{{ filtered().length }}</span></h2>
        <input class="search" placeholder="Search service..." [value]="query()"
               (input)="query.set($any($event.target).value); limit.set(page())" />
        <span class="spacer"></span>
        <div class="segmented">
          @for (k of kinds; track k.value) {
            <button class="chip" [class.active]="kind() === k.value" (click)="kind.set(k.value); limit.set(page())">{{ k.label }}</button>
          }
        </div>
      </div>

      @if (filtered().length) {
        <div class="evt-list full">
          <div class="evt evt-head">
            <span>Service</span><span>Status</span><span>Date &amp; time</span><span class="hide-sm">Duration</span><span class="hide-md">Sent to</span><span class="hide-md">Details</span>
          </div>
          @for (e of shown(); track e.key) {
            <a class="evt" [routerLink]="e.monitorId ? ['/monitors', e.monitorId] : null">
              <span class="evt-name">
                <span [class]="'evt-ico ' + e.kind"><app-icon [name]="icon(e.kind)" [size]="14" /></span>
                <b>{{ e.name }}</b>
              </span>
              <span><span [class]="'pill ' + e.kind">{{ label(e.kind) }}</span></span>
              <span class="num muted-strong">{{ e.at | date: 'MMM d, HH:mm:ss' }}</span>
              <span class="hide-sm evt-dur">{{ e.detail }}</span>
              <span class="hide-md evt-dur" [class.text-down]="e.errors" [title]="e.errors ? 'Failed: ' + e.errors : e.sentTo">
                @if (e.who.length) {
                  <span role="button" style="cursor: pointer; text-decoration: underline" title="Show who got it"
                        (click)="$event.preventDefault(); $event.stopPropagation(); open.set(open() === e.key ? 0 : e.key)">{{ e.sentTo }} {{ open() === e.key ? '▴' : '▾' }}</span>
                } @else { {{ e.sentTo }} }@if (e.errors) { (failed)}</span>
              <span class="hide-md evt-dur" [title]="e.message">{{ e.message || '--' }}</span>
            </a>
            @if (open() === e.key) {
              <div class="evt-who" style="padding: 6px 12px 10px">
                @for (g of e.who; track g.label) {
                  <div><b>{{ g.label }}:</b>
                    @for (r of g.list; track $index) {
                      <span class="tag" [class.text-down]="r.error" [title]="r.error ? 'Failed: ' + r.error : 'Sent'">{{ r.to }}@if (r.error) { (failed)}</span>
                    }
                  </div>
                }
              </div>
            }
          }
        </div>
        @if (filtered().length > limit()) {
          <button class="btn show-more" (click)="limit.set(limit() + page())">Show more ({{ filtered().length - limit() }} remaining)</button>
        }
      } @else {
        <div class="empty-state tint-up">
          <span class="empty-ico"><app-icon name="check" [size]="20" /></span>
          <div><b>No alerts</b><div class="muted">No alert was sent {{ rangeText() }}.</div></div>
        </div>
      }
    </section>
  `,
})
export class ActivityComponent {
  private api = inject(ApiService);
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private prefs = inject(PrefsService);
  private auth = inject(AuthService);
  store = inject(MonitorStore);
  readonly kinds = [
    { value: 'all', label: 'All' },
    { value: 'down', label: 'Down' },
    { value: 'degraded', label: 'Degraded' },
    { value: 'up', label: 'Up' },
    { value: 'warning', label: 'Warning' },
  ] as const;

  page = computed(() => this.prefs.limits().page);
  hours = signal(24);
  custom = signal<DayRange | null>(null);
  alerts = signal<AlertEvent[]>([]);
  query = signal('');
  open = signal(0);
  kind = signal<string>('all');
  project = this.store.project;
  limit = signal(this.page());

  rangeText = computed(() => {
    const l = rangeLabel(this.hours(), this.custom());
    return this.custom() ? l : `last ${l}`;
  });
  private window = computed(() => {
    const c = this.custom();
    return c
      ? { from: Date.parse(`${c.from}T00:00:00`), to: Date.parse(`${c.to}T23:59:59`) }
      : { from: Date.now() - this.hours() * 3_600_000, to: Infinity };
  });
  // Only alerts whose time falls inside the picked range
  private events = computed(() => {
    const w = this.window();
    return toRows(this.alerts()).filter((e) => {
      const t = Date.parse(e.at);
      return t >= w.from && t <= w.to;
    });
  });
  filtered = computed(() => {
    const q = this.query().toLowerCase();
    const k = this.kind();
    const s = this.store.scope();
    const of = this.store.projectOf();
    return this.events().filter(
      (e) => (k === 'all' || e.kind === k) && (!q || e.name.toLowerCase().includes(q))
        && (s === null || (e.monitorId !== null && s.has(of.get(e.monitorId) ?? 0))),
    );
  });
  shown = computed(() => this.filtered().slice(0, this.limit()));

  icon(kind: string): string { return ICONS[kind] ?? 'bell'; }
  label(kind: string): string { return LABELS[kind] ?? kind.charAt(0).toUpperCase() + kind.slice(1); }

  constructor() {
    this.route.queryParamMap.pipe(takeUntilDestroyed()).subscribe((p) => {
      const from = p.get('from'), to = p.get('to');
      this.custom.set(from && to && DAY.test(from) && DAY.test(to) && from <= to ? { from, to } : null);
      this.hours.set(RANGES.find((r) => r.label === p.get('range'))?.hours ?? 24);
      const proj = parseProject(p.get('project'));
      if (proj !== null) {
        this.store.setProject(proj);
        this.setParams({ project: null });
      }
      this.limit.set(this.page());
    });
    const range = computed(() => rangeQuery(this.hours(), this.custom()));
    const tick = toObservable(this.auth.refreshMs).pipe(switchMap((ms) => timer(0, ms)));
    combineLatest([toObservable(range), tick])
      .pipe(switchMap(([r]) => this.api.alerts(r).pipe(catchError(() => EMPTY))), takeUntilDestroyed())
      .subscribe((list) => this.alerts.set(list));
  }

  pickHours(hours: number): void {
    this.setParams({ range: hours === 24 ? null : RANGES.find((r) => r.hours === hours)?.label, from: null, to: null });
  }

  applyCustom(r: DayRange): void {
    this.setParams({ range: null, from: r.from, to: r.to });
  }

  setParams(params: Record<string, string | null | undefined>): void {
    this.router.navigate([], { relativeTo: this.route, queryParams: params, queryParamsHandling: 'merge', replaceUrl: true });
  }
}
