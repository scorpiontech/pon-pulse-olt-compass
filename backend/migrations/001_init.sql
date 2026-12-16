-- GTech OLT Manager — esquema inicial. Timestamps sempre em UTC (timestamptz).

create table users (
  id bigint generated always as identity primary key,
  username text not null unique check (username ~ '^[a-z0-9._-]{3,32}$'),
  password_hash text not null,
  role text not null check (role in ('viewer', 'operator', 'admin')),
  disabled_at timestamptz,
  created_at timestamptz not null default now()
);

create table sessions (
  token_hash bytea primary key,
  user_id bigint not null references users (id) on delete cascade,
  csrf_token text not null,
  ip text,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz
);
create index sessions_user_idx on sessions (user_id);

create table login_attempts (
  id bigint generated always as identity primary key,
  username text not null,
  ip text,
  success boolean not null,
  at timestamptz not null default now()
);
create index login_attempts_user_idx on login_attempts (username, at);
create index login_attempts_ip_idx on login_attempts (ip, at);

create table olts (
  id bigint generated always as identity primary key,
  name text not null unique,
  model text not null,
  firmware_reported text,
  hardware_revision text,
  cards jsonb not null default '[]',
  identified_at timestamptz
);

create table pon_ports (
  id bigint generated always as identity primary key,
  olt_id bigint not null references olts (id),
  number int not null,
  label text not null,
  name text not null,
  auth_mode text,
  -- inventory_at: última coleta completa e interpretada desta PON.
  inventory_at timestamptz,
  inventory_attempt_at timestamptz,
  inventory_error text,
  unique (olt_id, number)
);

create table uplinks (
  id bigint generated always as identity primary key,
  olt_id bigint not null references olts (id),
  name text not null,
  physical_port text not null,
  -- Nome/descrição da interface usado para localizar o ifIndex.
  if_match text not null,
  if_index int,
  if_descr text,
  speed_bps bigint,
  oper_status text check (oper_status in ('up', 'down')),
  status_at timestamptz,
  status_error text,
  unique (olt_id, name)
);

create table profiles (
  id bigint generated always as identity primary key,
  name text not null unique,
  created_at timestamptz not null default now()
);

create table profile_versions (
  profile_id bigint not null references profiles (id),
  version int not null,
  models text[] not null,
  auth_mode text not null,
  vlan_mode text not null,
  vlan int not null check (vlan between 1 and 4094),
  lan_port int not null,
  line_profile text,
  homologation text not null default 'pending' check (homologation in ('approved', 'pending')),
  homologation_note text not null default '',
  thresholds jsonb not null,
  note text not null default '',
  created_at timestamptz not null default now(),
  primary key (profile_id, version)
);

create table onus (
  id bigint generated always as identity primary key,
  olt_id bigint not null references olts (id),
  serial text not null,
  model text not null,
  label text not null default '',
  pon_id bigint not null references pon_ports (id),
  onu_number int not null,
  status text not null default 'unknown' check (status in ('online', 'offline', 'unknown')),
  status_at timestamptz,
  status_reason text,
  profile_id bigint,
  profile_version int,
  authorized_at timestamptz not null default now(),
  removed_at timestamptz,
  -- Última leitura óptica válida; campos independentes, em dBm.
  rx_onu_dbm real,
  rx_olt_dbm real,
  tx_onu_dbm real,
  optics_at timestamptz,
  optics_attempt_at timestamptz,
  optics_error text,
  optics_source text,
  foreign key (profile_id, profile_version) references profile_versions (profile_id, version)
);
create unique index onus_serial_active_idx on onus (olt_id, serial) where removed_at is null;
create unique index onus_address_active_idx on onus (pon_id, onu_number) where removed_at is null;
create index onus_pon_idx on onus (pon_id);

create table onu_address_history (
  id bigint generated always as identity primary key,
  onu_id bigint not null references onus (id),
  pon_label text not null,
  onu_number int not null,
  valid_from timestamptz not null default now(),
  valid_to timestamptz
);
create index onu_address_history_onu_idx on onu_address_history (onu_id, valid_from);

create table onu_events (
  id bigint generated always as identity primary key,
  onu_id bigint not null references onus (id),
  at timestamptz not null default now(),
  kind text not null check (kind in ('status', 'optical', 'operation', 'inventory')),
  message text not null,
  source text not null
);
create index onu_events_onu_idx on onu_events (onu_id, at desc);

create table discoveries (
  id bigint generated always as identity primary key,
  olt_id bigint not null references olts (id),
  serial text not null,
  model text not null,
  pon_id bigint not null references pon_ports (id),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  gone_at timestamptz
);
create unique index discoveries_active_idx on discoveries (olt_id, serial) where gone_at is null;

create table optics_samples (
  onu_id bigint not null references onus (id),
  t timestamptz not null,
  rx_onu_dbm real,
  rx_olt_dbm real,
  tx_onu_dbm real,
  source text not null,
  primary key (onu_id, t)
);

create table optics_hourly (
  onu_id bigint not null references onus (id),
  bucket timestamptz not null,
  rx_onu_dbm real,
  rx_olt_dbm real,
  tx_onu_dbm real,
  samples int not null,
  primary key (onu_id, bucket)
);

create table health_samples (
  olt_id bigint not null references olts (id),
  t timestamptz not null,
  reachable boolean not null,
  cpu_percent real,
  cpu_scope text,
  agent_uptime_s bigint,
  system_uptime_s bigint,
  source text not null,
  primary key (olt_id, t)
);

create table traffic_samples (
  uplink_id bigint not null references uplinks (id),
  t timestamptz not null,
  if_index int not null,
  -- Contadores de 64 bits (ifHCInOctets/ifHCOutOctets) sem perda de precisão.
  in_octets numeric(20, 0) not null,
  out_octets numeric(20, 0) not null,
  discontinuity boolean not null default false,
  primary key (uplink_id, t)
);

create table traffic_agg (
  uplink_id bigint not null references uplinks (id),
  bucket timestamptz not null,
  rx_bps double precision,
  tx_bps double precision,
  samples int not null,
  gap_reason text,
  primary key (uplink_id, bucket)
);

create table alarms (
  id bigint generated always as identity primary key,
  olt_id bigint not null references olts (id),
  dedup_key text not null,
  severity text not null check (severity in ('critical', 'major', 'minor', 'warning')),
  source text not null,
  scope text not null check (scope in ('olt', 'pon', 'onu')),
  scope_label text not null,
  entity_id text,
  type text not null,
  type_label text not null,
  evidence text not null,
  opened_at timestamptz not null default now(),
  last_occurrence_at timestamptz not null default now(),
  occurrences int not null default 1,
  acknowledged_at timestamptz,
  acknowledged_by text,
  cleared_at timestamptz
);
-- Um único alarme aberto por OLT/origem/tipo: eventos equivalentes só contam ocorrência.
create unique index alarms_open_idx on alarms (olt_id, dedup_key) where cleared_at is null;
create index alarms_last_idx on alarms (last_occurrence_at desc);

create table alarm_raw_events (
  id bigint generated always as identity primary key,
  received_at timestamptz not null default now(),
  source text not null,
  remote text not null,
  payload text not null
);
create index alarm_raw_events_at_idx on alarm_raw_events (received_at);

create table collectors (
  olt_id bigint not null references olts (id),
  id text not null,
  label text not null,
  source text not null,
  interval_s int not null,
  enabled boolean not null,
  last_attempt_at timestamptz,
  last_success_at timestamptz,
  failures int not null default 0,
  next_run_at timestamptz,
  last_error text,
  primary key (olt_id, id)
);

create table capabilities (
  olt_id bigint not null references olts (id),
  id text not null,
  position int not null default 0,
  label text not null,
  kind text not null check (kind in ('read', 'write')),
  state text not null check (state in ('verified', 'simulated', 'unverified', 'disabled')),
  source text,
  reason text,
  updated_at timestamptz not null default now(),
  primary key (olt_id, id)
);

-- Fila persistente por OLT (coleta sob demanda agora; operações na etapa 3).
create table jobs (
  id bigint generated always as identity primary key,
  olt_id bigint not null references olts (id),
  kind text not null,
  payload jsonb not null default '{}',
  priority int not null default 0,
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  requested_by text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  result jsonb,
  error text
);
create index jobs_queue_idx on jobs (olt_id, status, priority desc, id);

create table operations (
  id bigint generated always as identity primary key,
  olt_id bigint not null references olts (id),
  kind text not null check (kind in ('provision', 'deprovision')),
  status text not null check (status in ('queued', 'running', 'succeeded', 'failed', 'needs_review')),
  simulated boolean not null default false,
  target jsonb not null,
  profile jsonb not null,
  requested_by_name text not null,
  requested_by_role text not null,
  idempotency_key text not null unique,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  preconditions jsonb not null default '[]',
  applied_changes jsonb not null default '[]',
  persistence text not null default 'pending' check (persistence in ('pending', 'confirmed', 'not_confirmed', 'not_applicable')),
  summary text
);

create table operation_steps (
  operation_id bigint not null references operations (id),
  idx int not null,
  name text not null,
  kind text not null check (kind in ('read', 'write', 'verify')),
  command text,
  status text not null check (status in ('pending', 'running', 'ok', 'failed', 'skipped', 'indeterminate')),
  started_at timestamptz,
  finished_at timestamptz,
  detail text,
  primary key (operation_id, idx)
);

create table audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  username text,
  role text,
  ip text,
  action text not null,
  target text,
  outcome text not null,
  detail jsonb not null default '{}'
);
create index audit_log_at_idx on audit_log (at desc);
