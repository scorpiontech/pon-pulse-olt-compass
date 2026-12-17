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
}

const RULES: Record<keyof TemplateVars, RegExp> = {
  frame: /^\d{1,2}$/,
  slot: /^\d{1,2}$/,
  pon: /^(?:[1-9]|1[0-6])$/,
  onu: /^(?:[1-9]|[1-9]\d|1[01]\d|12[0-8])$/,
  serial: /^[0-9A-Z]{8,20}$/,
  model: /^[\w.-]{1,32}$/,
  vlan: /^(?:[1-9]\d{0,2}|[1-3]\d{3}|40[0-8]\d|409[0-4])$/,
  lan: /^(?:[1-9]|1\d|2[0-4])$/,
  vlan_mode: /^[\w-]{1,24}$/,
  line_profile: /^[\w.-]{1,64}$/,
};
const TEMPLATE_CHARS = /^[\x20-\x7e]*$/;

function fill(template: string, vars: TemplateVars, escape: (v: string) => string): string {
  if (!TEMPLATE_CHARS.test(template)) throw new ValidationError("Sequência com caracteres não permitidos.");
  return template.replace(/\{(\w+)\}/g, (_m, name: string) => {
    if (!(name in RULES)) throw new ValidationError(`Marcador desconhecido na sequência: {${name}}.`);
    const raw = vars[name as keyof TemplateVars];
    const value = raw === null || raw === undefined ? "" : String(raw);
    if (!RULES[name as keyof TemplateVars].test(value)) throw new ValidationError(`Valor inválido ou ausente para {${name}}.`);
    return escape(value);
  });
}

/** Monta os comandos de uma sequência "cmd1;cmd2". Cada comando só tem caracteres imprimíveis. */
export function renderCommands(template: string, vars: TemplateVars): string[] {
  const cmds = fill(template, vars, (v) => v)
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
}

const SAMPLE: TemplateVars = { frame: 1, slot: 1, pon: 1, onu: 1, serial: "SYNT00000001", model: "MODELO", vlan: 100, lan: 1, vlan_mode: "tag", line_profile: "perfil" };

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
  if (c.CAP_DISCOVERY) need("CAP_DISCOVERY", "OLT_CLI_DISCOVERY", c.OLT_CLI_DISCOVERY, ["pon"]);
  for (const [on, flag] of [[c.CAP_PROVISION, "CAP_PROVISION"], [c.CAP_DEPROVISION, "CAP_DEPROVISION"]] as const) {
    if (!on) continue;
    if (!c.CAP_INVENTORY) problems.push(`${flag} exige CAP_INVENTORY (a releitura usa a whitelist).`);
    if (c.WRITE_HOMOLOGATION_REF.trim().length < 8) problems.push(`${flag} exige WRITE_HOMOLOGATION_REF com a identificação do registro de homologação.`);
    try {
      new RegExp(c.WRITE_FIRMWARE_MATCH);
    } catch {
      problems.push("WRITE_FIRMWARE_MATCH não é uma expressão regular válida.");
    }
    need(flag, "OLT_READ_AUTH_MODE", c.OLT_READ_AUTH_MODE, ["pon"]);
    need(flag, "OLT_READ_AUTH_MODE_EXPECT", c.OLT_READ_AUTH_MODE_EXPECT, [], true);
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
  return [...new Set(problems)];
}
