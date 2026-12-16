import type { WorkerConfig } from "../config.js";
import type { Capability } from "../contract/types.js";
import type { Db } from "../db.js";

const PENDING = "Aguardando MIB aplicável ou captura real na RP1300-IB que comprove a fonte.";
const OFF = (flag: string) => `Desligada na configuração do servidor (${flag}). Ligue somente depois de conferir a resposta real do equipamento.`;
const WRITE_OFF = "Escrita desabilitada: o comando e a verificação correspondentes ainda não foram homologados neste firmware.";

/** Capacidades por operação, conforme a configuração local do worker. */
export function capabilitiesFor(cfg: WorkerConfig): Capability[] {
  const read = (id: string, label: string, on: boolean, source: string, flag: string): Capability => ({ id, label, kind: "read", state: on ? "verified" : "unverified", source: on ? source : null, reason: on ? null : OFF(flag) });
  const never = (id: string, label: string, reason = PENDING): Capability => ({ id, label, kind: "read", state: "unverified", source: null, reason });
  const write = (id: string, label: string, reason = WRITE_OFF): Capability => ({ id, label, kind: "write", state: "disabled", source: null, reason });
  return [
    read("uplink", "Tráfego do uplink", cfg.CAP_UPLINK, "SNMP IF-MIB (ifHCInOctets/ifHCOutOctets)", "CAP_UPLINK"),
    read("agent_uptime", "Tempo do agente SNMP", cfg.CAP_AGENT_UPTIME, "SNMP sysUpTime.0", "CAP_AGENT_UPTIME"),
    read("inventory", "Inventário por PON (whitelist física)", cfg.CAP_INVENTORY, "Telnet: show whitelist phy-id", "CAP_INVENTORY"),
    read("optics", "Óptica individual da ONU", cfg.CAP_OPTICS, "Telnet: show onu optical-info", "CAP_OPTICS"),
    read("cpu", "CPU", cfg.CAP_CPU, `SNMP ${cfg.SNMP_CPU_OID ?? ""}`.trim(), "CAP_CPU"),
    read("syslog", "Recebimento de syslog", cfg.CAP_SYSLOG, `UDP ${cfg.SYSLOG_LISTEN_PORT}`, "CAP_SYSLOG"),
    never("onu_state", "Estado online/offline das ONUs"),
    never("discoveries", "Descobertas pendentes"),
    never("sys_uptime", "Uptime do sistema", "Só o tempo do agente SNMP (sysUpTime.0) tem fonte; o uptime do sistema aguarda fonte validada."),
    never("active_alarms", "Tabela de alarmes ativos"),
    never("alarm_events", "Eventos de alarme das ONUs (LOS, dying gasp)", "As mensagens de syslog/trap do firmware ainda não foram capturadas; sem evidência, esses tipos não são exibidos."),
    write("provision", "Provisionar ONU"),
    write("deprovision", "Desprovisionar ONU"),
    write("batch", "Operações em lote", "Bloqueadas neste MVP."),
    write("global", "Alterações globais de PON, VLAN e uplink", "Bloqueadas neste MVP."),
  ];
}

export async function publishCapabilities(db: Db, oltId: number, caps: Capability[]): Promise<void> {
  await db.query("delete from capabilities where olt_id = $1 and id <> all($2)", [oltId, caps.map((c) => c.id)]);
  for (const [i, c] of caps.entries())
    await db.query(
      `insert into capabilities (olt_id, id, position, label, kind, state, source, reason) values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (olt_id, id) do update set position = excluded.position, label = excluded.label, kind = excluded.kind, state = excluded.state, source = excluded.source, reason = excluded.reason, updated_at = now()`,
      [oltId, c.id, i, c.label, c.kind, c.state, c.source, c.reason],
    );
}
