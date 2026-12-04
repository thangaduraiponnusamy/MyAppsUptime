import { Routes } from '@angular/router';
import { ShellComponent } from './shell.component';
import { adminGuard, authGuard, editGuard, featureGuard, manageGuard, projectGuard, superGuard, tenantGuard } from './core/auth.guard';
import { DashboardComponent } from './pages/dashboard.component';
import { ActivityComponent } from './pages/activity.component';
import { MonitorDetailComponent } from './pages/monitor-detail.component';
import { MonitorFormComponent } from './pages/monitor-form.component';
import { IncidentsComponent } from './pages/incidents.component';
import { MaintenanceComponent } from './pages/maintenance.component';
import { StatusPagesComponent } from './pages/status-pages.component';
import { SettingsComponent } from './pages/settings.component';
import { PublicStatusComponent } from './pages/public-status.component';
import { LoginComponent } from './pages/login.component';
import { SetPasswordComponent } from './pages/set-password.component';
import { GeneralSettingsComponent } from './pages/settings/general.component';
import { NotificationSettingsComponent } from './pages/settings/notifications.component';
import { ProjectSettingsComponent } from './pages/settings/projects.component';
import { UserSettingsComponent } from './pages/settings/users.component';
import { SecuritySettingsComponent } from './pages/settings/security.component';
import { AuditSettingsComponent } from './pages/settings/audit.component';
import { BackupSettingsComponent } from './pages/settings/backup.component';
import { AboutSettingsComponent } from './pages/settings/about.component';
import { TenantSettingsComponent } from './pages/settings/tenants.component';
import { LocationSettingsComponent } from './pages/settings/locations.component';
import { NoticeSettingsComponent } from './pages/settings/notices.component';
import { FeatureSettingsComponent } from './pages/settings/features.component';
import { VmsComponent } from './pages/vms.component';
import { UpdatesComponent } from './pages/updates.component';

export const routes: Routes = [
  { path: 'status/:slug', component: PublicStatusComponent },
  { path: 'login', component: LoginComponent, title: 'Sign in - MyAppsUptime' },
  { path: 'change-password', component: SetPasswordComponent, title: 'Change password - MyAppsUptime' },
  { path: 'reset-password', component: SetPasswordComponent, title: 'Reset password - MyAppsUptime' },
  {
    path: '',
    component: ShellComponent,
    canActivate: [authGuard],
    children: [
      { path: '', component: DashboardComponent, canActivate: [tenantGuard], title: 'Dashboard - MyAppsUptime' },
      { path: 'activity', component: ActivityComponent, canActivate: [tenantGuard], title: 'Alerts - MyAppsUptime' },
      { path: 'monitors/new', component: MonitorFormComponent, canActivate: [editGuard], title: 'New monitor - MyAppsUptime' },
      { path: 'monitors/:id', component: MonitorDetailComponent, canActivate: [tenantGuard], title: 'Monitor - MyAppsUptime' },
      { path: 'monitors/:id/edit', component: MonitorFormComponent, canActivate: [editGuard], title: 'Edit monitor - MyAppsUptime' },
      { path: 'incidents', component: IncidentsComponent, canActivate: [tenantGuard], title: 'Incidents - MyAppsUptime' },
      { path: 'updates', component: UpdatesComponent, canActivate: [tenantGuard], title: 'Updates - MyAppsUptime' },
      { path: 'maintenance', component: MaintenanceComponent, canActivate: [featureGuard('maintenance')], title: 'Maintenance - MyAppsUptime' },
      { path: 'notifications', redirectTo: 'settings/notifications' },
      { path: 'status-pages', component: StatusPagesComponent, canActivate: [featureGuard('status_pages')], title: 'Status pages - MyAppsUptime' },
      { path: 'automation', component: VmsComponent, canActivate: [manageGuard], data: { tab: 'machines' }, title: 'Servers - MyAppsUptime' },
      { path: 'automation/jobs', component: VmsComponent, canActivate: [featureGuard('automation')], data: { tab: 'jobs' }, title: 'Jobs - MyAppsUptime' },
      {
        path: 'settings',
        component: SettingsComponent,
        children: [
          { path: '', redirectTo: 'general', pathMatch: 'full' },
          { path: 'general', component: GeneralSettingsComponent, title: 'General settings - MyAppsUptime' },
          { path: 'notifications', component: NotificationSettingsComponent, canActivate: [manageGuard], title: 'Notifications - MyAppsUptime' },
          { path: 'teams', redirectTo: 'projects' },
          { path: 'projects', component: ProjectSettingsComponent, canActivate: [projectGuard], title: 'Projects - MyAppsUptime' },
          { path: 'users', component: UserSettingsComponent, canActivate: [adminGuard], title: 'Users - MyAppsUptime' },
          { path: 'features', component: FeatureSettingsComponent, canActivate: [adminGuard], title: 'Features - MyAppsUptime' },
          { path: 'locations', component: LocationSettingsComponent, canActivate: [adminGuard], title: 'Private locations - MyAppsUptime' },
          { path: 'tenants', component: TenantSettingsComponent, canActivate: [superGuard], title: 'Tenants - MyAppsUptime' },
          { path: 'notices', component: NoticeSettingsComponent, canActivate: [superGuard], title: 'Platform notices - MyAppsUptime' },
          { path: 'security', component: SecuritySettingsComponent, title: 'Security - MyAppsUptime' },
          { path: 'sign-in', redirectTo: 'security' },
          { path: 'audit', component: AuditSettingsComponent, canActivate: [manageGuard], title: 'Audit log - MyAppsUptime' },
          { path: 'backup', component: BackupSettingsComponent, canActivate: [manageGuard], title: 'Backup - MyAppsUptime' },
          { path: 'about', component: AboutSettingsComponent, title: 'About - MyAppsUptime' },
        ],
      },
    ],
  },
  { path: '**', redirectTo: '' },
];
