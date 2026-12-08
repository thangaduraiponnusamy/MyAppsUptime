import { DatePipe, DecimalPipe, NgTemplateOutlet, formatDate } from '@angular/common';
import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { EMPTY, catchError, concatMap, exhaustMap, from, switchMap, timer, toArray } from 'rxjs';
import { ApiService } from '../core/api.service';
import { AuthService } from '../core/auth.service';
import { ConfirmService } from '../core/confirm.service';
import { DashboardData, Monitor, MonitorStatus, VmJob, WATCH_TYPES } from '../core/models';
import { MonitorStore } from '../core/monitor-store.service';
import { watchState } from './updates.component';
import { toEvents } from '../shared/activity';
import { HeartbeatBarComponent } from '../shared/heartbeat-bar.component';
import { IconComponent } from '../shared/icon.component';
import { ProjectPickComponent, parseProject } from '../shared/project-pick.component';
import { Option } from '../shared/multi-select.component';
import { SelectComponent } from '../shared/select.component';
import { DAY, DayRange, RANGES, RangePickerComponent, rangeLabel, rangeQuery } from '../shared/range-picker.component';
import { StatusMapComponent } from '../shared/status-map.component';
import { PrefsService } from '../core/prefs.service';
import { daysUntil, short } from '../shared/time';

interface Group { root: Monitor; children: Monitor[]; issues: number; }
interface Section {
  key: number; name: string; groups: Group[]; count: number; issues: number;
  status: string; uptime: number | null; latency: number | null; recent: string[];
}
export type Filter = MonitorStatus | 'all' | 'blocked';
const FILTERS: Filter[] = ['up', 'down', 'blocked', 'degraded', 'maintenance', 'paused'];

const RANK: Record<string, number> = { down: 0, degraded: 1, maintenance: 2, pending: 3, up: 4, paused: 5 };
const PAGE = 25;

@Component({
  selector: 'app-dashboard',
  standalone: true,
  imports: [DatePipe, DecimalPipe, NgTemplateOutlet, RouterLink, HeartbeatBarComponent, IconComponent, RangePickerComponent, StatusMapComponent, ProjectPickComponent, SelectComponent],
  template: `
    <div class="page-head">
      <div>
        <h1>Dashboard</h1>
        <div class="sub">{{ greeting }} &middot; {{ todayText }}</div>
      </div>
      <span class="spacer"></span>
      <app-project-pick [picked]="store.projectIds()" (pick)="store.setProjects($event)" />
    </div>

    <section class="card panel status-board">
      <div class="sb-layout">
        <div class="sb-side">
          <div class="card-head">
            <span class="head-ico tone-ocean"><app-icon name="server" [size]="16" /></span>
            <div class="grow"><h2>Status</h2><div class="sub">{{ scoped().length }} {{ scoped().length === 1 ? 'monitor' : 'monitors' }} &middot; current state</div></div>
            @if (attention().length) {
              <span class="sb-badge bad">{{ attention().length }} need attention</span>
            } @else if (!scoped().length) {
              <span class="sb-badge">No monitors</span>
            } @else if (pendingCount()) {
              <span class="sb-badge">Checking...</span>
            } @else {
              <span class="sb-badge ok">All healthy</span>
            }
          </div>
          <div class="sb-body">
            <div class="sb-ring">
            <button class="sb-donut" (click)="filterBy('all')" title="Show all monitors">
              <svg viewBox="0 0 120 120">
                <defs>
                  <linearGradient id="sbg-up" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#4ade80" /><stop offset="1" stop-color="#15803d" /></linearGradient>
                  <linearGradient id="sbg-down" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fb8a7e" /><stop offset="1" stop-color="#dc2626" /></linearGradient>
                  <linearGradient id="sbg-blocked" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fdba74" /><stop offset="1" stop-color="#ea580c" /></linearGradient>
                  <linearGradient id="sbg-degraded" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fcd34d" /><stop offset="1" stop-color="#d97706" /></linearGradient>
                  <linearGradient id="sbg-maintenance" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#93c5fd" /><stop offset="1" stop-color="#2563eb" /></linearGradient>
                  <linearGradient id="sbg-paused" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#cbd5e1" /><stop offset="1" stop-color="#64748b" /></linearGradient>
                </defs>
                <circle cx="60" cy="60" r="50" class="sb-track" />
                @for (a of arcs(); track a.key + replay()) {
                  <circle cx="60" cy="60" r="50" [class]="'sb-arc ' + a.key" [class.solo]="arcs().length === 1"
                          [attr.stroke-dasharray]="a.len + ' ' + (circ - a.len)" [attr.stroke-dashoffset]="-a.start" />
                }
              </svg>
              <span class="sb-center" [style.--beat.s]="beatSecs()">
                <svg class="sb-beat" [class.bad]="attention().length" viewBox="0 0 100 24" aria-hidden="true">
                  <path pathLength="1" d="M2 12h30l5-9 7 18 7-18 5 9h42" />
                </svg>
                <b>@if (scoped().length) { {{ shownPct() }}<i>%</i> } @else { -- }</b>
                <small>Operational</small>
                <em>{{ statusTiles()[0].count }} of {{ scoped().length }} up</em>
              </span>
            </button>
            @for (a of arcs(); track a.key + replay()) {
              <button [class]="'sb-pill ' + a.key" [class.active]="status() === a.key"
                      [style.left.%]="a.x" [style.top.%]="a.y" [style.--tx.%]="a.tx" [style.--ty.%]="a.ty"
                      (click)="filterBy(a.key)" [title]="'Show ' + a.label.toLowerCase() + ' monitors'">
                {{ a.label }} <b>{{ a.count }}</b> <small>{{ a.pct }}%</small>
              </button>
            }
            </div>
          </div>
        </div>
        <div class="sb-map">
          <div class="card-head">
            <span class="head-ico tone-indigo"><app-icon name="map" [size]="16" /></span>
            <div class="grow"><h2>Status map</h2><div class="sub">{{ project() === null ? 'Projects and their services; click a project to open it' : 'How monitors depend on each other' }}</div></div>
            @if (status() !== 'all') {
              <button class="chip active" (click)="filterBy('all')" title="Clear status filter">{{ statusLabel() }} <app-icon name="x" [size]="12" /></button>
            }
          </div>
          @if (scoped().length) {
            <app-status-map [monitors]="scoped()" [filter]="status()" [title]="projectTitle()"
              [projects]="project() === null ? mapProjects() : []" (pickProject)="store.setProject($event)" />
          } @else {
            <div class="empty-state">No monitors yet. @if (auth.canEdit()) { <a routerLink="/monitors/new" class="kpi-link">Create one</a> }</div>
          }
        </div>
      </div>
    </section>

    @if (attention().length) {
      <section class="card panel">
        <div class="card-head">
          <span class="head-ico tone-rose"><app-icon name="alert" [size]="16" /></span>
          <div class="grow"><h2>Needs attention</h2><div class="sub">Root causes only &middot; right now</div></div>
          <span class="count-badge amber">{{ attention().length }}</span>
        </div>
        <div class="attn-list">
          @for (m of attention(); track m.id) {
            <a class="list-item" [routerLink]="['/monitors', m.id]">
              <span [class]="'dot ' + m.status"></span>
              <div class="grow">
                <div class="title">{{ m.name }}
                  @if (blockedChildren(m); as n) { <span class="dep-chip" title="Dependent monitors affected"><app-icon name="network" [size]="11" /> {{ n }}</span> }
                </div>
                <div class="meta">{{ m.last_message || m.target }}</div>
              </div>
            </a>
          }
        </div>
      </section>
    }

    <div class="section-head">
      <div><h2>History</h2><div class="sub">Uptime, response and alerts for {{ rangeText() }}</div></div>
      <span class="spacer"></span>
      <app-range-picker [hours]="hours()" [custom]="custom()" (pick)="pickHours($event)" (range)="applyCustom($event)" />
    </div>

    @if (store.summary(); as s) {
      <div class="stat-grid" [class.five]="showJobs()">
        <div class="stat-tile" [class.warn]="uptime() !== null && uptime()! < 99.9">
          <div class="st-label"><span class="st-ico emerald"><app-icon name="activity" [size]="15" /></span>Uptime</div>
          <div class="st-value">@if (uptime() === null) { -- } @else { {{ uptime() | number: '1.2-2' }}<small>%</small> }</div>
          <div class="st-sub">{{ rangeText() }} &middot; target 99.9%</div>
        </div>
        <div class="stat-tile">
          <div class="st-label"><span class="st-ico indigo"><app-icon name="bolt" [size]="15" /></span>Avg response</div>
          <div class="st-value">@if (avgLatency() === null) { -- } @else { {{ avgLatency() | number: '1.0-0' }}<small>ms</small> }</div>
          <div class="st-sub">
            @if (latencyRange(); as lr) { {{ lr.min }}&ndash;{{ lr.max }} ms range } @else { {{ rangeText() }} }
          </div>
        </div>
        <a class="stat-tile link" routerLink="/incidents" [class.bad]="openNow() > 0">
          <div class="st-label"><span class="st-ico rose"><app-icon name="alert" [size]="15" /></span>Incidents
            <app-icon class="st-go" name="arrow" [size]="14" /></div>
          <div class="st-value">{{ data()?.incident_count ?? 0 }}</div>
          <div class="st-sub">{{ rangeText() }} &middot; {{ openNow() }} open now</div>
        </a>
        @if (showJobs()) {
          <a class="stat-tile link" routerLink="/automation/jobs" [class.bad]="jobStats().failed > 0">
            <div class="st-label"><span class="st-ico indigo"><app-icon name="server" [size]="15" /></span>Jobs
              <app-icon class="st-go" name="arrow" [size]="14" /></div>
            <div class="st-value">{{ jobStats().total }}</div>
            <div class="st-sub">{{ jobStats().ok }} ok &middot; {{ jobStats().failed }} failed &middot; {{ jobStats().running }} running</div>
          </a>
        }
        <a class="stat-tile link" routerLink="/updates" [class.warn]="updateStats().look > 0" [class.bad]="updateStats().failed > 0">
          <div class="st-label"><span class="st-ico emerald"><app-icon name="history" [size]="15" /></span>Updates
            <app-icon class="st-go" name="arrow" [size]="14" /></div>
          <div class="st-value">{{ updateStats().total }}</div>
          <div class="st-sub">{{ updateStats().look }} need a look &middot; {{ updateStats().failed }} failed</div>
        </a>
      </div>
    }

    <section class="card panel">
        <a class="card-head head-link" routerLink="/activity" queryParamsHandling="preserve" title="Open all alerts">
          <span class="head-ico tone-indigo"><app-icon name="history" [size]="16" /></span>
          <div class="grow"><h2>Recent alerts</h2><div class="sub">Last {{ prefs.limits().recent }} changes &middot; {{ rangeText() }}</div></div>
          <span class="view-all">View all <app-icon name="arrow" [size]="14" /></span>
        </a>
        @if (events().length) {
          <div class="evt-list">
            <div class="evt evt-head"><span>Service</span><span>Status</span><span>Date &amp; time</span><span class="hide-sm">Duration</span></div>
            @for (e of events(); track e.key) {
              <a class="evt" [routerLink]="['/monitors', e.monitorId]">
                <span class="evt-name">
                  <span [class]="'evt-ico ' + e.kind"><app-icon [name]="e.kind === 'up' ? 'trend-up' : 'trend-down'" [size]="14" /></span>
                  <b>{{ e.name }}</b>
                </span>
                <span><span [class]="'pill ' + e.kind">{{ e.kind === 'up' ? 'Up' : 'Down' }}</span></span>
                <span class="num muted-strong">{{ e.at | date: 'MMM d, HH:mm:ss' }}</span>
                <span class="hide-sm evt-dur">{{ e.detail }}</span>
              </a>
            }
          </div>
        } @else {
          <div class="empty-state tint-up">
            <span class="empty-ico"><app-icon name="check" [size]="20" /></span>
            <div><b>No status changes</b><div class="muted">Every service stayed up {{ rangeText() }}.</div></div>
          </div>
        }
    </section>

    <section class="card panel">
      <div class="toolbar">
        <h2>Monitors <span class="count-badge">{{ visibleCount() }}</span></h2>
        <input class="search" placeholder="Search name or target..." [value]="query()"
               (input)="query.set($any($event.target).value); limit.set(page)" />
        @if (tags().length) {
          <app-select class="tag-select" label="Tag" [options]="tagOptions()" [value]="tag()" (valueChange)="tag.set($event); limit.set(page)" />
        }
        <span class="spacer"></span>
        @if (status() !== 'all') {
          <button class="chip active" (click)="filterBy('all')" title="Clear status filter">
            {{ statusLabel() }} <app-icon name="x" [size]="12" />
          </button>
        }
        @if (auth.isAdmin() && matches().length) {
          @if (selecting()) {
            <span class="muted-strong">{{ picked().length }} selected</span>
            <button class="btn danger" [disabled]="!picked().length || deleting()" (click)="deleteSelected()">Delete</button>
            <button class="btn" (click)="stopSelecting()">Cancel</button>
          } @else {
            <button class="btn" (click)="selecting.set(true)" title="Select monitors to delete">Select</button>
          }
        }
      </div>

      <div class="mlist">
        <div class="mrow mhead">
          <span class="caret-cell">@if (selecting()) {
            <input type="checkbox" class="pick" title="Select all shown" [checked]="allPicked()" (change)="pickAll()" />
          }</span><span>Monitor</span><span>Status</span><span class="hide-sm">For</span><span class="hide-sm">Uptime 24h</span>
          <span class="hide-sm">Response</span><span class="hide-md">Last 30 checks</span>
        </div>
        @if (sections(); as secs) {
          @for (s of secs; track s.key) {
            <div class="mrow mproj" role="button" tabindex="0" [attr.aria-expanded]="isProjectOpen(s)"
                 (click)="toggleProject(s)" (keydown.enter)="toggleProject(s)">
              <span class="caret-cell">@if (selecting()) {
                <input type="checkbox" class="pick" [title]="'Select all in ' + s.name" [checked]="sectionPicked(s)"
                       (click)="$event.stopPropagation()" (change)="pickSection(s)" />
              } @else { <span class="caret" [class.open]="isProjectOpen(s)"><app-icon name="arrow" [size]="14" /></span> }</span>
              <span class="m-name">
                <span [class]="'dot ' + s.status"></span>
                <span class="m-text"><b>{{ s.name }} <span class="count-badge">{{ s.count }}</span></b>
                  <small>@if (s.issues) { {{ s.issues }} need attention } @else { All healthy }</small></span>
              </span>
              <span><span [class]="'pill ' + s.status">{{ s.status }}</span></span>
              <span class="hide-sm"></span>
              <span class="hide-sm num">{{ s.uptime === null ? '--' : (s.uptime | number: '1.0-2') + '%' }}</span>
              <span class="hide-sm num">{{ s.latency === null ? '--' : (s.latency | number: '1.0-0') + ' ms' }}</span>
              <span class="hide-md"><app-heartbeat-bar [statuses]="s.recent" [max]="30" size="sm" /></span>
            </div>
            @if (isProjectOpen(s)) {
              @for (g of s.groups; track g.root.id) {
                <ng-container *ngTemplateOutlet="group; context: { $implicit: g }" />
              }
            }
          }
        } @else {
          @for (g of shownGroups(); track g.root.id) {
            <ng-container *ngTemplateOutlet="group; context: { $implicit: g }" />
          } @empty {
            @if (scoped().length) {
              <div class="empty-state">No monitors match your filters.</div>
            } @else {
              <div class="empty-state">No monitors yet. @if (auth.canEdit()) { <a routerLink="/monitors/new" class="kpi-link">Create one</a> }</div>
            }
          }
        }
      </div>
      @if (!sections() && groups().length > limit()) {
        <button class="btn show-more" (click)="limit.set(limit() + page)">
          Show more ({{ groups().length - limit() }} remaining)
        </button>
      }
    </section>

    <ng-template #group let-g>
      <div class="mgroup" [class.has-children]="g.children.length" [class.in-proj]="sections()">
        <ng-container *ngTemplateOutlet="row; context: { $implicit: g.root, group: g }" />
        @if (g.children.length && isOpen(g)) {
          @for (c of g.children; track c.id) {
            <ng-container *ngTemplateOutlet="row; context: { $implicit: c, group: null }" />
          }
        }
      </div>
    </ng-template>

    <ng-template #row let-m let-g="group">
      <a class="mrow" [class.child]="!g" [class.blocked]="isBlocked(m)" [class.picked]="selected().has(m.id)"
         [routerLink]="selecting() ? null : ['/monitors', m.id]" (click)="selecting() && pick(m.id)">
        <span class="caret-cell">
          @if (selecting()) {
            <input type="checkbox" class="pick" [checked]="selected().has(m.id)" (click)="$event.preventDefault()" tabindex="-1" />
          } @else if (g?.children.length) {
            <button class="caret" [class.open]="isOpen(g)" (click)="toggle(g, $event)"
                    [title]="isOpen(g) ? 'Hide dependents' : 'Show dependents'"><app-icon name="arrow" [size]="14" /></button>
          } @else if (!g) { <app-icon class="child-ico" name="child" [size]="14" /> }
        </span>
        <span class="m-name">
          <span [class]="'dot ' + (isBlocked(m) ? 'paused' : m.status)"></span>
          <span class="m-text">
            <b>{{ m.name }}
              @if (g?.children.length) { <span class="dep-chip" title="Dependent monitors"><app-icon name="network" [size]="11" /> {{ g.children.length }}</span> }
            </b>
            <small><span class="m-type">{{ m.type }}</span>&middot; {{ m.type === 'push' ? 'Push heartbeat' : m.target }}
              @if (project() === null && !sections() && store.projectName(m.project_id); as pn) { <span class="m-project">{{ pn }}</span> }</small>
          </span>
        </span>
        <span>
          @if (isBlocked(m)) { <span class="pill paused" title="Down because its parent is down">blocked</span> }
          @else { <span [class]="'pill ' + m.status">{{ m.status }}</span> }
        </span>
        <span class="hide-sm num muted-strong" [title]="m.status_since ? 'Since ' + (m.status_since | date: 'MMM d, HH:mm') : ''">
          {{ m.status_since ? shortSince(m.status_since) : '--' }}</span>
        <span class="hide-sm num">{{ m.uptime_24h === null ? '--' : (m.uptime_24h | number: '1.0-2') + '%' }}</span>
        <span class="hide-sm num">{{ m.last_latency_ms === null ? '--' : (m.last_latency_ms | number: '1.0-0') + ' ms' }}</span>
        <span class="hide-md"><app-heartbeat-bar [statuses]="m.recent" [max]="30" size="sm" /></span>
      </a>
    </ng-template>
  `,
})
export class DashboardComponent {
  store = inject(MonitorStore);
  private api = inject(ApiService);
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  prefs = inject(PrefsService);
  auth = inject(AuthService);
  readonly page = PAGE;
  readonly today = new Date();
  readonly todayText = formatDate(this.today, 'EEEE, MMM d', 'en-US');
  readonly greeting = this.today.getHours() < 12 ? 'Good morning' : this.today.getHours() < 18 ? 'Good afternoon' : 'Good evening';

  hours = signal(24);
  custom = signal<DayRange | null>(null);
  data = signal<DashboardData | null>(null);
  query = signal('');
  tag = signal<string | null>(null);
  status = signal<Filter>('all');
  /** null = all projects */
  project = this.store.project;
  limit = signal(PAGE);
  private openState = signal(new Map<number, boolean>());
  private projectOpen = signal(new Map<number, boolean>());
  private confirm = inject(ConfirmService);
  selecting = signal(false);
  selected = signal(new Set<number>());
  deleting = signal(false);

  private rangeLabel = computed(() => rangeLabel(this.hours(), this.custom()));
  rangeText = computed(() => (this.custom() ? this.rangeLabel() : `last ${this.rangeLabel()}`));
  uptime = computed(() => this.data()?.uptime ?? null);
  avgLatency = computed(() => this.data()?.avg_latency_ms ?? null);
  private rangeParams = computed(() => {
    const ids = this.store.projectIds();
    return ids.length ? { ...rangeQuery(this.hours(), this.custom()), project_id: ids } : rangeQuery(this.hours(), this.custom());
  });

  scoped = computed(() => this.store.monitors().filter((m) => this.store.inScope(m.project_id)));
  updateStats = computed(() => {
    const states = this.scoped().filter((m) => WATCH_TYPES.includes(m.type)).map(watchState);
    return {
      total: states.length,
      look: states.filter((s) => s === 'new' || s === 'behind').length,
      failed: states.filter((s) => s === 'failed').length,
    };
  });
  showJobs = computed(() => this.auth.isAdmin() || this.auth.has('automation'));
  private jobs = signal<VmJob[]>([]);
  jobStats = computed(() => {
    const js = this.jobs().filter((j) => j.enabled && (j.project_id == null || this.store.inScope(j.project_id)));
    const running = js.filter((j) => j.running || j.status === 'running').length;
    return {
      total: js.length,
      running,
      failed: js.filter((j) => !j.running && j.status === 'failed').length,
      ok: js.filter((j) => !j.running && j.status === 'ok').length,
    };
  });
  mapProjects = computed(() => this.store.projects().filter((p) => this.store.inScope(p.id)));
  openNow = computed(() =>
    this.store.scope() === null
      ? (this.store.summary()?.open_incidents ?? 0)
      : this.scoped().filter((m) => m.status === 'down').length);
  projectTitle = computed(() => {
    const ids = this.store.projectIds();
    if (!ids.length) return 'Your watcher';
    return ids.length === 1 ? this.store.projectName(ids[0]) || 'Project' : `${ids.length} projects`;
  });

  private latencyValues = computed(() =>
    (this.data()?.series ?? []).map((p) => p.avg_latency_ms).filter((v): v is number => v !== null));
  latencyRange = computed(() => {
    const v = this.latencyValues();
    return v.length < 2 ? null : { min: Math.round(Math.min(...v)), max: Math.round(Math.max(...v)) };
  });

  statusTiles = computed(() => {
    const all = this.scoped();
    const total = all.length || 1;
    const blocked = all.filter((m) => this.isBlocked(m)).length;
    const n = (s: MonitorStatus) => all.filter((m) => m.status === s).length;
    return ([
      { key: 'up', label: 'Up', count: n('up') },
      { key: 'down', label: 'Down', count: n('down') - blocked },
      { key: 'degraded', label: 'Degraded', count: n('degraded') },
      { key: 'blocked', label: 'Blocked', count: blocked },
      { key: 'maintenance', label: 'Maintenance', count: n('maintenance') },
      { key: 'paused', label: 'Paused', count: n('paused') },
    ] as { key: Filter; label: string; count: number }[]).map((t) => ({ ...t, pct: Math.round((t.count / total) * 100) }));
  });
  readonly circ = 2 * Math.PI * 50;
  upPct = computed(() => this.statusTiles()[0].pct);
  // Like a pulse: calm when healthy, a bit faster with each down monitor
  beatSecs = computed(() => {
    const down = this.statusTiles().find((t) => t.key === 'down')?.count ?? 0;
    return Math.max(0.9, 3 - down * 0.4);
  });
  shownPct = signal(0);
  replay = signal(0);
  private lastReplay = 0;
  private countUp = effect((onCleanup) => {
    const to = this.upPct();
    const replayed = this.replay() !== this.lastReplay;
    this.lastReplay = this.replay();
    const from = replayed ? 0 : untracked(this.shownPct);
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return this.shownPct.set(to);
    const t0 = performance.now();
    let raf = 0;
    const step = (now: number) => {
      const k = Math.min((now - t0) / 900, 1);
      this.shownPct.set(Math.round(from + (to - from) * (1 - (1 - k) ** 3)));
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    onCleanup(() => cancelAnimationFrame(raf));
  });
  pendingCount = computed(() => this.scoped().filter((m) => m.status === 'pending').length);
  arcs = computed(() => {
    const parts = this.statusTiles().filter((t) => t.count);
    const total = parts.reduce((s, t) => s + t.count, 0);
    // Round caps eat into the gap, so it must be wider than the stroke
    const gap = parts.length > 1 ? 15 : 0;
    let start = 0;
    return parts.map((t) => {
      const full = (t.count / total) * this.circ;
      // Pill sits just outside the middle of its arc; the svg is rotated -90deg so 0 is at the top
      const ang = parts.length === 1 ? 0 : ((start + full / 2) / this.circ) * 2 * Math.PI - Math.PI / 2;
      const cos = Math.cos(ang), sin = Math.sin(ang);
      const a = {
        key: t.key, label: t.label, count: t.count, pct: t.pct, start: start + gap / 2, len: Math.max(full - gap, 0.01),
        x: 50 + 50 * cos, y: 50 + 50 * sin, tx: -50 + 50 * cos, ty: -50 + 50 * sin,
      };
      start += full;
      return a;
    });
  });
  statusLabel = computed(() => this.statusTiles().find((t) => t.key === this.status())?.label ?? this.status());

  events = computed(() => toEvents(this.data()?.incidents ?? []).slice(0, this.prefs.limits().recent));

  private byId = computed(() => new Map(this.store.monitors().map((m) => [m.id, m])));
  private children = computed(() => {
    const map = new Map<number, Monitor[]>();
    for (const m of this.store.monitors()) {
      if (m.parent_id !== null) map.set(m.parent_id, [...(map.get(m.parent_id) ?? []), m]);
    }
    return map;
  });

  attention = computed(() =>
    this.scoped()
      .filter((m) => m.active && !this.isBlocked(m) && (m.status === 'down' || m.status === 'degraded' || this.sslSoon(m)))
      .sort((a, b) => (RANK[a.status] ?? 9) - (RANK[b.status] ?? 9))
      .slice(0, 6),
  );

  tags = computed(() => [...new Set(this.scoped().flatMap((m) => m.tags))].sort());
  tagOptions = computed<Option<string | null>[]>(() => [{ id: null, label: 'All tags' }, ...this.tags().map((t) => ({ id: t, label: '#' + t }))]);

  matches = computed(() => {
    const q = this.query().toLowerCase();
    const t = this.tag();
    const s = this.status();
    const statusOk = (m: Monitor) =>
      s === 'all' ||
      (s === 'blocked' ? this.isBlocked(m) : s === 'down' ? m.status === 'down' && !this.isBlocked(m) : m.status === s);
    return this.scoped().filter(
      (m) =>
        (!q || m.name.toLowerCase().includes(q) || m.target.toLowerCase().includes(q)) &&
        (!t || m.tags.includes(t)) &&
        statusOk(m),
    );
  });
  visibleCount = computed(() => this.matches().length);

  // Children are nested under their top-most visible ancestor
  groups = computed<Group[]>(() => {
    const list = this.matches();
    const shown = new Map(list.map((m) => [m.id, m]));
    const rootOf = (m: Monitor) => {
      let r = m;
      const seen = new Set<number>();
      while (r.parent_id !== null && shown.has(r.parent_id) && !seen.has(r.id)) {
        seen.add(r.id);
        r = shown.get(r.parent_id)!;
      }
      return r;
    };
    const map = new Map<number, Group>();
    for (const m of list) {
      const root = rootOf(m);
      const g = map.get(root.id) ?? { root, children: [], issues: 0 };
      if (m !== root) {
        g.children.push(m);
        if (m.status === 'down' || m.status === 'degraded') g.issues++;
      }
      map.set(root.id, g);
    }
    const worst = (g: Group) => Math.min(RANK[g.root.status], ...g.children.map((c) => RANK[c.status]));
    for (const g of map.values()) g.children.sort((a, b) => RANK[a.status] - RANK[b.status] || a.name.localeCompare(b.name));
    return [...map.values()].sort((a, b) => worst(a) - worst(b) || a.root.name.localeCompare(b.root.name));
  });
  shownGroups = computed(() => this.groups().slice(0, this.limit()));

  // With all projects in view and more than one project, monitors are listed under collapsible projects
  sections = computed<Section[] | null>(() => {
    if (this.project() !== null) return null;
    const map = new Map<number, Group[]>();
    for (const g of this.groups()) {
      const key = g.root.project_id ?? 0;
      map.set(key, [...(map.get(key) ?? []), g]);
    }
    if (map.size < 2) return null;
    const avg = (v: (number | null)[]) => {
      const n = v.filter((x): x is number => x !== null);
      return n.length ? n.reduce((a, b) => a + b, 0) / n.length : null;
    };
    return [...map.entries()].map(([key, groups]) => {
      const all = groups.flatMap((g) => [g.root, ...g.children]);
      const active = all.filter((m) => m.status !== 'paused');
      const status = (active.length ? active : all).reduce(
        (w, m) => ((RANK[m.status] ?? 9) < (RANK[w] ?? 9) ? m.status : w), 'paused' as string);
      // Each bar is the worst result of that check across the project, newest on the right
      const recent: string[] = [];
      for (let i = 1; i <= 30; i++) {
        const at = all.map((m) => m.recent[m.recent.length - i]).filter(Boolean);
        if (!at.length) break;
        recent.unshift(at.reduce((w, s) => ((RANK[s] ?? 9) < (RANK[w] ?? 9) ? s : w)));
      }
      return {
        key, name: this.store.projectName(key || null) || 'No project', groups, count: all.length,
        issues: all.filter((m) => m.status === 'down' || m.status === 'degraded').length,
        status, uptime: avg(all.map((m) => m.uptime_24h)), latency: avg(active.map((m) => m.last_latency_ms)), recent,
      };
    }).sort((a, b) => (RANK[a.status] ?? 9) - (RANK[b.status] ?? 9) || a.name.localeCompare(b.name));
  });

  // Projects start closed unless something is wrong or a filter is set
  isProjectOpen(s: Section): boolean {
    const filtered = !!this.query() || !!this.tag() || this.status() !== 'all';
    return this.projectOpen().get(s.key) ?? (filtered || s.issues > 0);
  }

  toggleProject(s: Section): void {
    const next = new Map(this.projectOpen());
    next.set(s.key, !this.isProjectOpen(s));
    this.projectOpen.set(next);
  }

  // Only monitors still shown by the filters count as selected
  picked = computed(() => this.matches().filter((m) => this.selected().has(m.id)));
  allPicked = computed(() => this.picked().length === this.matches().length);
  private sectionIds = (s: Section) => s.groups.flatMap((g) => [g.root.id, ...g.children.map((c) => c.id)]);

  private setPicked(ids: number[], on: boolean): void {
    const next = new Set(this.selected());
    for (const id of ids) on ? next.add(id) : next.delete(id);
    this.selected.set(next);
  }

  pick(id: number): void { this.setPicked([id], !this.selected().has(id)); }
  pickAll(): void { this.setPicked(this.matches().map((m) => m.id), !this.allPicked()); }
  sectionPicked(s: Section): boolean { return this.sectionIds(s).every((id) => this.selected().has(id)); }
  pickSection(s: Section): void { this.setPicked(this.sectionIds(s), !this.sectionPicked(s)); }

  stopSelecting(): void {
    this.selecting.set(false);
    this.selected.set(new Set());
  }

  async deleteSelected(): Promise<void> {
    const list = this.picked();
    const n = list.length;
    const ok = await this.confirm.ask({
      title: `Delete ${n} ${n === 1 ? 'monitor' : 'monitors'}?`,
      message: `You are about to delete ${n === 1 ? `"${list[0].name}"` : `${n} monitors`}.`,
      details: [
        ...list.slice(0, 8).map((m) => m.name),
        ...(n > 8 ? [`and ${n - 8} more`] : []),
        'All their checks, incidents and uptime history are deleted.',
      ],
      typeToConfirm: 'delete',
      action: n === 1 ? 'Delete monitor' : `Delete ${n} monitors`,
    });
    if (!ok) return;
    this.deleting.set(true);
    // One at a time keeps the database calm
    from(list).pipe(concatMap((m) => this.api.deleteMonitor(m.id)), toArray()).subscribe({
      next: () => this.stopSelecting(),
      complete: () => { this.deleting.set(false); this.store.refresh(); },
      error: () => { this.deleting.set(false); this.store.refresh(); },
    });
  }

  constructor() {
    // Range and status filter live in the URL, so the logo / Dashboard link (plain "/") resets them
    this.route.queryParamMap.pipe(takeUntilDestroyed()).subscribe((p) => {
      const from = p.get('from'), to = p.get('to');
      const custom = from && to && DAY.test(from) && DAY.test(to) && from <= to ? { from, to } : null;
      this.custom.set(custom);
      this.hours.set(RANGES.find((r) => r.label === p.get('range'))?.hours ?? 24);
      const s = p.get('status') as Filter | null;
      this.status.set(s && FILTERS.includes(s) ? s : 'all');
      const proj = parseProject(p.get('project'));
      if (proj !== null) {
        this.store.setProject(proj);
        this.setParams({ project: null });
      }
      this.limit.set(PAGE);
      if (!p.keys.length) {
        this.query.set('');
        this.tag.set(null);
        this.openState.set(new Map());
        this.projectOpen.set(new Map());
      }
    });
    const tick = toObservable(this.auth.refreshMs).pipe(switchMap((ms) => timer(0, ms)));
    toObservable(this.rangeParams)
      .pipe(
        switchMap((range) => tick.pipe(exhaustMap(() => this.api.dashboard(range).pipe(catchError(() => EMPTY))))),
        takeUntilDestroyed(),
      )
      .subscribe((d) => this.data.set(d));
    toObservable(this.showJobs)
      .pipe(
        switchMap((on) => (on ? tick.pipe(exhaustMap(() => this.api.vmJobs().pipe(catchError(() => EMPTY)))) : EMPTY)),
        takeUntilDestroyed(),
      )
      .subscribe((list) => this.jobs.set(list));
  }

  parentOf(m: Monitor): Monitor | null {
    return m.parent_id === null ? null : this.byId().get(m.parent_id) ?? null;
  }

  isBlocked(m: Monitor): boolean {
    return m.status === 'down' && this.parentOf(m)?.status === 'down';
  }

  blockedChildren(m: Monitor): number {
    return (this.children().get(m.id) ?? []).filter((c) => this.isBlocked(c)).length;
  }

  // Groups start open when a dependent has a problem, closed otherwise
  isOpen(g: Group): boolean {
    return this.openState().get(g.root.id) ?? g.issues > 0;
  }

  toggle(g: Group, event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    const next = new Map(this.openState());
    next.set(g.root.id, !this.isOpen(g));
    this.openState.set(next);
  }

  filterBy(key: Filter): void {
    this.replay.update((n) => n + 1);
    this.setParams({ status: key === 'all' || this.status() === key ? null : key });
  }

  shortSince(iso: string): string {
    return short(iso);
  }

  pickHours(hours: number): void {
    this.setParams({ range: hours === 24 ? null : RANGES.find((r) => r.hours === hours)?.label, from: null, to: null });
  }

  applyCustom(r: DayRange): void {
    this.setParams({ range: null, from: r.from, to: r.to });
  }

  private setParams(params: Record<string, string | null | undefined>): void {
    this.router.navigate([], { relativeTo: this.route, queryParams: params, queryParamsHandling: 'merge', replaceUrl: true });
  }

  private sslSoon(m: Monitor): boolean {
    const days = daysUntil(m.ssl_expires_at);
    return days !== null && days <= m.ssl_expiry_warn_days;
  }
}
