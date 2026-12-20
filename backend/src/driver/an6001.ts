import { ParseError, ValidationError } from "./errors.js";
import type { CommandRunner } from "./telnet.js";
import { renderCommands } from "./templates.js";

/**
 * Driver da Intelbras/FiberHome AN6001-G16 (firmware informado RP1300-IB).
 *
 * Os comandos vêm do guia CLI da AN6001-G16. show version, show card info e a whitelist
 * vazia seguem as capturas reais de 2026-12-19 (fixtures/real); as linhas de ONU da
 * whitelist e a óptica ainda são modeladas a partir do guia e precisam de captura real
 * antes de a capacidade correspondente ser ligada.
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
  /** Versão de software; quando as placas divergem, todas as versões separadas por vírgula. */
  firmware: string;
  /** Versões de software distintas reportadas (uma só quando todas as placas coincidem). */
  firmwares: string[];
  hardwareRevision: string | null;
  fields: Record<string, string>;
}

const SEPARATOR = /^[-=+| ]+$/;

/**
 * show version. Formato real (RP1300-IB): "system device version is:<versão>" seguido da
 * tabela CARD / NAME / HARDVER / SOFEVER, uma linha por placa. Também aceita pares
 * "chave: valor" com a versão de software.
 */
export function parseVersion(output: string): VersionInfo {
  const what = "show version";
  const fields: Record<string, string> = {};
  const lines = output.split("\n");
  for (const line of lines) {
    const m = /^\s*([A-Za-z][\w ./-]{1,40}?)\s*[:=]\s*(\S.*?)\s*$/.exec(line);
    if (m) fields[(m[1] as string).toLowerCase()] = m[2] as string;
  }
  const find = (re: RegExp) => Object.entries(fields).find(([k]) => re.test(k))?.[1] ?? null;
  const single = find(/software|firmware/) ?? find(/^version$/);
  if (single) return { firmware: single, firmwares: [single], hardwareRevision: find(/hardware/), fields };

  const h = lines.findIndex((l) => /^\s*card\s+name\s+hardver\s+sofever\s*$/i.test(l));
  if (h < 0) throw new ParseError(`${what}: versão de software não encontrada na resposta.`);
  const hardware: string[] = [];
  const software: string[] = [];
  for (const raw of lines.slice(h + 1)) {
    const line = raw.trim();
    if (line === "" || SEPARATOR.test(line)) continue;
    const cols = line.split(/\s+/);
    const [card, name, hard, soft] = cols;
    if (cols.length !== 4 || !card || !name || !hard || !soft || !/^\d+$/.test(card)) throw new ParseError(`${what}: linha fora do formato da tabela de placas: "${line.slice(0, 60)}".`);
    fields[`card ${card} ${name.toLowerCase()}`] = `${hard} ${soft}`;
    if (!hardware.includes(hard)) hardware.push(hard);
    if (!software.includes(soft)) software.push(soft);
  }
  if (software.length === 0) throw new ParseError(`${what}: nenhuma placa listada na resposta.`);
  return { firmware: software.join(", "), firmwares: software, hardwareRevision: hardware.join(", "), fields };
}

interface Table {
  header: string[];
  rows: string[][];
}

export interface TableOptions {
  /** Colunas (nome em minúsculas) que podem vir em branco; só valem quando há régua de traços. */
  allowEmpty?: RegExp;
  /** Não repetir o conteúdo da linha nas mensagens de erro (tabelas com segredo). */
  hideRows?: boolean;
}

/** Régua de traços logo abaixo do cabeçalho, um grupo por coluna: dá a posição de cada coluna. */
function rulerSpans(line: string, columns: number): [number, number][] | null {
  if (!/^\s*-+(?:\s+-+)+\s*$/.test(line)) return null;
  const spans: [number, number][] = [];
  for (const m of line.matchAll(/-+/g)) spans.push([m.index, m.index + m[0].length]);
  return spans.length === columns ? spans : null;
}

/** Corta a linha pelas posições da régua; texto fora das colunas invalida o corte. */
function sliceByRuler(line: string, spans: [number, number][]): string[] | null {
  const cells: string[] = [];
  let pos = 0;
  for (const [start, end] of spans) {
    if (line.slice(pos, start).trim() !== "") return null;
    cells.push(line.slice(start, end).trim());
    pos = end;
  }
  return line.slice(pos).trim() === "" ? cells : null;
}

/**
 * Tabela com cabeçalho e colunas separadas por espaços. Qualquer linha de dados com
 * número de colunas diferente do cabeçalho invalida a resposta inteira. Antes do cabeçalho
 * só é aceita uma faixa de título entre traços (ex.: "----- Physical Address Whitelist -----").
 * Quando a linha abaixo do cabeçalho é uma régua com um grupo de traços por coluna, uma linha
 * com colunas a menos é cortada pela posição da régua; célula em branco só é aceita nas
 * colunas de `allowEmpty` (ex.: Phy-Pwd vazia no RP1300-IB).
 */
export function parseTable(output: string, what: string, isHeader: (cols: string[]) => boolean, options: TableOptions = {}): Table {
  const lines = output.split("\n").map((l) => l.replace(/\r/g, "").trimEnd());
  let header: string[] | null = null;
  let spans: [number, number][] | null = null;
  let afterHeader = false;
  const rows: string[][] = [];
  let declaredTotal: number | null = null;
  const quote = (line: string) => (options.hideRows ? "" : `: "${line.slice(0, 60)}"`);
  for (const raw of lines) {
    const line = raw.trim();
    const first = afterHeader;
    afterHeader = false;
    if (line === "") continue;
    if (SEPARATOR.test(line)) {
      if (first && header) spans = rulerSpans(raw, header.length);
      continue;
    }
    if (!header && /^-{3,}\s*[A-Za-z][\w ./-]*?\s*-{3,}$/.test(line)) continue;
    const total = /^total\b[^0-9]*(\d+)\s*$/i.exec(line);
    if (total) {
      declaredTotal = Number(total[1]);
      continue;
    }
    let cols = line.split(/\s{1,}|\s*\|\s*/).filter(Boolean);
    if (!header) {
      if (!isHeader(cols.map((c) => c.toLowerCase()))) throw new ParseError(`${what}: linha inesperada antes do cabeçalho: "${line.slice(0, 60)}".`);
      header = cols.map((c) => c.toLowerCase());
      afterHeader = true;
      continue;
    }
    if (cols.length !== header.length) {
      const h = header;
      const cells = spans && cols.length < h.length ? sliceByRuler(raw, spans) : null;
      if (!cells || cells.some((c, i) => c === "" && !options.allowEmpty?.test(h[i] as string)) || cells.some((c) => /\s/.test(c)))
        throw new ParseError(`${what}: linha fora do formato da tabela${quote(line)}.`);
      cols = cells;
    }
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
  /** Serial como a OLT o exibe, só quando difere de `phyId` (ex.: ITBSf1a6f900). */
  phyIdRaw?: string;
}

/** A whitelist traz a senha da ONU: Phy-Pwd pode vir em branco e a linha nunca é citada em erros. */
const PWD_TABLE: TableOptions = { allowEmpty: /^phy-?_?pwd$/, hideRows: true };

/**
 * show whitelist phy-id <frame>/<slot>/<pon>: cadastro físico da PON. Tabela vazia é zero verificado.
 * No formato real a resposta termina com "slot <s> pon <p> item <n>": o rodapé é obrigatório
 * e tem de bater com a PON consultada e com o número de linhas lidas. A coluna Phy-Pwd
 * nunca é devolvida; ela vem em branco quando a ONU foi cadastrada sem senha.
 */
export function parseWhitelist(output: string, expected: PonAddress): WhitelistEntry[] {
  const what = "show whitelist phy-id";
  const lines = output.split("\n");
  let last = lines.length - 1;
  while (last >= 0 && (lines[last] as string).trim() === "") last -= 1;
  const footer = last >= 0 ? /^slot\s+(\d+)\s+pon\s+(\d+)\s+item\s+(\d+)$/i.exec((lines[last] as string).trim()) : null;
  const t = parseTable(footer ? lines.slice(0, last).join("\n") : output, what, (c) => c.some((h) => /^phy-?_?id$|^sn$/.test(h)) && c.some((h) => /^onu-?_?(id)?$/.test(h)), PWD_TABLE);
  if (footer) {
    if (Number(footer[1]) !== expected.slot || Number(footer[2]) !== expected.pon) throw new ParseError(`${what}: a resposta traz ${footer[1]}/${footer[2]}, mas a consulta foi para ${expected.slot}/${expected.pon}.`);
    if (Number(footer[3]) !== t.rows.length) throw new ParseError(`${what}: total declarado (${footer[3]}) difere das linhas lidas (${t.rows.length}); resposta incompleta.`);
  } else if (t.header.some((h) => /^phy-?_?pwd$|^used$/.test(h))) {
    throw new ParseError(`${what}: rodapé "slot/pon/item" ausente; resposta incompleta.`);
  }
  const iSlot = col(t.header, /^slot$/, what);
  const iPon = col(t.header, /^pon$/, what);
  const iOnu = col(t.header, /^onu-?_?(id)?$/, what);
  const iType = col(t.header, /^(onu-?_?)?(type|model)$/, what);
  const iPhy = col(t.header, /^phy-?_?id$|^sn$/, what);
  const seen = new Set<number>();
  return t.rows.map((r) => {
    const slot = Number(r[iSlot]);
    const pon = Number(r[iPon]);
    const onuId = Number(r[iOnu]);
    const raw = r[iPhy] as string;
    const phyId = raw.toUpperCase();
    if (![slot, pon, onuId].every(Number.isInteger) || onuId < 1 || onuId > 128) throw new ParseError(`${what}: endereço inválido na linha "${r[iSlot]} ${r[iPon]} ${r[iOnu]}".`);
    if (slot !== expected.slot || pon !== expected.pon) throw new ParseError(`${what}: a resposta traz ${slot}/${pon}, mas a consulta foi para ${expected.slot}/${expected.pon}.`);
    if (!/^[0-9A-Z]{8,20}$/.test(phyId)) throw new ParseError(`${what}: PHY-ID fora do formato esperado: "${phyId}".`);
    if (seen.has(onuId)) throw new ParseError(`${what}: ONU-ID ${onuId} repetido na resposta.`);
    seen.add(onuId);
    return { slot, pon, onuId, model: r[iType] as string, phyId, ...(raw !== phyId ? { phyIdRaw: raw } : {}) };
  });
}

export interface DiscoveryEntry {
  phyId: string;
  model: string;
  /** Serial como a OLT o exibe, só quando difere de `phyId`. */
  phyIdRaw?: string;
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
    const raw = r[iPhy] as string;
    const phyId = raw.toUpperCase();
    if (!/^[0-9A-Z]{8,20}$/.test(phyId)) throw new ParseError(`${what}: PHY-ID fora do formato esperado: "${phyId}".`);
    if ((iSlot >= 0 && Number(r[iSlot]) !== expected.slot) || (iPon >= 0 && Number(r[iPon]) !== expected.pon)) throw new ParseError(`${what}: a resposta não é da PON ${expected.slot}/${expected.pon} consultada.`);
    if (seen.has(phyId)) throw new ParseError(`${what}: PHY-ID ${phyId} repetido na resposta.`);
    seen.add(phyId);
    return { phyId, model: r[iType] as string, ...(raw !== phyId ? { phyIdRaw: raw } : {}) };
  });
}

/**
 * show card info: uma descrição por placa presente. Formato real (RP1300-IB): faixa com o
 * modelo, tabela CARD / EXIST / CONFIG / DETECT / DETAIL / BLOCK e, depois dela, frases de
 * estado do chassi (temperatura, fonte, ventilador), que não entram no resultado.
 */
export function parseCardInfo(output: string): string[] {
  const what = "show card info";
  const lines = output.split("\n");
  const h = lines.findIndex((l) => /^\s*(slot|card)\b/i.test(l));
  let end = lines.length;
  if (h >= 0) {
    end = h + 1;
    while (end < lines.length && /^(\d|[-=+| ]*$)/.test((lines[end] as string).trim())) end += 1;
    for (const raw of lines.slice(end)) {
      const note = raw.trim();
      if (note !== "" && !/^[A-Za-z][^\n]*\.$/.test(note)) throw new ParseError(`${what}: linha inesperada depois da tabela: "${note.slice(0, 60)}".`);
    }
  }
  const t = parseTable(lines.slice(0, end).join("\n"), what, (c) => c.some((x) => /^(slot|card)$/.test(x)));
  const iExist = t.header.indexOf("exist");
  if (iExist < 0) return t.rows.map((r) => r.join(" "));
  const iCard = col(t.header, /^card$/, what);
  const iDetect = col(t.header, /^detect$/, what);
  const iDetail = col(t.header, /^detail$/, what);
  const present = t.rows.filter((r) => {
    if (r[iExist] !== "YES" && r[iExist] !== "---") throw new ParseError(`${what}: valor inesperado em EXIST: "${r[iExist]}".`);
    return r[iExist] === "YES";
  });
  if (present.length === 0) throw new ParseError(`${what}: nenhuma placa presente na resposta.`);
  return present.map((r) => `${r[iCard]}: ${r[iDetect]} (${r[iDetail]})`);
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
