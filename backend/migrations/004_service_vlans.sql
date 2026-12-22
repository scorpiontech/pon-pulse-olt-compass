-- VLANs de serviço cadastradas no painel. Cada VLAN pertence a uma porta PON ou, sem PON,
-- é coringa (vale em qualquer PON, ex.: equipamento novo ou resetado). É só um cadastro local:
-- nada aqui cria ou altera VLAN na OLT ou no uplink.
create table service_vlans (
  id bigint generated always as identity primary key,
  olt_id bigint not null references olts (id),
  vlan int not null check (vlan between 1 and 4094),
  description text not null default '',
  pon_id bigint references pon_ports (id),
  created_at timestamptz not null default now(),
  unique (olt_id, vlan)
);
create index service_vlans_pon_idx on service_vlans (pon_id);

-- VLAN escolhida no provisionamento: fica na prévia, na operação e na ONU provisionada.
-- Vazio = VLAN do perfil (operações e ONUs anteriores a este cadastro).
alter table operation_previews add column vlan int check (vlan between 1 and 4094);
alter table operations add column vlan int check (vlan between 1 and 4094);
alter table onus add column service_vlan int check (service_vlan between 1 and 4094);
