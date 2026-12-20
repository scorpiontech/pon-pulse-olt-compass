-- Tipo de serviço do perfil: escolhe a sequência homologada que o worker aplica.
--   bridge: VLAN na porta LAN da ONU; veip: VLAN entregue à ONT de outro fabricante;
--   router: ONT Fiberhome com PPPoE e Wi-Fi configurados pela OLT.
alter table profile_versions
  add column service_type text not null default 'bridge' check (service_type in ('bridge', 'veip', 'router'));

alter table operations
  -- Serial como a OLT o exibe (maiúsculas e minúsculas), usado nos comandos.
  add column serial_olt text,
  -- Acesso do cliente (PPPoE e Wi-Fi) de um provisionamento "router". Só existe enquanto a
  -- operação está na fila ou em execução: o worker apaga ao encerrar, com qualquer resultado.
  add column customer jsonb;
