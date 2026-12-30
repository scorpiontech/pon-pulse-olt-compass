import type { WorkerConfig } from "../config.js";
import { WIFI_RADIO_LABEL, WIFI_RADIOS, type Capability, type ServiceType, type WifiRadio } from "../contract/types.js";
import type { Db } from "../db.js";
import { ROUTER_WRITE_KEYS, serviceConfigured } from "../driver/templates.js";
import { serviceCapabilityId } from "../operations/plan.js";
import { ONU_OFFLINE_RULES, ONU_STATE_EVENT_SOURCE } from "./alarms.js";

const PENDING = "Aguardando MIB aplicável ou captura real na RP1300-IB que comprove a fonte.";
const OFF = (flag: string) => `Desligada na configuração do servidor (${flag}). Ligue somente depois de conferir a resposta real do equipamento.`;
const WRITE_OFF = "Escrita desabilitada.";

/** Capacidades por operação, conforme a configuração local do worker. */
export function capabilitiesFor(cfg: WorkerConfig): Capability[] {
  const read = (id: string, label: string, on: boolean, source: string, flag: string): Capability => ({ id, label, kind: "read", state: on ? "verified" : "unverified", source: on ? source : null, reason: on ? null : OFF(flag) });
  const never = (id: string, label: string, reason = PENDING): Capability => ({ id, label, kind: "read", state: "unverified", source: null, reason });
  const blocked = (id: string, label: string, reason: string): Capability => ({ id, label, kind: "write", state: "disabled", source: null, reason });
  const write = (id: string, label: string, on: boolean, flag: string): Capability =>
    on
      ? { id, label, kind: "write", state: "verified", source: `Sequência homologada (registro: ${cfg.WRITE_HOMOLOGATION_REF})`, reason: null }
      : blocked(id, label, `${WRITE_OFF} Liberação: ${flag} na configuração local, depois da homologação registrada.`);
  /** Um perfil só provisiona quando o tipo de serviço dele tem sequência, leitura e texto esperado. */
  const service = (type: ServiceType, label: string, key: string, radio?: WifiRadio): Capability =>
    cfg.CAP_PROVISION && serviceConfigured(cfg, type, radio)
      ? { id: serviceCapabilityId(type, radio), label, kind: "write", state: "verified", source: `Sequência homologada (registro: ${cfg.WRITE_HOMOLOGATION_REF})`, reason: null }
      : blocked(serviceCapabilityId(type, radio), label, cfg.CAP_PROVISION ? `Sem sequência configurada (${key} e as leituras correspondentes) na configuração local.` : `${WRITE_OFF} Depende de CAP_PROVISION e de ${key}.`);
  return [
    read("uplink", "Tráfego do uplink", cfg.CAP_UPLINK, "SNMP IF-MIB (ifHCInOctets/ifHCOutOctets)", "CAP_UPLINK"),
    read("agent_uptime", "Tempo do agente SNMP", cfg.CAP_AGENT_UPTIME, "SNMP sysUpTime.0", "CAP_AGENT_UPTIME"),
    read("inventory", "Inventário por PON (whitelist física)", cfg.CAP_INVENTORY, "Telnet: show whitelist phy-id", "CAP_INVENTORY"),
    read("optics", "Óptica individual da ONU", cfg.CAP_OPTICS, "Telnet: show onu optical-info", "CAP_OPTICS"),
    read("cpu", "CPU", cfg.CAP_CPU, `SNMP ${cfg.SNMP_CPU_OID ?? ""}`.trim(), "CAP_CPU"),
    read("syslog", "Recebimento de syslog", cfg.CAP_SYSLOG, `UDP ${cfg.SYSLOG_LISTEN_PORT}`, "CAP_SYSLOG"),
    read("onu_state", "Estado online/offline das ONUs", cfg.CAP_ONU_STATE, "Telnet: show authorization", "CAP_ONU_STATE"),
    read("discoveries", "Descobertas pendentes", cfg.CAP_DISCOVERY, "Telnet: leitura de ONUs não autorizadas", "CAP_DISCOVERY"),
    never("sys_uptime", "Uptime do sistema", "Só o tempo do agente SNMP (sysUpTime.0) tem fonte; o uptime do sistema aguarda fonte validada."),
    never("active_alarms", "Tabela de alarmes ativos"),
    read(
      "alarm_events",
      `Eventos de queda das ONUs (${ONU_OFFLINE_RULES.map((r) => r.typeLabel).join("; ")})`,
      cfg.CAP_ONU_EVENTS && ONU_OFFLINE_RULES.length > 0,
      ONU_STATE_EVENT_SOURCE,
      "CAP_ONU_EVENTS",
    ),
    write("provision", "Provisionar ONU", cfg.CAP_PROVISION, "CAP_PROVISION"),
    service("bridge", "Serviço: ONU bridge (VLAN na porta LAN)", "OLT_WRITE_SERVICE"),
    service("veip", "Serviço: ONT de outro fabricante (VLAN na VEIP)", "OLT_WRITE_SERVICE_VEIP"),
    ...WIFI_RADIOS.map((radio) => service("router", `Serviço: ONT Fiberhome, PPPoE e ${WIFI_RADIO_LABEL[radio]} pela OLT`, ROUTER_WRITE_KEYS[radio], radio)),
    write("deprovision", "Desprovisionar ONU", cfg.CAP_DEPROVISION, "CAP_DEPROVISION"),
    blocked("batch", "Operações em lote", "Bloqueadas neste MVP."),
    blocked("global", "Alterações globais de PON, VLAN e uplink", "Bloqueadas neste MVP."),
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
