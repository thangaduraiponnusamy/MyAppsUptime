import { Component, ElementRef, ViewChild, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { Router } from '@angular/router';
import { MAP_STYLE_KEY } from '../core/auth.service';
import { MonitorStore } from '../core/monitor-store.service';
import { Monitor, Project } from '../core/models';
import { SelectComponent } from './select.component';
import { short } from './time';

interface Group { id: number; name: string; cls: string; meta: string }
interface Summary { pid: number; total: number; cls: string; label: string; meta: string; parts: { cls: string; x: number; w: number }[] }
interface MapNode {
  key: string; m: Monitor | null; g: Group | null; x: number; y: number; depth: number; dim: boolean; kids: MapNode[];
  rot?: number; flip?: boolean; sum?: Summary; bus?: number;
}
type MapStyle = 'tree' | 'top' | 'circle';

const RING = 130;
// Arc length per service on the circle
const SLOT = 34;
const ZOOM_MIN = 0.2;
const ZOOM_MAX = 4;
const COL = 170;
const ROW = 46;
const PAD = 34;
const LABEL = 190;
const X0 = 60;
// Projects with more services than this show problems plus one summary node for the rest
const GROUP_OVER = 4;
// More services than this under one node are laid out in columns
const WRAP = 4;
const COLW = 200;
const BAR = 90;
// Project names in the left-to-right tree; the column widens to fit them
const GROUP_CHARS = 40;
// Average width of one character of a node name (12.5px, semi-bold)
const CHAR_W = 7.6;
// Top-down tree: the left-to-right layout turned on its side, scaled so names fit side by side
const SX = 150 / ROW;
const SY = 100 / COL;
const RANK: Record<string, number> = { down: 0, blocked: 1, degraded: 2, pending: 3 };
const BAD = new Set(['down', 'blocked', 'degraded']);
// Summary colour follows the worst status; up before pending/paused so a mostly healthy group stays green
const ORDER: Record<string, number> = { down: 0, blocked: 1, degraded: 2, maintenance: 3, up: 4, pending: 5, paused: 6 };

// Root -> projects -> dependency tree (parent -> children), drawn left to right like a network status map
@Component({
  selector: 'app-status-map',
  standalone: true,
  imports: [SelectComponent],
  host: { '(document:fullscreenchange)': 'onFullscreen()' },
  template: `
    <div class="smap-bar">
      <app-select class="smap-style" label="Map style" [options]="styles" [value]="style()" (valueChange)="setStyle($event)" />
      <span class="smap-zoom">
        <button type="button" class="btn sm" (click)="zoomBy(1 / 1.25)" [disabled]="zoom() <= ZOOM_MIN" title="Zoom out" aria-label="Zoom out">&minus;</button>
        <button type="button" class="btn sm pct" (click)="setZoom(1)" title="Actual size">{{ round(zoom() * 100) }}%</button>
        <button type="button" class="btn sm" (click)="zoomBy(1.25)" [disabled]="zoom() >= ZOOM_MAX" title="Zoom in" aria-label="Zoom in">+</button>
      </span>
      @if (style() !== 'circle' && grouped()) {
        <button type="button" class="btn sm" (click)="toggleAll()" [title]="expanded() ? 'Group healthy services into one node per project' : 'Show every service'">
          {{ expanded() ? 'Group' : 'Show all' }}</button>
      }
      <button type="button" class="btn sm" (click)="fit()" title="Fit the whole map in view">Fit</button>
      <button type="button" class="btn sm" (click)="toggleFull()">{{ full() ? 'Exit full screen' : 'Full screen' }}</button>
    </div>
    <div #box class="smap" [class.circle]="style() === 'circle'" [class.dragging]="dragging" (wheel)="wheel($event)" (pointerdown)="down($event)"
      (pointermove)="move($event)" (pointerup)="drag = null" (pointerleave)="drag = null">
      @if (filter() !== 'all' && !layout().matched) {
        <div class="smap-empty">No monitors are {{ filter() }} right now.</div>
      }
      <svg [attr.width]="layout().width * zoom()" [attr.height]="layout().height * zoom()"
        [attr.viewBox]="'0 0 ' + layout().width + ' ' + layout().height" role="img" aria-label="Status map">
        @for (l of layout().links; track $index) {
          <path [attr.d]="l.d" [class]="'smap-link ' + l.cls" />
          @if (l.cls === 'up') { <path [attr.d]="l.d" class="smap-flow" /> }
        }
        @for (n of layout().nodes; track n.key; let i = $index) {
          <g class="smap-node" [style.animation-delay.ms]="i * 40" [class.click]="!!n.m || !!n.g || !!n.sum" [class.dim]="n.dim" [attr.transform]="'translate(' + n.x + ',' + n.y + ')'" (click)="open(n)">
            <title>{{ n.sum ? n.sum.meta + ' - click to show each service' : n.m ? n.m.name + ' - ' + cls(n.m) + since(n.m) : n.g ? 'Project ' + n.g.name + ' - ' + n.g.meta : title() }}</title>
            @if (n.sum) {
              @if (top()) {
                <circle r="17" [class]="'halo ' + n.sum.cls" />
                @for (p of n.sum.parts; track p.cls) {
                  <circle r="15" transform="rotate(-90)" [class]="'sum-ring ' + p.cls"
                    [attr.stroke-dasharray]="(p.w * RC) / BAR + ' ' + RC" [attr.stroke-dashoffset]="(-p.x * RC) / BAR" />
                }
                <circle r="11" [class]="'core ' + n.sum.cls" />
                <text y="3.5" text-anchor="middle" class="sum-n">{{ n.sum.total }}</text>
                <text y="32" text-anchor="middle" class="name">{{ n.sum.label }}</text>
                <text y="43" text-anchor="middle" class="meta plain">{{ n.sum.meta }}</text>
                @for (p of n.sum.parts; track p.cls) { <rect [attr.x]="p.x - BAR / 2" y="48" [attr.width]="p.w" height="4" [class]="'sum-bar ' + p.cls" /> }
              } @else {
                <circle r="15" [class]="'halo ' + n.sum.cls" />
                <circle r="11" [class]="'core ' + n.sum.cls" />
                <text y="3.5" text-anchor="middle" class="sum-n">{{ n.sum.total }}</text>
                <text x="18" y="-4" class="name">{{ n.sum.label }}</text>
                <text x="18" y="9" class="meta plain">{{ n.sum.meta }}</text>
                @for (p of n.sum.parts; track p.cls) { <rect [attr.x]="18 + p.x" y="14" [attr.width]="p.w" height="4" [class]="'sum-bar ' + p.cls" /> }
              }
            } @else if (n.g) {
              <circle r="16" [class]="'halo ' + n.g.cls" />
              <rect x="-9" y="-9" width="18" height="18" rx="5" [class]="'core ' + n.g.cls" />
              @if (top()) {
                <text y="30" text-anchor="middle" class="name">{{ label(n.g.name) }}</text>
                <text y="43" text-anchor="middle" class="meta plain">{{ n.g.meta }}</text>
              } @else {
                <g [attr.transform]="n.rot ? 'rotate(' + n.rot + ')' : null" [attr.text-anchor]="n.flip ? 'end' : null">
                  <text [attr.x]="n.flip ? -18 : 18" [attr.y]="n.rot || n.flip ? -2 : -20" class="name">{{ label(n.g.name, GROUP_CHARS) }}</text>
                  <text [attr.x]="n.flip ? -18 : 18" [attr.y]="n.rot || n.flip ? 12 : -6" class="meta plain">{{ n.g.meta }}</text>
                </g>
              }
            } @else if (n.m) {
              <circle r="14" [class]="'halo ' + cls(n.m)" />
              <circle r="8" [class]="'core ' + cls(n.m)" />
              @if (top()) {
                <text y="28" text-anchor="middle" class="name">{{ label(n.m.name) }}</text>
                <text y="41" text-anchor="middle" class="meta">{{ cls(n.m) }}{{ since(n.m) }}</text>
              } @else {
                <g [attr.transform]="n.rot ? 'rotate(' + n.rot + ')' : null" [attr.text-anchor]="n.flip ? 'end' : null">
                  <text [attr.x]="n.flip ? -16 : 16" y="-2" class="name">{{ label(n.m.name) }}</text>
                  <text [attr.x]="n.flip ? -16 : 16" y="12" class="meta">{{ cls(n.m) }}{{ since(n.m) }}</text>
                </g>
              }
            } @else {
              <circle r="15" class="root" />
              <path d="M-6 -5h12M-6 0h12M-6 5h12" class="root-ico" />
              <text x="0" [attr.y]="top() ? -22 : 34" text-anchor="middle" class="name root-name">{{ title() }}</text>
            }
          </g>
        }
      </svg>
    </div>
  `,
})
export class StatusMapComponent {
  monitors = input.required<Monitor[]>();
  // Status key from the dashboard ('all', 'up', 'down', 'blocked', ...)
  filter = input('all');
  title = input('All monitors');
  /** When set, monitors are grouped under their project */
  projects = input<Project[]>([]);
  pickProject = output<number>();
  private router = inject(Router);
  private host = inject(ElementRef<HTMLElement>);
  @ViewChild('box') private box?: ElementRef<HTMLDivElement>;

  readonly ZOOM_MIN = ZOOM_MIN;
  readonly ZOOM_MAX = ZOOM_MAX;
  readonly round = Math.round;
  readonly BAR = BAR;
  readonly GROUP_CHARS = GROUP_CHARS;
  readonly RC = 2 * Math.PI * 15;
  readonly styles = [{ id: 'tree' as MapStyle, label: 'Tree' }, { id: 'top' as MapStyle, label: 'Tree (top down)' }, { id: 'circle' as MapStyle, label: 'Circle' }];
  style = signal<MapStyle>(this.styles.find((s) => s.id === localStorage.getItem(MAP_STYLE_KEY))?.id ?? 'tree');
  top = computed(() => this.style() === 'top');
  zoom = signal(1);
  full = signal(false);
  drag: { x: number; y: number; left: number; top: number } | null = null;
  dragging = false;
  private moved = false;
  private fittedSize = '';
  showAll = signal(false);
  private opened = signal(new Set<number>());
  expanded = computed(() => this.showAll() || this.opened().size > 0);
  grouped = computed(() => this.expanded() || !!this.layout().grouped);
  private store = inject(MonitorStore);

  constructor() {
    effect(() => {
      if (this.store.homes()) untracked(() => this.collapse());
    });
    // Fit when the map first shows or its size changes, not on every refresh
    effect(() => {
      const { width, height } = this.layout();
      const size = `${this.style()}:${width}x${height}`;
      if (size !== this.fittedSize) setTimeout(() => this.fit(this.style() !== 'circle'));
      this.fittedSize = size;
    });
  }

  toggleAll(): void {
    if (this.expanded()) this.collapse();
    else this.showAll.set(true);
  }

  private collapse(): void {
    this.showAll.set(false);
    this.opened.set(new Set());
  }

  private byId = computed(() => new Map(this.monitors().map((m) => [m.id, m])));

  layout = computed(() => {
    const ids = this.byId();
    const f = this.filter();
    // Matching monitors plus their ancestors (shown dimmed) so the tree keeps its shape
    const hits = new Set(this.monitors().filter((m) => f === 'all' || this.cls(m) === f).map((m) => m.id));
    const keep = new Set(hits);
    for (const id of hits) {
      let p = ids.get(id)?.parent_id ?? null;
      while (p !== null && ids.has(p) && !keep.has(p)) {
        keep.add(p);
        p = ids.get(p)!.parent_id;
      }
    }
    if (this.style() === 'circle') return this.circle(hits);
    const list = this.monitors().filter((m) => keep.has(m.id));
    const kids = new Map<number | null, Monitor[]>();
    for (const m of list) {
      const p = m.parent_id !== null && keep.has(m.parent_id) && m.parent_id !== m.id ? m.parent_id : null;
      kids.set(p, [...(kids.get(p) ?? []), m]);
    }
    for (const arr of kids.values()) arr.sort((a, b) => a.name.localeCompare(b.name));

    let row = 0;
    let maxDepth = 0;
    let maxX = 0;
    const seen = new Set<number>();
    const place = (node: MapNode) => {
      maxDepth = Math.max(maxDepth, node.depth);
      node.y = node.kids.length
        ? (node.kids[0].y + node.kids[node.kids.length - 1].y) / 2
        : PAD + row++ * ROW;
      return node;
    };
    const leaf = (m: Monitor) => !(kids.get(m.id) ?? []).some((c) => !seen.has(c.id));
    // Many services without dependents sit side by side in columns, so the map grows wide instead of tall
    const columns = (ms: Monitor[], depth: number): MapNode[] => {
      const cols = Math.ceil(ms.length / WRAP);
      const rows = Math.ceil(ms.length / cols);
      maxDepth = Math.max(maxDepth, depth);
      const out = ms.map((m, i) => {
        seen.add(m.id);
        const x = X0 + depth * COL + Math.floor(i / rows) * COLW;
        maxX = Math.max(maxX, x);
        return { key: 'm' + m.id, m, g: null, depth, dim: !hits.has(m.id), x, y: PAD + (row + (i % rows)) * ROW, kids: [], bus: x - 22 };
      });
      row += rows;
      return out;
    };
    const children = (ms: Monitor[], depth: number): MapNode[] => {
      const todo = ms.filter((c) => !seen.has(c.id));
      return todo.length > WRAP && todo.every(leaf) ? columns(todo, depth) : todo.map((c) => build(c, depth));
    };
    const build = (m: Monitor, depth: number): MapNode => {
      seen.add(m.id);
      const node: MapNode = { key: 'm' + m.id, m, g: null, depth, dim: !hits.has(m.id), x: X0 + depth * COL, y: 0, kids: [] };
      node.kids = children(kids.get(m.id) ?? [], depth + 1);
      return place(node);
    };
    const top = kids.get(null) ?? [];
    const root: MapNode = { key: 'root', m: null, g: null, depth: 0, dim: false, x: X0, y: 0, kids: [] };
    let grouped = false;
    if (this.projects().length) {
      // One node per project, colored by its worst service; problems first
      const groups = this.projects()
        .map((p) => ({ p, all: this.monitors().filter((m) => (m.project_id ?? 0) === p.id) }))
        .filter((x) => x.all.length)
        .map((x) => ({ ...x, g: this.group(x.p, x.all) }))
        .sort((a, b) => (RANK[a.g.cls] ?? 9) - (RANK[b.g.cls] ?? 9) || a.p.name.localeCompare(b.p.name));
      for (const { p, all, g } of groups) {
        const items = top.filter((m) => (m.project_id ?? 0) === p.id);
        if (!items.length) continue;
        const node: MapNode = { key: 'p' + p.id, m: null, g, depth: 1, dim: !all.some((m) => hits.has(m.id)),
          x: X0 + COL, y: 0, kids: [] };
        const inProject = list.filter((m) => (m.project_id ?? 0) === p.id);
        if (inProject.length > GROUP_OVER && !this.showAll() && !this.opened().has(g.id)) {
          grouped = true;
          inProject.forEach((m) => seen.add(m.id));
          // Problems stay visible on their own (top down: one icon for everything); healthy services become one node
          const bad = this.top() ? [] : inProject.filter((m) => BAD.has(this.cls(m)));
          const rest = inProject.filter((m) => !bad.includes(m));
          node.kids = bad.length > WRAP ? columns(bad, 2)
            : bad.map((m) => place({ key: 'm' + m.id, m, g: null, depth: 2, dim: !hits.has(m.id), x: X0 + 2 * COL, y: 0, kids: [] }));
          if (rest.length) {
            node.kids.push(place({ key: 's' + p.id, m: null, g: null, depth: 2, dim: !rest.some((m) => hits.has(m.id)),
              x: X0 + 2 * COL, y: 0, kids: [], sum: this.summary(g.id, rest, bad.length > 0) }));
          }
        } else node.kids = children(items, 2);
        root.kids.push(place(node));
      }
      root.kids.push(...top.filter((m) => !seen.has(m.id)).map((m) => build(m, 1)));
    } else {
      root.kids = children(top, 1);
    }
    place(root);

    const nodes: MapNode[] = [];
    const edges: [MapNode, MapNode][] = [];
    const walk = (n: MapNode) => {
      nodes.push(n);
      for (const k of n.kids) {
        edges.push([n, k]);
        walk(k);
      }
    };
    walk(root);
    // Top down swaps the axes: depth goes down, siblings go across
    const vert = this.top();
    // Each column is as wide as its longest name, so long project names are not cut or covered by the links
    const need: number[] = [];
    const textW = new Map<MapNode, number>();
    if (!vert) {
      for (const n of nodes) {
        const text = n.g ? this.label(n.g.name, GROUP_CHARS) : n.m ? this.label(n.m.name) : n.sum ? n.sum.label : '';
        textW.set(n, 24 + Math.max(text.length, n.g?.meta?.length ?? 0) * CHAR_W);
        need[n.depth] = Math.max(need[n.depth] ?? 0, 24 + text.length * CHAR_W);
      }
      let shift = 0;
      const at: number[] = [];
      for (let d = 0; d < need.length; d++) {
        at[d] = shift;
        shift += Math.max(0, (need[d] ?? 0) + 60 - COL);
      }
      for (const n of nodes) {
        n.x += at[n.depth] ?? 0;
        if (n.bus !== undefined) n.bus += at[n.depth] ?? 0;
      }
    }
    // Project names sit above a straight run of the link; the link bends only after the name ends
    const out = (n: MapNode) => (n.g && !n.flip && !n.rot ? n.x + (textW.get(n) ?? 0) : n.x);
    const pt = (x: number, y: number) => (vert ? `${PAD + (y - PAD) * SX + LABEL / 2} ${PAD + 24 + (x - X0) * SY}` : `${x} ${y}`);
    const linkCls = (k: MapNode) => (k.sum ? k.sum.cls : k.g ? k.g.cls : this.cls(k.m!));
    const worst = (ks: MapNode[]) => ks.map(linkCls).reduce((w, c) => ((ORDER[c] ?? 9) < (ORDER[w] ?? 9) ? c : w));
    const links: { d: string; cls: string }[] = [];
    const buses = new Map<string, { n: MapNode; ks: MapNode[] }>();
    for (const [n, k] of edges) {
      if (k.bus !== undefined) {
        const b = buses.get(n.key) ?? { n, ks: [] };
        b.ks.push(k);
        buses.set(n.key, b);
        continue;
      }
      const sx = out(n);
      const mx = (sx + k.x) / 2;
      links.push({ d: `M${pt(n.x, n.y)}L${pt(sx, n.y)}C${pt(mx, n.y)},${pt(mx, k.y)},${pt(k.x, k.y)}`, cls: linkCls(k) });
    }
    // Columns hang off one line above them: parent -> header line -> one trunk per column -> short stub per service
    for (const { n, ks } of buses.values()) {
      const head = ks[0].y - ROW / 2;
      const trunks = [...new Set(ks.map((k) => k.bus!))];
      const sx = out(n);
      const mx = (sx + trunks[0]) / 2;
      links.push({ d: `M${pt(n.x, n.y)}L${pt(sx, n.y)}C${pt(mx, n.y)},${pt(mx, head)},${pt(trunks[0], head)}L${pt(trunks[trunks.length - 1], head)}`, cls: worst(ks) });
      for (const t of trunks) {
        const col = ks.filter((k) => k.bus === t);
        links.push({ d: `M${pt(t, head)}L${pt(t, col[col.length - 1].y)}`, cls: worst(col) });
        for (const k of col) links.push({ d: `M${pt(t, k.y)}L${pt(k.x, k.y)}`, cls: linkCls(k) });
      }
    }
    const deep = Math.max(X0 + maxDepth * COL, maxX);
    const rows = Math.max(row, 1);
    if (vert) {
      for (const n of nodes) [n.x, n.y] = pt(n.x, n.y).split(' ').map(Number);
      return { nodes, links, matched: hits.size, grouped, width: rows * ROW * SX + LABEL, height: PAD + 24 + (deep - X0) * SY + 70 };
    }
    return { nodes, links, matched: hits.size, grouped, width: Math.max(...nodes.map((n) => n.x + Math.max(LABEL, (need[n.depth] ?? 0) + 10))),
      height: rows * ROW + PAD + 10 };
  });

  /** One node for many services: count, status mix as text and as a small bar */
  private summary(pid: number, list: Monitor[], more: boolean): Summary {
    const counts = new Map<string, number>();
    for (const m of list) counts.set(this.cls(m), (counts.get(this.cls(m)) ?? 0) + 1);
    const order = [...counts.entries()].sort((a, b) => (ORDER[a[0]] ?? 9) - (ORDER[b[0]] ?? 9));
    let x = 0;
    const parts = order.map(([cls, n]) => {
      const w = (n / list.length) * BAR;
      const part = { cls, x, w: Math.max(w - 1, 1) };
      x += w;
      return part;
    });
    return {
      pid, total: list.length, cls: order[0][0], parts,
      label: `${more ? 'Other ' : ''}${list.length} services`,
      meta: order.map(([cls, n]) => `${n} ${cls}`).join(' · '),
    };
  }

  /** Every matching service on one ring around the center, problems first */
  private circle(hits: Set<number>) {
    const list = this.monitors()
      .filter((m) => hits.has(m.id))
      .sort((a, b) => (RANK[this.cls(a)] ?? 9) - (RANK[this.cls(b)] ?? 9) || a.name.localeCompare(b.name));
    // Few services: a wider ring with level labels; many: labels point outward so they do not overlap
    const level = list.length <= 12;
    const r = Math.max(RING, (list.length * (level ? 140 : SLOT)) / (2 * Math.PI));
    const c = r + LABEL;
    const nodes: MapNode[] = [{ key: 'root', m: null, g: null, depth: 0, dim: false, x: c, y: c, kids: [] }];
    const links = [{ d: `M${c - r} ${c}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`, cls: 'ring' }];
    list.forEach((m, i) => {
      const a = (i / list.length) * 2 * Math.PI - Math.PI / 2;
      const flip = Math.cos(a) < -1e-6;
      const x = c + r * Math.cos(a);
      const y = c + r * Math.sin(a);
      nodes.push({ key: 'm' + m.id, m, g: null, depth: 1, dim: false, x, y, kids: [], flip, rot: level ? 0 : (a * 180) / Math.PI + (flip ? 180 : 0) });
      links.push({ d: `M${c} ${c}L${x} ${y}`, cls: this.cls(m) });
    });
    return { nodes, links, matched: hits.size, grouped: false, width: 2 * c, height: 2 * c };
  }

  setStyle(v: MapStyle | null): void {
    const s = v ?? 'tree';
    this.style.set(s);
    localStorage.setItem(MAP_STYLE_KEY, s);
  }

  setZoom(z: number, anchor?: { x: number; y: number }): void {
    const el = this.box?.nativeElement;
    const old = this.zoom();
    const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
    if (!el || next === old) return;
    // Keep the point under the cursor (or the center) in place
    const ax = anchor?.x ?? el.clientWidth / 2;
    const ay = anchor?.y ?? el.clientHeight / 2;
    const cx = (el.scrollLeft + ax) / old;
    const cy = (el.scrollTop + ay) / old;
    this.zoom.set(next);
    setTimeout(() => el.scrollTo(cx * next - ax, cy * next - ay));
  }

  zoomBy(f: number): void {
    this.setZoom(this.zoom() * f);
  }

  /** readable: automatic fit stops at a zoom where names can still be read, then the map scrolls */
  fit(readable = false): void {
    const el = this.box?.nativeElement;
    if (!el) return;
    const { width, height } = this.layout();
    // The box shrinks with the map, so fit to its maximum height rather than its current one
    const max = parseFloat(getComputedStyle(el).maxHeight) || 520;
    const h = this.full() ? el.clientHeight : Math.max(el.clientHeight, max - 4);
    const z = Math.min(this.full() ? 2 : 1, Math.max(readable ? 0.6 : ZOOM_MIN, Math.min((el.clientWidth - 4) / width, (h - 4) / height)));
    this.zoom.set(z);
    setTimeout(() => el.scrollTo(0, 0));
  }

  wheel(e: WheelEvent): void {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const r = this.box!.nativeElement.getBoundingClientRect();
    this.setZoom(this.zoom() * (e.deltaY < 0 ? 1.15 : 1 / 1.15), { x: e.clientX - r.left, y: e.clientY - r.top });
  }

  down(e: PointerEvent): void {
    if (e.button !== 0 || e.pointerType === 'touch') return;
    const el = this.box!.nativeElement;
    this.drag = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop };
    this.moved = false;
    this.dragging = false;
  }

  move(e: PointerEvent): void {
    if (!this.drag) return;
    const dx = e.clientX - this.drag.x;
    const dy = e.clientY - this.drag.y;
    if (!this.moved && Math.abs(dx) + Math.abs(dy) < 5) return;
    this.moved = this.dragging = true;
    this.box!.nativeElement.scrollTo(this.drag.left - dx, this.drag.top - dy);
  }

  toggleFull(): void {
    if (document.fullscreenElement) document.exitFullscreen();
    else this.host.nativeElement.requestFullscreen?.();
  }

  onFullscreen(): void {
    this.full.set(document.fullscreenElement === this.host.nativeElement);
    this.dragging = false;
    setTimeout(() => this.fit(), 50);
  }

  cls(m: Monitor): string {
    if (m.status === 'down' && m.parent_id !== null && this.byId().get(m.parent_id)?.status === 'down') return 'blocked';
    return m.status;
  }

  /** Worst status of the project's services; "Up · 5d" = all services up for that long */
  private group(p: Project, all: Monitor[]): Group {
    const live = all.filter((m) => m.status !== 'paused');
    const down = live.filter((m) => m.status === 'down');
    const degraded = live.filter((m) => m.status === 'degraded');
    const cls = down.length ? 'down' : degraded.length ? 'degraded' : live.some((m) => m.status === 'up') ? 'up' : live.length ? live[0].status : 'paused';
    const times = (list: Monitor[]) => list.map((m) => m.status_since).filter((t): t is string => !!t).sort();
    let meta: string;
    if (cls === 'up') {
      const t = times(live).pop();
      meta = `${live.length} up${t ? ' · ' + short(t) : ''}`;
    } else if (down.length || degraded.length) {
      const bad = down.length ? down : degraded;
      const t = times(bad)[0];
      meta = `${bad.length} of ${live.length} ${cls}${t ? ' · ' + short(t) : ''}`;
    } else {
      meta = cls.charAt(0).toUpperCase() + cls.slice(1);
    }
    return { id: p.id!, name: p.name, cls, meta };
  }

  since(m: Monitor): string {
    return m.status_since ? ` · ${short(m.status_since)}` : '';
  }

  label(name: string, max = 22): string {
    return name.length > max ? name.slice(0, max - 1) + '…' : name;
  }

  open(n: MapNode): void {
    if (this.moved) return;
    if (n.m) this.router.navigate(['/monitors', n.m.id]);
    else if (n.sum) this.opened.update((s) => new Set(s).add(n.sum!.pid));
    else if (n.g) this.pickProject.emit(n.g.id);
  }
}
