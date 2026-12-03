import { Component, ElementRef, computed, inject } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { AuthService } from '../core/auth.service';
import { IconComponent } from '../shared/icon.component';

// who: admin = admins of the tenant, manage = admins and the super admin on master,
// project = admins and project admins, super = the super admin on master, any = everyone
export const SETTINGS_SECTIONS: { path: string; label: string; icon: string; who: 'admin' | 'manage' | 'project' | 'super' | 'any' }[] = [
  { path: 'general', label: 'General', icon: 'sliders', who: 'any' },
  { path: 'tenants', label: 'Tenants', icon: 'globe', who: 'super' },
  { path: 'notices', label: 'Platform notices', icon: 'bell', who: 'super' },
  { path: 'notifications', label: 'Notifications', icon: 'bell', who: 'manage' },
  { path: 'projects', label: 'Projects', icon: 'folder', who: 'project' },
  { path: 'users', label: 'Users', icon: 'users', who: 'admin' },
  { path: 'features', label: 'Features', icon: 'check-circle', who: 'admin' },
  { path: 'locations', label: 'Private locations', icon: 'network', who: 'admin' },
  { path: 'security', label: 'Security', icon: 'shield', who: 'any' },
  { path: 'audit', label: 'Audit log', icon: 'history', who: 'manage' },
  { path: 'backup', label: 'Backup', icon: 'database', who: 'manage' },
  { path: 'about', label: 'About', icon: 'info', who: 'any' },
];

@Component({
  selector: 'app-settings',
  standalone: true,
  imports: [RouterOutlet, RouterLink, RouterLinkActive, IconComponent],
  template: `
    <div class="page-head"><div><h1>Settings</h1></div></div>
    <div class="settings-layout card">
      <nav class="settings-nav">
        @for (s of sections(); track s.path) {
          <a [routerLink]="s.path" routerLinkActive="active"><app-icon [name]="s.icon" [size]="16" /> {{ s.label }}</a>
        }
      </nav>
      <div class="settings-body"><router-outlet (activate)="showActive()" /></div>
    </div>
  `,
})
export class SettingsComponent {
  private auth = inject(AuthService);
  sections = computed(() => {
    const a = this.auth;
    const can = { any: true, super: a.onMaster(), admin: a.isAdmin(), manage: a.canManage(),
                  project: a.isAdmin() || a.adminProjects().length > 0 };
    return SETTINGS_SECTIONS.filter((s) => can[s.who]);
  });
  private host = inject(ElementRef<HTMLElement>);

  // On phones the tabs scroll sideways; bring the open one into view
  showActive(): void {
    setTimeout(() => {
      const nav = this.host.nativeElement.querySelector('.settings-nav') as HTMLElement | null;
      const a = nav?.querySelector('a.active') as HTMLElement | null;
      if (nav && a) nav.scrollLeft = a.offsetLeft - (nav.clientWidth - a.offsetWidth) / 2;
    });
  }
}
