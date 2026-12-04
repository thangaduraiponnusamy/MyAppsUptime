export type MonitorStatus = 'up' | 'down' | 'degraded' | 'maintenance' | 'paused' | 'pending';
export type MonitorType = 'http' | 'keyword' | 'json' | 'security' | 'tcp' | 'ping' | 'dns' | 'ssl' | 'push' | 'docker' | 'image' | 'file';
export type ChannelType = 'webhook' | 'slack' | 'teams' | 'telegram' | 'discord' | 'googlechat' | 'ntfy' | 'email';

export const MONITOR_TYPES: { value: MonitorType; label: string }[] = [
  { value: 'http', label: 'HTTP(S)' },
  { value: 'keyword', label: 'HTTP(S) - Keyword' },
  { value: 'json', label: 'HTTP(S) - JSON assertion' },
  { value: 'security', label: 'Security headers' },
  { value: 'tcp', label: 'TCP Port' },
  { value: 'ping', label: 'Ping (ICMP)' },
  { value: 'dns', label: 'DNS' },
  { value: 'ssl', label: 'SSL Certificate' },
  { value: 'push', label: 'Push / Cron heartbeat' },
  { value: 'docker', label: 'Docker container' },
  { value: 'image', label: 'Container image - new version' },
  { value: 'file', label: 'File on a server - changed' },
];
export const WATCH_TYPES: MonitorType[] = ['image', 'file'];

export interface MonitorInput {
  name: string;
  type: MonitorType;
  target: string;
  port: number | null;
  keyword: string | null;
  json_path: string | null;
  json_expected: string | null;
  method: 'GET' | 'HEAD' | 'POST';
  expected_status: string;
  interval_sec: number;
  timeout_sec: number;
  retries: number;
  down_after: number | null;
  latency_threshold_ms: number | null;
  ssl_expiry_warn_days: number;
  sla_target: number;
  anomaly_detection: boolean;
  notify_repeat_min: number | null;
  parent_id: number | null;
  project_id: number | null;
  probe_id: number | null;
  min_grade: 'A' | 'B' | 'C' | 'D';
  tags: string[];
  badge_enabled?: boolean | null;
  watch_user?: string | null;
  watch_password?: string | null; // empty keeps the saved one
  machine_id?: number | null;
  notify_changes?: boolean;
}
export interface Timings {
  dns?: number;
  connect?: number;
  tls?: number;
  ttfb?: number;
  download?: number;
  total: number;
}

export interface SecurityFindings {
  grade: string;
  tls: { version: string; cipher: string; days_left: number | null } | null;
  checks: { name: string; ok: boolean; detail: string; critical: boolean }[];
}

export interface Monitor extends MonitorInput {
  id: number;
  active: boolean;
  status: MonitorStatus;
  push_token: string | null;
  badge_token?: string | null;
  snoozed_until?: string | null;
  last_checked: string | null;
  last_push_at: string | null;
  last_latency_ms: number | null;
  last_message: string | null;
  ssl_expires_at: string | null;
  domain_expires_at: string | null;
  fail_count: number;
  probe_name: string | null;
  created_at: string;
  uptime_24h: number | null;
  status_since: string | null;
  recent: MonitorStatus[];
  recent_latency: (number | null)[];
  last_timings: Timings | null;
  security_findings: SecurityFindings | null;
  watch_value?: string | null;
  watch_seen?: string | null;
  watch_changed_at?: string | null;
  watch_secret_set?: boolean;
  watch_behind?: boolean;
}

export interface Probe {
  id: number;
  name: string;
  online: boolean;
  version: string | null;
  last_ip: string | null;
  last_seen_at: string | null;
  online_since: string | null;
  created_at: string;
  monitors: number;
  token?: string;
}

export interface Heartbeat {
  status: MonitorStatus;
  latency_ms: number | null;
  message: string | null;
  timings?: Timings | null;
  created_at: string;
}

export interface Stats {
  uptime_24h: number | null;
  uptime_7d: number | null;
  uptime_30d: number | null;
  avg_latency_ms: number | null;
  p95_latency_ms: number | null;
  incidents_30d: number;
  mttr_min: number | null;
  sla_target: number;
  error_budget_min: number;
  downtime_30d_min: number;
  budget_remaining_pct: number;
}

export interface Incident {
  id: number;
  monitor_id: number;
  monitor_name: string | null;
  cause: string | null;
  started_at: string;
  resolved_at: string | null;
  acknowledged_at: string | null;
  acknowledged_by: string | null;
  note: string | null;
  public_note: string | null;
  acks?: { by: string; note: string | null; created_at: string }[];
}

export interface AlertEvent {
  id: number;
  monitor_id: number | null;
  name: string;
  status: string;
  message: string;
  sent_to: string[] | null;
  recipients?: { channel: string; to: string; error: string }[] | null;
  errors: string;
  created_at: string;
}

export interface Channel {
  id?: number;
  name: string;
  type: ChannelType;
  url: string;
  recipients: string[];
  tags: string[];
  project_ids: number[];
  active: boolean;
}

export type Role = 'superadmin' | 'admin' | 'contributor' | 'reader';
export const ROLE_LABEL: Record<string, string> = {
  superadmin: 'Super admin', admin: 'Admin', contributor: 'Contributor', reader: 'Reader',
};

/** Features an admin can share with readers, contributors or single users. */
export type FeatureKey = 'maintenance' | 'status_pages' | 'automation';
export const FEATURES: { key: FeatureKey; label: string; hint: string }[] = [
  { key: 'maintenance', label: 'Maintenance', hint: 'Plan maintenance for their services' },
  { key: 'status_pages', label: 'Status pages', hint: 'Public pages for their services' },
  { key: 'automation', label: 'Automation', hint: 'Jobs of their projects, on servers shared with them' },
];
export type FeatureSettings = Record<FeatureKey, { roles: ('reader' | 'contributor')[]; users: number[] }>;

export interface Me {
  id: number;
  username: string;
  name: string;
  email: string | null;
  email_verified?: boolean;
  role: Role;
  must_change_password: boolean;
  refresh_sec: number;
  tenant: string;
  tenant_name: string;
  /** Tenant being worked on; differs from tenant while the super admin has a tenant open. */
  active_tenant: string;
  active_tenant_name: string;
  /** Super admin may open tenants (set on the Tenants page). */
  open_tenants: boolean;
  alert_channels: number[] | null;
  alert_options: { id: number; name: string }[];
  features: FeatureKey[];
  edit_project_ids: number[] | null;
  admin_project_ids: number[];
}

export type NoticeSeverity = 'info' | 'warning' | 'critical';

/** Platform notice from the super admin, shown in the top bar of every tenant. */
export interface Notice {
  id?: number;
  message: string;
  severity: NoticeSeverity;
  starts_at: string | null;
  ends_at: string | null;
  active: boolean;
  created_by?: string;
  created_at?: string;
  live?: boolean;
}

export interface UserName {
  id: number;
  username: string;
  name: string;
  role: Role;
}

// "Email" in a user's alert channels; other values are channel ids
export const ALERT_EMAIL = -1;

export interface Tenant {
  slug: string;
  name: string;
  active: boolean;
  is_default: boolean;
  created_at: string;
  /** Built-in sign-in user of the tenant (user name = tenant ID). */
  login: string;
  admins: string[];
  users: number;
  teams: number;
  monitors: number;
  down: number;
  db_file: string;
  db_size_kb: number;
}

export interface TenantCreate {
  slug: string;
  name: string;
  admin_email: string | null;
  admin_password: string;
}

export interface User {
  id?: number;
  /** Unique across all tenants; a recreated user name gets a new one. */
  uid?: string | null;
  username: string;
  name: string;
  email: string | null;
  role: Role;
  active: boolean;
  password?: string | null;
  must_change_password?: boolean;
  last_login_at?: string | null;
  created_at?: string;
  project_ids?: number[];
  monitor_ids?: number[];
  alert_channels?: number[] | null;
  builtin?: boolean;
}

export interface AuditEvent {
  id: number;
  username: string;
  action: string;
  kind: string;
  target: string;
  detail: string;
  ip: string;
  tenant?: string;
  user_agent?: string;
  object_id?: string;
  changes?: string;
  created_at: string;
}

export interface AuditFilter {
  q?: string;
  action?: string;
  kind?: string;
  username?: string;
  since?: string;
  until?: string;
}

export interface SessionInfo {
  id: string;
  device: string;
  ip: string;
  created_at: string | null;
  last_used_at: string | null;
  current: boolean;
}

export interface LoginEvent {
  id: number;
  username: string;
  ip: string;
  device: string;
  success: boolean;
  created_at: string;
}

export interface FailedLogin {
  id: number;
  username: string;
  tenant: string;
  tenant_name: string;
  ip: string;
  device: string;
  reason: string;
  created_at: string;
}

export interface LockedAccount {
  username: string;
  tenant: string;
  tenant_name: string;
  locked_until: string;
  reported: boolean;
}

export interface BlockedIp {
  ip: string;
  until: string;
  reason: string;
}

export interface TrustedNetwork {
  network: string;
  note: string;
}

export interface Project {
  id?: number;
  name: string;
  description: string | null;
  member_ids: number[];
  contributor_ids?: number[];
  admin_ids?: number[];
  email_members: boolean;
  channel_ids?: number[] | null;
  monitor_count?: number;
  down_count?: number;
}

export interface GeneralSettings {
  app_url: string;
  timezone: string;
  refresh_sec: number;
  retention_value: number;
  retention_unit: 'days' | 'months' | 'years';
  down_after_checks: number;
  expiry_warn_days: number[];
  domain_expiry: boolean;
  audit_keep_days: number;
  email_code_min: number;
}

/** Whole server (super admin): daily backup, DNS cache, monitor targets. */
export interface ServerSettings {
  backup_enabled: boolean;
  backup_keep_days: number;
  dns_cache: boolean;
  allow_private_targets: boolean;
  allowed_cidrs: string[];
  backup_dir?: string;
  backups?: { name: string; size_kb: number }[];
  env_fixed?: string[];
}

export interface Machine {
  id?: number;
  name: string;
  local: boolean;
  host: string;
  port: number;
  username: string;
  auth: 'password' | 'key';
  password?: string;
  private_key?: string;
  key_passphrase?: string;
  check_minutes: number;
  status?: 'up' | 'down' | 'pending';
  last_checked?: string | null;
  last_message?: string;
  host_key?: string;
  password_set?: boolean;
  private_key_set?: boolean;
  key_passphrase_set?: boolean;
  project_ids?: number[];
}

export interface VmJobRun {
  id: number;
  job_id: number;
  trigger: 'manual' | 'schedule';
  status: 'running' | 'ok' | 'failed';
  started_at: string;
  finished_at: string | null;
  summary: string;
  output?: string;
}

export interface VmJob {
  id?: number;
  name: string;
  kind: 'command' | 'backup';
  project_id?: number | null;
  enabled: boolean;
  schedule: string;
  timeout_sec: number;
  alert: boolean;
  machine_ids: number[];
  steps: string[];
  source: 'paths' | 'app';
  source_id: number | null;
  paths: string[];
  dest_id: number | null;
  dest_dir: string;
  keep: number;
  archive: 'tar.gz' | 'tar' | 'zip' | 'folder';
  status?: 'ok' | 'failed' | 'running' | 'pending';
  last_run?: string | null;
  next_run?: string | null;
  running?: boolean;
  last?: VmJobRun | null;
}

export interface DatabaseInfo {
  size_kb: number;
  heartbeats: number;
  incidents: number;
}

export interface AdminDefaults {
  app_url: string;
  timezone: string;
  smtp: boolean;
}

export interface SmtpSettings {
  host: string;
  port: number;
  security: 'starttls' | 'ssl' | 'none';
  username: string;
  password?: string | null;
  from_addr: string;
  has_password?: boolean;
}

export interface Maintenance {
  id?: number;
  title: string;
  monitor_ids: number[];
  starts_at: string;
  ends_at: string;
}

export interface StatusPage {
  id?: number;
  slug: string;
  title: string;
  description: string | null;
  monitor_ids: number[];
  domain: string | null;
  logo: string | null;
}

export interface PublicStatus {
  title: string;
  description: string | null;
  logo: string | null;
  overall: MonitorStatus;
  monitors: { id: number; name: string; status: MonitorStatus; uptime_30d: number | null; bars: MonitorStatus[]; times: string[] }[];
  incidents: { monitor_name: string; started_at: string; resolved_at: string | null; note: string | null }[];
}

export interface Summary {
  total: number;
  up: number;
  down: number;
  degraded: number;
  paused: number;
  maintenance: number;
  open_incidents: number;
  unacknowledged: number;
  ssl_expiring_soon: number;
  avg_uptime_24h: number | null;
  avg_latency_ms: number | null;
}

export interface DashboardData {
  series: { at: string; avg_latency_ms: number | null; uptime: number | null; checks: number }[];
  incidents: Incident[];
  uptime: number | null;
  avg_latency_ms: number | null;
  checks: number;
  incident_count: number;
}

export interface ExportData {
  app: string;
  version: number;
  monitors: (MonitorInput & { id: number })[];
  channels: Channel[];
  projects?: (Project & { id: number })[];
}
