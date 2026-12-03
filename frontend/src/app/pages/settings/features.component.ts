import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService, errorText } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import { FEATURES, FeatureKey, FeatureSettings, User } from '../../core/models';
import { MultiSelectComponent, Option } from '../../shared/multi-select.component';

type Group = 'reader' | 'contributor';

@Component({
  selector: 'app-settings-features',
  standalone: true,
  imports: [FormsModule, MultiSelectComponent],
  template: `
    <h2 class="s-title">Features</h2>
    <p class="muted">Share a feature with all readers, all contributors, or single users. Admins always have every feature.
      Readers only view. Contributors change things for the services of their projects.</p>

    <section class="s-section">
      @if (rules(); as r) {
        <table>
          <thead><tr><th>Feature</th><th>Admins</th><th>Readers</th><th>Contributors</th><th>Single users</th></tr></thead>
          <tbody>
            @for (f of shown(); track f.key) {
              <tr>
                <td><b>{{ f.label }}</b><div class="muted small">{{ f.hint }}</div></td>
                <td><label class="inline muted" title="Admins always have every feature"><input type="checkbox" checked disabled /> Always</label></td>
                @for (g of groups; track g) {
                  <td><label class="inline"><input type="checkbox" [checked]="r[f.key].roles.includes(g)"
                    (change)="toggle(f.key, g, $any($event.target).checked)" [attr.aria-label]="f.label + ' for ' + g" /> On</label></td>
                }
                <td style="min-width: 220px">
                  <app-multi-select [options]="userItems()" [picked]="picked()[f.key]" (pickedChange)="setUsers(f.key, $event)"
                    placeholder="Nobody" empty="No readers or contributors yet." />
                </td>
              </tr>
            }
          </tbody>
        </table>
        @if (error()) { <p class="error">{{ error() }}</p> }
        @if (saved()) { <p class="muted">Saved.</p> }
        <div class="row"><button class="btn primary" (click)="save()">Save</button></div>
      }
    </section>
  `,
})
export class FeatureSettingsComponent {
  private api = inject(ApiService);
  private auth = inject(AuthService);
  readonly groups: Group[] = ['reader', 'contributor'];
  rules = signal<FeatureSettings | null>(null);
  users = signal<User[]>([]);
  error = signal('');
  saved = signal(false);
  // Jobs live in the admin tenant, so Automation is only offered there
  shown = computed(() => FEATURES.filter((f) => f.key !== 'automation' || this.auth.user()?.active_tenant === 'admin'));
  userItems = computed<Option[]>(() => this.users()
    .filter((u) => u.role === 'reader' || u.role === 'contributor')
    .map((u) => ({ id: u.id!, label: `${u.name || u.username} (${u.role === 'reader' ? 'Reader' : 'Contributor'})` })));

  constructor() {
    this.api.features().subscribe((r) => this.rules.set(r));
    this.api.users().subscribe((u) => this.users.set(u));
  }

  picked = computed(() => {
    const r = this.rules();
    return Object.fromEntries(FEATURES.map((f) => [f.key, new Set(r?.[f.key].users ?? [])])) as Record<FeatureKey, Set<number>>;
  });

  toggle(key: FeatureKey, group: Group, on: boolean): void {
    const r = structuredClone(this.rules()!);
    r[key].roles = on ? [...new Set([...r[key].roles, group])] : r[key].roles.filter((g) => g !== group);
    this.rules.set(r);
    this.saved.set(false);
  }

  setUsers(key: FeatureKey, ids: Set<number>): void {
    const r = structuredClone(this.rules()!);
    r[key].users = [...ids];
    this.rules.set(r);
    this.saved.set(false);
  }

  save(): void {
    this.error.set('');
    this.api.saveFeatures(this.rules()!).subscribe({
      next: (r) => {
        this.rules.set(r);
        this.saved.set(true);
        this.auth.reload();
      },
      error: (e) => this.error.set(errorText(e)),
    });
  }
}
