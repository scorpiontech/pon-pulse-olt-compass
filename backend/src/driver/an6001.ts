import { ParseError, ValidationError } from "./errors.js";
import type { CommandRunner } from "./telnet.js";
import { renderCommands } from "./templates.js";

/**
 * Driver da Intelbras/FiberHome AN6001-G16 (firmware informado RP1300-IB).
 *
 * Os comandos vêm do guia CLI da AN6001-G16. Os formatos de resposta abaixo foram
 * modelados a partir do guia e de respostas sintéticas; cada um precisa ser conferido
 * com captura real (fixtures/real) antes de a capacidade correspondente ser ligada.
 * Resposta fora do formato esperado é sempre erro de interpretação.
 */

function intIn(name: string, v: number, min: number, max: number): number {
  if (!Number.isInteger(v) || v < min || v > max) throw new ValidationError(`${name} fora do intervalo ${min}–${max}.`);
  return v;
}

export interface PonAddress {
  frame: number;
  slot: number;
  pon: number;
}

export const commands = {
  version: () => "show version",
  cardInfo: () => "show card info",
  whitelist: (a: PonAddress) => `show whitelist phy-id ${intIn("frame", a.frame, 0, 16)}/${intIn("slot", a.slot, 0, 16)}/${intIn("pon", a.pon, 1, 16)}`,
  /** Entrada no contexto da PON: sintaxe a homologar, por isso vem da configuração. */
  ponContext: (template: string, a: PonAddress) => {
    if (!/^[\w \-/{}]+$/.test(template)) throw new ValidationError("OLT_CLI_PON_CONTEXT contém caracteres não permitidos.");
    return template
      .replace("{frame}", String(intIn("frame", a.frame, 0, 16)))
      .replace("{slot}", String(intIn("slot", a.slot, 0, 16)))
      .replace("{pon}", String(intIn("pon", a.pon, 1, 16)));
  },
  opticalInfo: (onuId: number) => `show onu optical-info ${intIn("ONU-ID", onuId, 1, 128)}`,
  exit: () => "exit",
};

// ---- Interpretação ----

export interface VersionInfo {
  firmware: string;
  hardwareRevision: string | null;
  fields: Record<string, string>;
}

/** Pares "chave: valor" da saída de show version. */
export function parseVersion(output: string): VersionInfo {
  const fields: Record<string, string> = {};
  for (const line of output.split("\n")) {
    const m = /^\s*([A-Za-z][\w ./-]{1,40}?)\s*[:=]\s*(\S.*?)\s*$/.exec(line);
    if (m) fields[(m[1] as string).toLowerCase()] = m[2] as string;
  }
  const find = (re: RegExp) => Object.entries(fields).find(([k]) => re.test(k))?.[1] ?? null;
  const firmware = find(/software|firmware/) ?? find(/^version$/);
  if (!firmware) throw new ParseError("show version: versão de software não encontrada na resposta.");
  return { firmware, hardwareRevision: find(/hardware/), fields };
}

interface Table {
  header: string[];
  rows: string[][];
}

/**
 * Tabela com cabeçalho e colunas separadas por espaços. Qualquer linha de dados com
 * número de colunas diferente do cabeçalho invalida a resposta inteira.
 */
export function parseTable(output: string, what: string, isHeader: (cols: string[]) => boolean): Table {
  const lines = output.split("\n").map((l) => l.trim());
  let header: string[] | null = null;
  const rows: string[][] = [];
  let declaredTotal: number | null = null;
  for (const line of lines) {
    if (line === "" || /^[-=+| ]+$/.test(line)) continue;
    const total = /^total\b[^0-9]*(\d+)\s*$/i.exec(line);
    if (total) {
      declaredTotal = Number(total[1]);
      continue;
    }
    const cols = line.split(/\s{1,}|\s*\|\s*/).filter(Boolean);
    if (!header) {
      if (!isHeader(cols.map((c) => c.toLowerCase()))) throw new ParseError(`${what}: linha inesperada antes do cabeçalho: "${line.slice(0, 60)}".`);
      header = cols.map((c) => c.toLowerCase());
      continue;
    }
    if (cols.length !== header.length) throw new ParseError(`${what}: linha fora do formato da tabela: "${line.slice(0, 60)}".`);
    rows.push(cols);
  }
  if (!header) throw new ParseError(`${what}: cabeçalho da tabela não encontrado.`);
  if (declaredTotal !== null && declaredTotal !== rows.length) throw new ParseError(`${what}: total declarado (${declaredTotal}) difere das linhas lidas (${rows.length}); resposta incompleta.`);
  return { header, rows };
}

const col = (header: string[], aliases: RegExp, what: string): number => {
  const i = header.findIndex((h) => aliases.test(h));
  if (i < 0) throw new ParseError(`${what}: coluna ${aliases.source} ausente.`);
  return i;
};

export interface WhitelistEntry {
  slot: number;
  pon: number;
  onuId: number;
  model: string;
  phyId: string;
}

/** show whitelist phy-id <frame>/<slot>/<pon>: cadastro físico da PON. Tabela vazia é zero verificado. */
export function parseWhitelist(output: string, expected: PonAddress): WhitelistEntry[] {
  const what = "show whitelist phy-id";
  const t = parseTable(output, what, (c) => c.some((h) => /^phy-?_?id$|^sn$/.test(h)) && c.some((h) => /^onu-?_?(id)?$/.test(h)));
  const iSlot = col(t.header, /^slot$/, what);
  const iPon = col(t.header, /^pon$/, what);
  const iOnu = col(t.header, /^onu-?_?(id)?$/, what);
  const iType = col(t.header, /^(type|model)$/, what);
  const iPhy = col(t.header, /^phy-?_?id$|^sn$/, what);
  const seen = new Set<number>();
  return t.rows.map((r) => {
    const slot = Number(r[iSlot]);
    const pon = Number(r[iPon]);
    const onuId = Number(r[iOnu]);
    const phyId = (r[iPhy] as string).toUpperCase();
    if (![slot, pon, onuId].every(Number.isInteger) || onuId < 1 || onuId > 128) throw new ParseError(`${what}: endereço inválido na linha "${r.join(" ")}".`);
    if (slot !== expected.slot || pon !== expected.pon) throw new ParseError(`${what}: a resposta traz ${slot}/${pon}, mas a consulta foi para ${expected.slot}/${expected.pon}.`);
    if (!/^[0-9A-Z]{8,20}$/.test(phyId)) throw new ParseError(`${what}: PHY-ID fora do formato esperado: "${phyId}".`);
    if (seen.has(onuId)) throw new ParseError(`${what}: ONU-ID ${onuId} repetido na resposta.`);
    seen.add(onuId);
    return { slot, pon, onuId, model: r[iType] as string, phyId };
  });
}

export interface DiscoveryEntry {
  phyId: string;
  model: string;
}

/**
 * Lista de ONUs não autorizadas de uma PON (comando definido na configuração, a homologar).
 * Exige as colunas de PHY-ID e de tipo; quando a resposta traz slot/PON, eles têm de bater.
 */
export function parseDiscovery(output: string, expected: PonAddress): DiscoveryEntry[] {
  const what = "descobertas";
  const t = parseTable(output, what, (c) => c.some((h) => /^phy-?_?id$|^sn$/.test(h)) && c.some((h) => /^(type|model)$/.test(h)));
  const iPhy = col(t.header, /^phy-?_?id$|^sn$/, what);
  const iType = col(t.header, /^(type|model)$/, what);
  const iSlot = t.header.findIndex((h) => /^slot$/.test(h));
  const iPon = t.header.findIndex((h) => /^pon$/.test(h));
  const seen = new Set<string>();
  return t.rows.map((r) => {
    const phyId = (r[iPhy] as string).toUpperCase();
    if (!/^[0-9A-Z]{8,20}$/.test(phyId)) throw new ParseError(`${what}: PHY-ID fora do formato esperado: "${phyId}".`);
    if ((iSlot >= 0 && Number(r[iSlot]) !== expected.slot) || (iPon >= 0 && Number(r[iPon]) !== expected.pon)) throw new ParseError(`${what}: a resposta não é da PON ${expected.slot}/${expected.pon} consultada.`);
    if (seen.has(phyId)) throw new ParseError(`${what}: PHY-ID ${phyId} repetido na resposta.`);
    seen.add(phyId);
    return { phyId, model: r[iType] as string };
  });
}

/** show card info: uma descrição por placa. */
export function parseCardInfo(output: string): string[] {
  const t = parseTable(output, "show card info", (c) => c.some((h) => /^(slot|card)$/.test(h)));
  return t.rows.map((r) => r.join(" "));
}

export interface OpticalInfo {
  /** RECV POWER: RX medido na ONU. */
  rxOnuDbm: number;
  /** OLT RECV POWER: RX medido na OLT para esta ONU. */
  rxOltDbm: number;
  /** SEND POWER: TX da ONU; null quando a resposta não traz o campo. */
  txOnuDbm: number | null;
}

/** show onu optical-info <ONU-ID>, no contexto da PON. */
export function parseOpticalInfo(output: string): OpticalInfo {
  const what = "show onu optical-info";
  const values = new Map<string, number>();
  for (const line of output.split("\n")) {
    const m = /^\s*(OLT RECV POWER|RECV POWER|SEND POWER)\s*[:=]?\s*(\S+)\s*(?:\(?\s*dBm\s*\)?)?\s*$/i.exec(line);
    if (!m) continue;
    const key = (m[1] as string).toUpperCase();
    const raw = m[2] as string;
    if (!/^-?\d{1,2}(?:\.\d+)?$/.test(raw)) throw new ParseError(`${what}: valor não numérico em ${key}: "${raw}".`);
    const v = Number(raw);
    if (v < -45 || v > 10) throw new ParseError(`${what}: ${key} fora da faixa plausível (${v} dBm).`);
    if (values.has(key)) throw new ParseError(`${what}: campo ${key} repetido.`);
    values.set(key, v);
  }
  const rxOnu = values.get("RECV POWER");
  const rxOlt = values.get("OLT RECV POWER");
  if (rxOnu === undefined || rxOlt === undefined) throw new ParseError(`${what}: RECV POWER ou OLT RECV POWER ausente na resposta.`);
  return { rxOnuDbm: rxOnu, rxOltDbm: rxOlt, txOnuDbm: values.get("SEND POWER") ?? null };
}

// ---- Leituras ----

export interface DriverSettings {
  frame: number;
  slot: number;
  ponContext: string;
  /** Sequência de leitura das descobertas; ausente enquanto não homologada. */
  discovery?: string;
}

export class An6001Driver {
  constructor(
    private cli: CommandRunner,
    private settings: DriverSettings,
  ) {}

  private address(pon: number): PonAddress {
    return { frame: this.settings.frame, slot: this.settings.slot, pon };
  }

  async identify(): Promise<{ version: VersionInfo; cards: string[] }> {
    const version = parseVersion(await this.cli.exec(commands.version()));
    const cards = parseCardInfo(await this.cli.exec(commands.cardInfo()));
    return { version, cards };
  }

  async whitelist(pon: number): Promise<WhitelistEntry[]> {
    const a = this.address(pon);
    return parseWhitelist(await this.cli.exec(commands.whitelist(a)), a);
  }

  async discoveries(pon: number): Promise<DiscoveryEntry[]> {
    if (!this.settings.discovery) throw new ValidationError("Leitura de descobertas não configurada.");
    const a = this.address(pon);
    let out = "";
    for (const cmd of renderCommands(this.settings.discovery, a)) out += `${await this.cli.exec(cmd)}\n`;
    return parseDiscovery(out, a);
  }

  async opticalInfo(pon: number, onuId: number): Promise<OpticalInfo> {
    await this.cli.exec(commands.ponContext(this.settings.ponContext, this.address(pon)));
    try {
      return parseOpticalInfo(await this.cli.exec(commands.opticalInfo(onuId)));
    } finally {
      // Sempre sai do contexto da PON, para o próximo comando partir do mesmo modo.
      await this.cli.exec(commands.exit()).catch(() => undefined);
    }
  }
}
