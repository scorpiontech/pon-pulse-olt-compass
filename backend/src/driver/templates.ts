import { CUSTOMER_ACCESS_PATTERNS, DEFAULT_WIFI_RADIO, type ServiceType, type WifiRadio } from "../contract/types.js";
import { ValidationError } from "./errors.js";
import { assertSafeCommand } from "./telnet.js";

/**
 * Sequências de comandos vindas da configuração local do worker. Os comandos de escrita
 * não estão no código: são preenchidos com o que foi homologado no firmware e nunca saem
 * do servidor local. Os valores substituídos são validados antes de montar o comando.
 */
export interface TemplateVars {
  frame: number;
  slot: number;
  pon: number;
  onu?: number;
  serial?: string;
  model?: string;
  vlan?: number;
  lan?: number;
  vlan_mode?: string;
  line_profile?: string | null;
  /** Acesso do cliente, só nos perfis "router". As senhas nunca são gravadas nem exibidas. */
  pppoe_user?: string;
  pppoe_password?: string;
  wifi_ssid?: string;
  wifi_ssid_5g?: string;
  wifi_password?: string;
}

const RULES: Record<keyof TemplateVars, RegExp> = {
  frame: /^\d{1,2}$/,
  slot: /^\d{1,2}$/,
  pon: /^(?:[1-9]|1[0-6])$/,
  onu: /^(?:[1-9]|[1-9]\d|1[01]\d|12[0-8])$/,
  // Como a OLT exibe: o sufixo pode vir em minúsculas (ex.: ITBSf1a6f900).
  serial: /^[0-9A-Za-z]{8,20}$/,
  model: /^[\w.-]{1,32}$/,
  vlan: /^(?:[1-9]\d{0,2}|[1-3]\d{3}|40[0-8]\d|409[0-4])$/,
  lan: /^(?:[1-9]|1\d|2[0-4])$/,
  vlan_mode: /^[\w-]{1,24}$/,
  line_profile: /^[\w.-]{1,64}$/,
  pppoe_user: new RegExp(CUSTOMER_ACCESS_PATTERNS.pppoeUser),
  pppoe_password: new RegExp(CUSTOMER_ACCESS_PATTERNS.pppoePassword),
  wifi_ssid: new RegExp(CUSTOMER_ACCESS_PATTERNS.wifiSsid),
  wifi_ssid_5g: new RegExp(CUSTOMER_ACCESS_PATTERNS.wifiSsid5g),
  wifi_password: new RegExp(CUSTOMER_ACCESS_PATTERNS.wifiPassword),
};
const SECRET_VARS = new Set<string>(["pppoe_password", "wifi_password"]);
const MASK = "***";
const TEMPLATE_CHARS = /^[\x20-\x7e]*$/;

function fill(template: string, vars: TemplateVars, escape: (v: string) => string, mask = false): string {
  if (!TEMPLATE_CHARS.test(template)) throw new ValidationError("Sequência com caracteres não permitidos.");
  return template.replace(/\{(\w+)\}/g, (_m, name: string) => {
    if (!(name in RULES)) throw new ValidationError(`Marcador desconhecido na sequência: {${name}}.`);
    const raw = vars[name as keyof TemplateVars];
    const value = raw === null || raw === undefined ? "" : String(raw);
    if (!RULES[name as keyof TemplateVars].test(value)) throw new ValidationError(`Valor inválido ou ausente para {${name}}.`);
    return mask && SECRET_VARS.has(name) ? MASK : escape(value);
  });
}

/**
 * Monta os comandos de uma sequência "cmd1;cmd2". Cada comando só tem caracteres imprimíveis.
 * Com `mask`, as senhas do cliente saem como "***": é o texto que pode ser gravado e exibido.
 */
export function renderCommands(template: string, vars: TemplateVars, mask = false): string[] {
  const cmds = fill(template, vars, (v) => v, mask)
    .split(";")
    .map((c) => c.trim())
    .filter(Boolean);
  if (cmds.length === 0) throw new ValidationError("Sequência vazia.");
  for (const c of cmds) assertSafeCommand(c);
  return cmds;
}

/** Expressão regular esperada na resposta, com os valores do alvo já escapados. */
export function renderPattern(template: string, vars: TemplateVars): RegExp {
  return new RegExp(fill(template, vars, (v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "im");
}

export interface WriteSettingsInput {
  CAP_INVENTORY: boolean;
  CAP_DISCOVERY: boolean;
  OLT_CLI_DISCOVERY: string;
  CAP_PROVISION: boolean;
  CAP_DEPROVISION: boolean;
  WRITE_HOMOLOGATION_REF: string;
  WRITE_FIRMWARE_MATCH: string;
  OLT_READ_AUTH_MODE: string;
  OLT_READ_AUTH_MODE_EXPECT: string;
  OLT_WRITE_AUTHORIZE: string;
  OLT_WRITE_SERVICE: string;
  OLT_WRITE_DEAUTHORIZE: string;
  OLT_WRITE_SAVE: string;
  OLT_READ_SERVICE: string;
  OLT_READ_SERVICE_EXPECT: string;
  OLT_READ_PERSISTENCE: string;
  OLT_READ_PERSISTENCE_EXPECT: string;
  OLT_WRITE_SERVICE_VEIP: string;
  OLT_READ_SERVICE_VEIP: string;
  OLT_READ_SERVICE_VEIP_EXPECT: string;
  OLT_WRITE_SERVICE_ROUTER: string;
  OLT_WRITE_SERVICE_ROUTER_WIFI5: string;
  OLT_WRITE_SERVICE_ROUTER_2G: string;
  OLT_WRITE_SERVICE_ROUTER_MANUAL: string;
  OLT_READ_SERVICE_ROUTER_EXPECT_MANUAL: string;
  OLT_READ_SERVICE_ROUTER: string;
  OLT_READ_SERVICE_ROUTER_EXPECT: string;
  OLT_READ_SERVICE_ROUTER_EXPECT_WIFI5: string;
  OLT_READ_SERVICE_ROUTER_EXPECT_2G: string;
}

/** Sequência de escrita de cada rádio Wi-Fi dos perfis "router"; o comando de leitura é o mesmo para os três. */
export const ROUTER_WRITE_KEYS = {
  dual_wifi6: "OLT_WRITE_SERVICE_ROUTER",
  dual_wifi5: "OLT_WRITE_SERVICE_ROUTER_WIFI5",
  single_2g: "OLT_WRITE_SERVICE_ROUTER_2G",
  manual: "OLT_WRITE_SERVICE_ROUTER_MANUAL",
} as const satisfies Record<WifiRadio, keyof WriteSettingsInput>;

/**
 * Texto esperado na leitura, por rádio: o de duas bandas confere também o 5 GHz, que a ONT de
 * banda única não tem. Os dois opcionais, vazios, usam o texto geral (OLT_READ_SERVICE_ROUTER_EXPECT).
 */
export const ROUTER_EXPECT_KEYS = {
  dual_wifi6: "OLT_READ_SERVICE_ROUTER_EXPECT",
  dual_wifi5: "OLT_READ_SERVICE_ROUTER_EXPECT_WIFI5",
  single_2g: "OLT_READ_SERVICE_ROUTER_EXPECT_2G",
  manual: "OLT_READ_SERVICE_ROUTER_EXPECT_MANUAL",
} as const satisfies Record<WifiRadio, keyof WriteSettingsInput>;

/** Sequência de escrita, leitura e texto esperado do serviço de cada tipo de perfil. */
export function serviceTemplates(c: WriteSettingsInput, type: ServiceType, radio?: WifiRadio | null): { write: string; read: string; expect: string } {
  if (type === "veip") return { write: c.OLT_WRITE_SERVICE_VEIP, read: c.OLT_READ_SERVICE_VEIP, expect: c.OLT_READ_SERVICE_VEIP_EXPECT };
  if (type === "router") {
    const r = radio ?? DEFAULT_WIFI_RADIO;
    const own = c[ROUTER_EXPECT_KEYS[r]];
    return { write: c[ROUTER_WRITE_KEYS[r]], read: c.OLT_READ_SERVICE_ROUTER, expect: r === "manual" ? own : (own.trim() ? own : c.OLT_READ_SERVICE_ROUTER_EXPECT) };
  }
  return { write: c.OLT_WRITE_SERVICE, read: c.OLT_READ_SERVICE, expect: c.OLT_READ_SERVICE_EXPECT };
}
/** Um tipo de serviço só pode ser usado com as três partes preenchidas. */
export const serviceConfigured = (c: WriteSettingsInput, type: ServiceType, radio?: WifiRadio | null): boolean => Object.values(serviceTemplates(c, type, radio)).every((v) => v.trim() !== "");

/**
 * Tira de uma resposta da OLT o que é senha do cliente, antes de o texto ser guardado ou exibido:
 * a chave do Wi-Fi vem em claro em "show onu running-config" e a senha PPPoE vem só embaralhada.
 */
export function redactSecrets(text: string): string {
  return text.replace(/(\bwpakey\s+|\bkey:|pppoe\s+pwd\s*:\s*|proxy\s+(?:enable|disable)\s+\S+\s+)\S+/gi, "$1***");
}

const SAMPLE: TemplateVars = { frame: 1, slot: 1, pon: 1, onu: 1, serial: "SYNT00000001", model: "MODELO", vlan: 100, lan: 1, vlan_mode: "tag", line_profile: "perfil", pppoe_user: "cliente", pppoe_password: "senha-exemplo", wifi_ssid: "rede", wifi_ssid_5g: "rede_5G", wifi_password: "senha-exemplo" };

/** Problemas que impedem ligar descobertas ou um tipo de escrita. Lista vazia = pode ligar. */
export function checkWriteSettings(c: WriteSettingsInput): string[] {
  const problems: string[] = [];
  const need = (flag: string, name: string, value: string, mustHave: string[] = [], pattern = false) => {
    if (!value.trim()) return void problems.push(`${flag} exige ${name}.`);
    for (const m of mustHave) if (!value.includes(`{${m}}`)) problems.push(`${name} precisa conter {${m}} para atingir uma única ONU.`);
    try {
      if (pattern) renderPattern(value, SAMPLE);
      else renderCommands(value, SAMPLE);
    } catch (e) {
      problems.push(`${name}: ${(e as Error).message}`);
    }
  };
  if (c.CAP_DISCOVERY) // Por PON ({pon}) ou por slot ({slot}): no segundo caso a própria resposta tem de dizer a PON.
  if (c.CAP_DISCOVERY) {
    need("CAP_DISCOVERY", "OLT_CLI_DISCOVERY", c.OLT_CLI_DISCOVERY);
    if (c.OLT_CLI_DISCOVERY.trim() && !/\{pon\}|\{slot\}/.test(c.OLT_CLI_DISCOVERY)) problems.push("OLT_CLI_DISCOVERY precisa conter {pon} ou {slot}.");
  }
  for (const [on, flag] of [[c.CAP_PROVISION, "CAP_PROVISION"], [c.CAP_DEPROVISION, "CAP_DEPROVISION"]] as const) {
    if (!on) continue;
    if (!c.CAP_INVENTORY) problems.push(`${flag} exige CAP_INVENTORY (a releitura usa a whitelist).`);
    if (c.WRITE_HOMOLOGATION_REF.trim().length < 8) problems.push(`${flag} exige WRITE_HOMOLOGATION_REF com a identificação do registro de homologação.`);
    try {
      new RegExp(c.WRITE_FIRMWARE_MATCH);
    } catch {
      problems.push("WRITE_FIRMWARE_MATCH não é uma expressão regular válida.");
    }
    need(flag, "OLT_READ_AUTH_MODE", c.OLT_READ_AUTH_MODE);
    need(flag, "OLT_READ_AUTH_MODE_EXPECT", c.OLT_READ_AUTH_MODE_EXPECT, [], true);
    // A PON tem de ser nomeada: no comando, ou no texto esperado quando o comando lista todas
    // (RP1300-IB: "show port authentication-mode all"). Sem isso outra PON aprovaria a escrita.
    if (c.OLT_READ_AUTH_MODE.trim() && c.OLT_READ_AUTH_MODE_EXPECT.trim() && !c.OLT_READ_AUTH_MODE.includes("{pon}") && !c.OLT_READ_AUTH_MODE_EXPECT.includes("{pon}"))
      problems.push("OLT_READ_AUTH_MODE ou OLT_READ_AUTH_MODE_EXPECT precisa conter {pon} para conferir a PON da operação.");
    need(flag, "OLT_WRITE_SAVE", c.OLT_WRITE_SAVE);
    need(flag, "OLT_READ_SERVICE", c.OLT_READ_SERVICE, ["onu"]);
    need(flag, "OLT_READ_SERVICE_EXPECT", c.OLT_READ_SERVICE_EXPECT, [], true);
    if (c.OLT_READ_PERSISTENCE.trim() || c.OLT_READ_PERSISTENCE_EXPECT.trim()) {
      need(flag, "OLT_READ_PERSISTENCE", c.OLT_READ_PERSISTENCE);
      need(flag, "OLT_READ_PERSISTENCE_EXPECT", c.OLT_READ_PERSISTENCE_EXPECT, [], true);
    }
  }
  if (c.CAP_PROVISION) {
    if (!c.CAP_DISCOVERY) problems.push("CAP_PROVISION exige CAP_DISCOVERY (o provisionamento parte de uma ONU descoberta).");
    need("CAP_PROVISION", "OLT_WRITE_AUTHORIZE", c.OLT_WRITE_AUTHORIZE, ["serial", "onu"]);
    need("CAP_PROVISION", "OLT_WRITE_SERVICE", c.OLT_WRITE_SERVICE, ["onu"]);
  }
  if (c.CAP_DEPROVISION) need("CAP_DEPROVISION", "OLT_WRITE_DEAUTHORIZE", c.OLT_WRITE_DEAUTHORIZE, ["onu"]);
  // Tipos opcionais: ou ficam vazios (perfis desse tipo são recusados na prévia) ou completos.
  if (c.CAP_PROVISION) {
    const veip = serviceTemplates(c, "veip");
    if (Object.values(veip).some((v) => v.trim())) {
      need("CAP_PROVISION", "OLT_WRITE_SERVICE_VEIP", veip.write, ["onu"]);
      need("CAP_PROVISION", "OLT_READ_SERVICE_VEIP", veip.read, ["onu"]);
      need("CAP_PROVISION", "OLT_READ_SERVICE_VEIP_EXPECT", veip.expect, [], true);
    }
    // "router": uma sequência por rádio Wi-Fi (basta uma delas) e a mesma leitura para todas.
    const writes = Object.values(ROUTER_WRITE_KEYS).map((key) => [key, c[key]] as const);
    if ([...writes.map(([, v]) => v), c.OLT_READ_SERVICE_ROUTER, c.OLT_READ_SERVICE_ROUTER_EXPECT, c.OLT_READ_SERVICE_ROUTER_EXPECT_WIFI5, c.OLT_READ_SERVICE_ROUTER_EXPECT_2G, c.OLT_READ_SERVICE_ROUTER_EXPECT_MANUAL].some((v) => v.trim())) {
      const filled = writes.filter(([, v]) => v.trim());
      if (filled.length === 0) problems.push(`CAP_PROVISION exige ${writes.map(([k]) => k).join(" ou ")}.`);
      if (c.OLT_WRITE_SERVICE_ROUTER_MANUAL.trim() && /\bonu\s+wifi\b/i.test(c.OLT_WRITE_SERVICE_ROUTER_MANUAL)) problems.push("OLT_WRITE_SERVICE_ROUTER_MANUAL não pode conter comandos Wi-Fi.");
      if (c.OLT_WRITE_SERVICE_ROUTER_MANUAL.trim() && !c.OLT_READ_SERVICE_ROUTER_EXPECT_MANUAL.trim()) problems.push("Modo manual exige OLT_READ_SERVICE_ROUTER_EXPECT_MANUAL próprio.");
      for (const [key, value] of filled) need("CAP_PROVISION", key, value, ["onu", "pppoe_user", "pppoe_password", ...(["OLT_WRITE_SERVICE_ROUTER_2G", "OLT_WRITE_SERVICE_ROUTER_MANUAL"].includes(key) ? [] : ["wifi_ssid_5g"])]);
      need("CAP_PROVISION", "OLT_READ_SERVICE_ROUTER", c.OLT_READ_SERVICE_ROUTER, ["onu"]);
      if (filled.some(([key]) => key !== "OLT_WRITE_SERVICE_ROUTER_MANUAL")) need("CAP_PROVISION", "OLT_READ_SERVICE_ROUTER_EXPECT", c.OLT_READ_SERVICE_ROUTER_EXPECT, [], true);
      for (const key of ["OLT_READ_SERVICE_ROUTER_EXPECT_WIFI5", "OLT_READ_SERVICE_ROUTER_EXPECT_2G", "OLT_READ_SERVICE_ROUTER_EXPECT_MANUAL"] as const) if (c[key].trim()) need("CAP_PROVISION", key, c[key], [], true);
    }
  }
  // "no whitelist phy-id" sem o serial apaga todas as ONUs da PON nesta CLI.
  for (const [name, value] of Object.entries(c))
    if (name.startsWith("OLT_WRITE_") && typeof value === "string" && /no\s+whitelist\s+phy-id(?!\s+\{serial\})/i.test(value))
      problems.push(`${name}: "no whitelist phy-id" sem {serial} logo em seguida remove todas as ONUs da PON; a sequência foi recusada.`);
  return [...new Set(problems)];
}
