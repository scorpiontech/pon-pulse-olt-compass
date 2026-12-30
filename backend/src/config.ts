import { z } from "zod";
import { checkWriteSettings } from "./driver/templates.js";

type Env = Record<string, string | undefined>;

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? def : ["1", "true", "yes", "on"].includes(v.toLowerCase())));
const int = (def: number, min = 1, max = 1_000_000) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? def : Number(v)))
    .pipe(z.number().int().min(min).max(max));
const num = (def: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? def : Number(v)))
    .pipe(z.number().finite());

const common = {
  DATABASE_URL: z.string().min(1),
  OLT_NAME: z.string().min(1).default("OLT-01"),
};

const apiSchema = z.object({
  ...common,
  API_HOST: z.string().default("127.0.0.1"),
  API_PORT: int(3001, 1, 65535),
  /** Origem pública do painel (https://...), conferida no cabeçalho Origin das mutações. */
  PUBLIC_ORIGIN: z.string().url(),
  COOKIE_SECURE: bool(true),
  SESSION_TTL_HOURS: int(8, 1, 168),
  LOGIN_MAX_FAILURES: int(5, 1, 100),
  LOGIN_WINDOW_MINUTES: int(15, 1, 1440),
  OPTICS_RX_ONU_WARN_DBM: num(-25),
  OPTICS_RX_ONU_CRIT_DBM: num(-27),
  OPTICS_RX_OLT_WARN_DBM: num(-27),
  OPTICS_RX_OLT_CRIT_DBM: num(-29),
  OPTICS_REFRESH_MIN_INTERVAL_S: int(30, 1, 3600),
  /** Validade da prévia de uma operação de escrita. */
  PREVIEW_TTL_S: int(300, 30, 3600),
  RETENTION_RAW_DAYS: int(30, 1, 3650),
  RETENTION_AGG_DAYS: int(365, 1, 3650),
});

const workerSchema = z.object({
  ...common,
  OLT_HOST: z.string().min(1),
  OLT_PON_FRAME: int(1, 0, 16),
  OLT_PON_SLOT: int(1, 0, 16),

  // Telnet (credenciais só neste processo).
  OLT_TELNET_PORT: int(23, 1, 65535),
  OLT_TELNET_USER: z.string().default(""),
  OLT_TELNET_PASSWORD: z.string().default(""),
  /** Comandos enviados após o login, separados por ";" (ex.: "enable;config"). A homologar. */
  OLT_CLI_PREAMBLE: z.string().default(""),
  OLT_CLI_PREAMBLE_PASSWORD: z.string().default(""),
  /** Comando que entra no contexto da PON; {frame}, {slot} e {pon} são substituídos. A homologar. */
  OLT_CLI_PON_CONTEXT: z.string().default("interface pon {frame}/{slot}/{pon}"),
  OLT_TELNET_TIMEOUT_MS: int(8000, 500, 120_000),

  // SNMP somente leitura (v3 authPriv é a primeira opção).
  SNMP_VERSION: z.enum(["3", "2c"]).default("3"),
  SNMP_PORT: int(161, 1, 65535),
  SNMP_USER: z.string().default(""),
  SNMP_AUTH_PROTOCOL: z.enum(["sha", "sha256", "sha512", "md5"]).default("sha"),
  SNMP_AUTH_KEY: z.string().default(""),
  SNMP_PRIV_PROTOCOL: z.enum(["aes", "aes256", "des"]).default("aes"),
  SNMP_PRIV_KEY: z.string().default(""),
  SNMP_COMMUNITY: z.string().default(""),
  SNMP_TIMEOUT_MS: int(3000, 200, 60_000),
  /** "Nome=ifName|Porta física;Nome2=ifName2|Porta física 2". */
  UPLINKS: z.string().default(""),
  /** OID e escopo da CPU, só quando a MIB do equipamento for validada. */
  SNMP_CPU_OID: z.string().regex(/^(\d+\.)+\d+$/).optional().or(z.literal("")),
  SNMP_CPU_SCOPE: z.string().default(""),
  /** Escala explícita: 1 = percentual direto; 100 = centésimos de percentual. */
  SNMP_CPU_DIVISOR: z.coerce.number().refine((v) => v === 1 || v === 100, "Use 1 ou 100").default(1),

  // Capacidades de leitura: ligadas só depois de comprovadas no equipamento.
  CAP_UPLINK: bool(true),
  CAP_AGENT_UPTIME: bool(true),
  CAP_CPU: bool(false),
  CAP_INVENTORY: bool(false),
  CAP_ONU_STATE: bool(false),
  CAP_ONU_EVENTS: bool(false),
  CAP_OPTICS: bool(false),
  CAP_SYSLOG: bool(false),

  // ---- Etapa 3: descobertas e escritas, desligadas até a homologação registrada ----
  CAP_DISCOVERY: bool(false),
  /** Leitura das ONUs não autorizadas de uma PON; {frame}, {slot} e {pon}. A homologar. */
  OLT_CLI_DISCOVERY: z.string().default(""),
  /** Cada tipo de escrita é liberado separadamente. */
  CAP_PROVISION: bool(false),
  CAP_DEPROVISION: bool(false),
  /** Identificação do registro de homologação (data, responsável, firmware). Obrigatória para liberar escrita. */
  WRITE_HOMOLOGATION_REF: z.string().default(""),
  /** O firmware lido em "show version" precisa casar com esta expressão antes de qualquer escrita. */
  WRITE_FIRMWARE_MATCH: z.string().default("RP1300"),
  /** Leitura do modo de autenticação da PON e o texto esperado (expressão regular) para a sequência homologada. */
  OLT_READ_AUTH_MODE: z.string().default(""),
  OLT_READ_AUTH_MODE_EXPECT: z.string().default(""),
  /** Sequências homologadas, comandos separados por ";". Ficam só neste processo. */
  OLT_WRITE_AUTHORIZE: z.string().default(""),
  OLT_WRITE_SERVICE: z.string().default(""),
  OLT_WRITE_DEAUTHORIZE: z.string().default(""),
  OLT_WRITE_SAVE: z.string().default(""),
  /** Leitura que comprova o serviço e o texto esperado na resposta. */
  OLT_READ_SERVICE: z.string().default(""),
  OLT_READ_SERVICE_EXPECT: z.string().default(""),
  /** Opcionais: serviço dos perfis "veip" (ONT de outro fabricante) e "router" (ONT com PPPoE e Wi-Fi pela OLT). */
  OLT_WRITE_SERVICE_VEIP: z.string().default(""),
  OLT_READ_SERVICE_VEIP: z.string().default(""),
  OLT_READ_SERVICE_VEIP_EXPECT: z.string().default(""),
  OLT_WRITE_SERVICE_ROUTER: z.string().default(""),
  /** Mesma ONT "router" com outro rádio: Wi-Fi 5 em 2,4 e 5 GHz, e banda única (só 2,4 GHz). */
  OLT_WRITE_SERVICE_ROUTER_WIFI5: z.string().default(""),
  OLT_WRITE_SERVICE_ROUTER_2G: z.string().default(""),
  OLT_WRITE_SERVICE_ROUTER_MANUAL: z.string().default(""),
  OLT_READ_SERVICE_ROUTER_EXPECT_MANUAL: z.string().default(""),
  OLT_READ_SERVICE_ROUTER: z.string().default(""),
  OLT_READ_SERVICE_ROUTER_EXPECT: z.string().default(""),
  /** Opcionais: texto esperado próprio do rádio Wi-Fi 5 e da banda única; vazios usam o geral. */
  OLT_READ_SERVICE_ROUTER_EXPECT_WIFI5: z.string().default(""),
  OLT_READ_SERVICE_ROUTER_EXPECT_2G: z.string().default(""),
  /** Leitura que comprova a persistência (opcional: sem ela a persistência fica "não confirmada"). */
  OLT_READ_PERSISTENCE: z.string().default(""),
  OLT_READ_PERSISTENCE_EXPECT: z.string().default(""),

  INTERVAL_UPLINK_S: int(30, 5, 3600),
  INTERVAL_HEALTH_S: int(60, 10, 3600),
  INTERVAL_INVENTORY_S: int(90, 30, 3600),
  INTERVAL_OPTICS_S: int(600, 60, 86_400),

  SYSLOG_LISTEN_HOST: z.string().default("0.0.0.0"),
  SYSLOG_LISTEN_PORT: int(5514, 1, 65535),
  /** IPs autorizados a enviar syslog, separados por vírgula. Vazio = só o IP da OLT. */
  SYSLOG_ALLOWED_SOURCES: z.string().default(""),

  RETENTION_RAW_DAYS: int(30, 1, 3650),
  RETENTION_AGG_DAYS: int(365, 1, 3650),
});

export type ApiConfig = z.infer<typeof apiSchema>;
export type WorkerConfig = z.infer<typeof workerSchema> & { uplinks: UplinkDef[] };
export interface UplinkDef {
  name: string;
  ifMatch: string;
  physicalPort: string;
}

function parse<T>(schema: z.ZodType<T>, env: Env): T {
  const r = schema.safeParse(env);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Configuração inválida:\n${lines.join("\n")}`);
  }
  return r.data;
}

export function parseUplinks(spec: string): UplinkDef[] {
  return spec
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const m = /^([^=|]+)=([^=|]+)(?:\|(.+))?$/.exec(entry);
      if (!m) throw new Error(`UPLINKS: entrada inválida "${entry}" (use Nome=ifName|Porta física).`);
      const name = (m[1] as string).trim();
      return { name, ifMatch: (m[2] as string).trim(), physicalPort: (m[3] ?? name).trim() };
    });
}

export const loadApiConfig = (env: Env = process.env): ApiConfig => parse(apiSchema, env);
export function loadWorkerConfig(env: Env = process.env): WorkerConfig {
  const c = parse(workerSchema, env);
  if (c.SNMP_VERSION === "3" && (c.CAP_UPLINK || c.CAP_AGENT_UPTIME || c.CAP_CPU)) {
    if (!c.SNMP_USER || c.SNMP_AUTH_KEY.length < 8 || c.SNMP_PRIV_KEY.length < 8)
      throw new Error("Configuração inválida: SNMPv3 authPriv exige SNMP_USER, SNMP_AUTH_KEY e SNMP_PRIV_KEY (8+ caracteres).");
  }
  if (c.SNMP_VERSION === "2c" && !c.SNMP_COMMUNITY)
    throw new Error("Configuração inválida: SNMP 2c exige SNMP_COMMUNITY.");
  if ((c.CAP_INVENTORY || c.CAP_OPTICS) && (!c.OLT_TELNET_USER || !c.OLT_TELNET_PASSWORD))
    throw new Error("Configuração inválida: coletas por Telnet exigem OLT_TELNET_USER e OLT_TELNET_PASSWORD.");
  if (c.CAP_ONU_STATE && !c.CAP_INVENTORY) throw new Error("Configuração inválida: CAP_ONU_STATE exige CAP_INVENTORY.");
  if (c.CAP_ONU_EVENTS && !c.CAP_ONU_STATE) throw new Error("Configuração inválida: CAP_ONU_EVENTS exige CAP_ONU_STATE.");
  if (c.CAP_DISCOVERY && !c.CAP_INVENTORY) throw new Error("Configuração inválida: CAP_DISCOVERY exige CAP_INVENTORY.");
  for (const problem of checkWriteSettings(c)) throw new Error(`Configuração inválida: ${problem}`);
  if (c.CAP_CPU && !c.SNMP_CPU_OID) throw new Error("Configuração inválida: CAP_CPU exige SNMP_CPU_OID validado.");
  return { ...c, uplinks: parseUplinks(c.UPLINKS) };
}
