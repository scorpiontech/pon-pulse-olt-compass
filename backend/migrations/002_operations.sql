-- Etapa 3: prévias com validade, vínculo da operação a usuário/alvo/perfil e reserva de ONU-ID.

create table operation_previews (
  token_hash bytea primary key,
  user_id bigint not null references users (id) on delete cascade,
  kind text not null check (kind in ('provision', 'deprovision')),
  target jsonb not null,
  pon_id bigint not null references pon_ports (id),
  onu_number int not null,
  serial text not null,
  discovery_id bigint references discoveries (id),
  onu_ref bigint references onus (id),
  profile_id bigint,
  profile_version int,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz
);
create index operation_previews_expires_idx on operation_previews (expires_at);

alter table operations
  add column user_id bigint references users (id),
  add column pon_id bigint references pon_ports (id),
  add column onu_number int,
  add column serial text,
  add column discovery_id bigint references discoveries (id),
  add column onu_ref bigint references onus (id),
  add column profile_id bigint,
  add column profile_version int,
  add column preview_hash bytea,
  add column recovery jsonb,
  add column checks jsonb;

-- Uma prévia confirma no máximo uma operação.
create unique index operations_preview_idx on operations (preview_hash) where preview_hash is not null;
-- ONU-ID reservado enquanto o provisionamento está na fila ou em execução.
create unique index operations_onu_id_reserved_idx on operations (pon_id, onu_number)
  where kind = 'provision' and status in ('queued', 'running');
-- Um alvo não tem duas operações pendentes ao mesmo tempo.
create unique index operations_target_active_idx on operations (olt_id, serial)
  where status in ('queued', 'running');
create index operations_queue_idx on operations (olt_id, status, id);

-- Chave estável da etapa: o worker decide o que executar por ela, não pelo nome exibido.
alter table operation_steps add column key text;
