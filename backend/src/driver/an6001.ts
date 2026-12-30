import { ParseError, ValidationError } from "./errors.js";
import type { CommandRunner } from "./telnet.js";
import { renderCommands } from "./templates.js";

/**
 * Driver da Intelbras/FiberHome AN6001-G16 (firmware informado RP1300-IB).
 *
 * Os comandos vêm do guia CLI da AN6001-G16. show version, show card info e a whitelist
 * e a lista de não autorizadas seguem as capturas reais de 2026-12-19/20 (fixtures/real);
 * a óptica ainda é modelada a partir do guia e precisa de captura real antes de a
 * capacidade correspondente ser ligada.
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
  /** Histórico de quedas da ONU, consultado em config, fora do contexto da PON. */
  onuState: (a: PonAddress, onuId: number) =>
    `show onu state ${intIn("frame", a.frame, 0, 16)}/${intIn("slot", a.slot, 0, 16)}/${intIn("pon", a.pon, 1, 16)} ${intIn("ONU-ID", onuId, 1, 128)}`,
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
  // Fora da tabela: em tabela com senha, uma linha de dados (começa por número) nunca é citada.
  const quoteLoose = (line: string) => (options.hideRows && /^\s*\d/.test(line) ? "" : `: "${line.trim().slice(0, 80)}"`);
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
      if (!isHeader(cols.map((c) => c.toLowerCase()))) throw new ParseError(`${what}: linha inesperada antes do cabeçalho${quoteLoose(line)}.`);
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
  // Diferencia "a OLT não devolveu nada" de "devolveu algo sem cabeçalho": ajuda a achar a causa.
  // A mensagem leva o começo da resposta: é o único jeito de ver, pela tela, o que a OLT devolveu.
  if (!header) {
    const first = lines.find((l) => l.trim() !== "");
    if (first === undefined) throw new ParseError(`${what}: a OLT devolveu uma resposta vazia.`);
    const shown = quoteLoose(first);
    throw new ParseError(`${what}: cabeçalho da tabela não encontrado${shown ? `; a OLT respondeu${shown}` : ""}.`);
  }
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
 * show whitelist phy-id <frame>/<slot>/<pon>: cadastro físico da PON. Tabela vazia é zero verificado;
 * a faixa de título sozinha também (é o que a OLT devolve sem nenhuma ONU cadastrada).
 * No formato real a resposta termina com "slot <s> pon <p> item <n>": o rodapé é obrigatório
 * e tem de bater com a PON consultada e com o número de linhas lidas. A coluna Phy-Pwd
 * nunca é devolvida; ela vem em branco quando a ONU foi cadastrada sem senha.
 */
export function parseWhitelist(output: string, expected: PonAddress): WhitelistEntry[] {
  const what = "show whitelist phy-id";
  const lines = output.split("\n");
  // Captura real de 2026-12-21 (RP1300-IB): depois de removida a última ONU, a OLT devolve só a
  // faixa de título, sem cabeçalho nem rodapé. Só essa linha exata, sozinha, vale como lista vazia.
  const filled = lines.map((l) => l.replace(/\r/g, "").trim()).filter((l) => l !== "");
  if (filled.length === 1 && /^-{3,}\s*Physical Address Whitelist\s*-{3,}$/i.test(filled[0] as string)) return [];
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

export interface AuthorizationEntry extends WhitelistEntry {
  status: "A" | "P" | "R";
  link: "up" | "down";
  vendor: string;
  realType: string;
}

/** RP1300-IB: valida totais, endereço e término; nunca devolve senhas ou IDs lógicos. */
export function parseAuthorization(output: string, expected: PonAddress): AuthorizationEntry[] {
  const what = "show authorization";
  const lines = output.split("\n").map((l) => l.replace(/\r/g, "").trimEnd());
  const filled = lines.filter((l) => l.trim() !== "");
  if (!EXEC_OK.test(filled[filled.length - 1]?.trim() ?? "") || filled.filter((l) => EXEC_OK.test(l.trim())).length !== 1) throw new ParseError(`${what}: confirmação ausente ou repetida; resposta incompleta.`);
  const total = /^-{3,}\s*ONU Auth Table,\s*Total ITEM\s*=\s*(\d+)\s*-{3,}$/i.exec(filled[0]?.trim() ?? "");
  if (!total) throw new ParseError(`${what}: total de autorização ausente.`);
  const titleRe = /^-{3,}\s*ONU Auth Table,\s*SLOT\s*=\s*(\d+),\s*PON\s*=\s*(\d+),\s*ITEM\s*=\s*(\d+)\s*-{3,}$/i;
  const index = lines.findIndex((l) => titleRe.test(l.trim()));
  for (const line of filled.slice(1)) {
    if (titleRe.test(line.trim()) || EXEC_OK.test(line.trim())) break;
    if (!/^A:\s*Authorized\s+P:\s*Preauthorized\s+R:\s*System Reserved$/i.test(line.trim())) throw new ParseError(`${what}: linha inesperada antes da tabela.`);
  }
  if (index < 0) {
    if (Number(total[1]) === 0) return [];
    throw new ParseError(`${what}: tabela ausente; resposta incompleta.`);
  }
  const title = titleRe.exec(lines[index]?.trim() ?? "")!;
  if (Number(title[1]) !== expected.slot || Number(title[2]) !== expected.pon) throw new ParseError(`${what}: tabela de outra PON.`);
  let t: Table;
  try {
    t = parseTable(lines.slice(index + 1).filter((l) => !EXEC_OK.test(l.trim())).join("\n"), what,
      (c) => c.includes("slot") && c.includes("onu") && c.includes("phyid") && c.includes("st") && c.includes("ost"),
      { allowEmpty: /^(phypwd|logicid|logicpwd)$/, hideRows: true });
  } catch (e) {
    if (e instanceof ParseError) throw new ParseError(`${what}: tabela fora do formato esperado; resposta incompleta.`);
    throw e;
  }
  if (t.rows.length !== Number(total[1]) || t.rows.length !== Number(title[3])) throw new ParseError(`${what}: contagem divergente; resposta incompleta.`);
  const field = (r: string[], name: string) => r[col(t.header, new RegExp(`^${name}$`), what)] ?? "";
  const seen = new Set<number>();
  return t.rows.map((r) => {
    const slot = Number(field(r, "slot"));
    const pon = Number(field(r, "pon"));
    const onuId = Number(field(r, "onu"));
    const raw = field(r, "phyid");
    const phyId = raw.toUpperCase();
    const status = field(r, "st");
    // A CLI do RP1300-IB abrevia o enlace caído como "dn" (captura de 2026-12-21).
    const ost = field(r, "ost");
    const link = ost === "up" ? "up" : ost === "dn" || ost === "down" ? "down" : null;
    if (slot !== expected.slot || pon !== expected.pon || !Number.isInteger(onuId) || onuId < 1 || onuId > 128 || !/^[0-9A-Z]{8,20}$/.test(phyId)) throw new ParseError(`${what}: endereço ou serial inválido.`);
    if (seen.has(onuId)) throw new ParseError(`${what}: ONU-ID repetido.`);
    if (status !== "A" && status !== "P" && status !== "R") throw new ParseError(`${what}: estado de autorização desconhecido.`);
    if (link === null) throw new ParseError(`${what}: estado do enlace desconhecido.`);
    seen.add(onuId);
    return { slot, pon, onuId, model: field(r, "onutype"), phyId, ...(raw !== phyId ? { phyIdRaw: raw } : {}), status, link, vendor: field(r, "vendor"), realType: field(r, "realtype") };
  });
}

const UNAUTH_TITLE = /^-{3,}\s*ONU Unauth Table,\s*SLOT\s*=\s*(\d+),\s*PON\s*=\s*(\d+),\s*ITEM\s*=\s*(\d+)\s*-{3,}$/i;
const EXEC_OK = /^command executes success\.?$/i;
/** A lista de não autorizadas traz senhas da ONU: nunca são devolvidas nem citadas em erros. */
const UNAUTH_TABLE: TableOptions = { allowEmpty: /^(phy-?_?pwd|logic-?_?id|logic-?_?pwd)$/, hideRows: true };

/**
 * Formato real do RP1300-IB para "show discovery <frame>/<slot>" (captura de 2026-12-20): uma
 * seção por PON com ONU pendente, aberta por "----- ONU Unauth Table, SLOT = s, PON = p,
 * ITEM = n -----", e a confirmação "Command executes success." no fim. Devolve as linhas da
 * PON consultada, ou null quando a resposta não é desse formato.
 */
function unauthSections(output: string, expected: PonAddress, what: string): Table[] | null {
  const lines = output.split("\n").map((l) => l.replace(/\r/g, "").trimEnd());
  const filled = lines.filter((l) => l.trim() !== "");
  if (!filled.some((l) => UNAUTH_TITLE.test(l.trim()) || EXEC_OK.test(l.trim()))) return null;
  if (!EXEC_OK.test((filled[filled.length - 1] as string).trim())) throw new ParseError(`${what}: confirmação "Command executes success." ausente; resposta incompleta.`);
  const sections: { pon: number; item: number; body: string[] }[] = [];
  let current: (typeof sections)[number] | null = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (line === "") continue;
    if (EXEC_OK.test(line)) {
      current = null;
      continue;
    }
    const title = UNAUTH_TITLE.exec(line);
    if (title) {
      const slot = Number(title[1]);
      const pon = Number(title[2]);
      if (slot !== expected.slot) throw new ParseError(`${what}: a resposta é do slot ${slot}, mas a consulta foi para o slot ${expected.slot}.`);
      if (pon < 1 || pon > 16) throw new ParseError(`${what}: PON ${pon} fora do intervalo 1–16.`);
      if (sections.some((s) => s.pon === pon)) throw new ParseError(`${what}: PON ${pon} repetida na resposta.`);
      current = { pon, item: Number(title[3]), body: [] };
      sections.push(current);
      continue;
    }
    if (!current) throw new ParseError(`${what}: linha inesperada fora da tabela.`);
    current.body.push(raw);
  }
  const tables: Table[] = [];
  for (const s of sections) {
    if (s.body.length === 0 && s.item === 0) continue;
    const t = parseTable(s.body.join("\n"), what, (c) => c.some((h) => /^phy-?_?id$/.test(h)) && c.some((h) => /^onu-?_?type$/.test(h)), UNAUTH_TABLE);
    if (t.rows.length !== s.item) throw new ParseError(`${what}: a PON ${s.pon} declara ${s.item} item(ns), mas ${t.rows.length} linha(s) foram lidas; resposta incompleta.`);
    if (s.pon === expected.pon) tables.push(t);
  }
  return tables;
}

/**
 * Lista de ONUs não autorizadas de uma PON (comando definido na configuração).
 * No RP1300-IB o comando cobre o slot inteiro e a resposta diz de qual PON é cada seção;
 * uma PON sem seção, em resposta confirmada pela OLT, não tem ONU pendente.
 * No formato genérico (cabeçalho com PHY-ID e tipo) a resposta só vale para a PON quando o
 * comando foi enviado por PON (`perPon`) ou quando traz as colunas slot/PON.
 */
export function parseDiscovery(output: string, expected: PonAddress, perPon = true): DiscoveryEntry[] {
  const what = "descobertas";
  const real = unauthSections(output, expected, what);
  const tables = real ?? [parseTable(output, what, (c) => c.some((h) => /^phy-?_?id$|^sn$/.test(h)) && c.some((h) => /^(type|model)$/.test(h)))];
  const seen = new Set<string>();
  const found: DiscoveryEntry[] = [];
  for (const t of tables) {
    const iPhy = col(t.header, /^phy-?_?id$|^sn$/, what);
    const iType = col(t.header, /^(onu-?_?)?(type|model)$/, what);
    const iSlot = t.header.findIndex((h) => /^slot$/.test(h));
    const iPon = t.header.findIndex((h) => /^pon$/.test(h));
    if (!real && !perPon && (iSlot < 0 || iPon < 0)) throw new ParseError(`${what}: a resposta não diz de qual PON é cada ONU e o comando não foi enviado por PON.`);
    for (const r of t.rows) {
      const raw = r[iPhy] as string;
      const phyId = raw.toUpperCase();
      if (!/^[0-9A-Z]{8,20}$/.test(phyId)) throw new ParseError(`${what}: PHY-ID fora do formato esperado${real ? "" : `: "${phyId}"`}.`);
      if ((iSlot >= 0 && Number(r[iSlot]) !== expected.slot) || (iPon >= 0 && Number(r[iPon]) !== expected.pon)) throw new ParseError(`${what}: a resposta não é da PON ${expected.slot}/${expected.pon} consultada.`);
      if (seen.has(phyId)) throw new ParseError(`${what}: PHY-ID ${phyId} repetido na resposta.`);
      seen.add(phyId);
      found.push({ phyId, model: r[iType] as string, ...(raw !== phyId ? { phyIdRaw: raw } : {}) });
    }
  }
  return found;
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

export interface OnuStateEntry {
  /** Posição na tabela; a 1 é a mais recente. */
  no: number;
  /** Texto da OLT ("Onu loss", "Onu inactive"...); null em "No data". */
  reason: string | null;
  /** Relógio da OLT, que pode estar errado: serve só para ordenar e comparar leituras. */
  lastOffTime: string | null;
  lastOnTime: string | null;
}

/** "2012-1 -19 13:49:4" → "2012-01-19 13:49:04"; a data zerada da OLT é null. */
function oltClock(raw: string, what: string): string | null {
  const m = /^(\d{1,4})\s*-\s*(\d{1,2})\s*-\s*(\d{1,2})\s+(\d{1,2})\s*:\s*(\d{1,2})\s*:\s*(\d{1,2})$/.exec(raw.trim());
  if (!m) throw new ParseError(`${what}: data fora do formato esperado.`);
  const [y, mo, d, h, mi, sec] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  if (y === 0 && mo === 0 && d === 0 && h === 0 && mi === 0 && sec === 0) return null;
  if (y < 1970 || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || sec > 59) throw new ParseError(`${what}: data implausível.`);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${y}-${p(mo)}-${p(d)} ${p(h)}:${p(mi)}:${p(sec)}`;
}

/** Histórico de quedas de uma ONU ("show onu state <frame>/<slot>/<pon> <onu>"), da mais recente para a mais antiga. */
export function parseOnuState(output: string): OnuStateEntry[] {
  const what = "show onu state";
  const lines = output.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.trim() !== "");
  const h = lines.findIndex((l) => /^NO\.\s+Offline-reason\s+last-off-time\s+last-on-time\s*$/i.test(l.trim()));
  if (h < 0) throw new ParseError(`${what}: cabeçalho da tabela não encontrado.`);
  const entries: OnuStateEntry[] = [];
  for (const line of lines.slice(h + 1)) {
    const m = /^(\d+)\s+(\S(?:.*?\S)?)\s{2,}(\d[\d\s-]*?\d\s+\d[\d\s:]*?\d)\s{2,}(\d[\d\s-]*?\d\s+\d[\d\s:]*?\d)\s*$/.exec(line.trim());
    if (!m) throw new ParseError(`${what}: linha fora do formato da tabela.`);
    const no = Number(m[1]);
    if (no !== entries.length + 1) throw new ParseError(`${what}: numeração das linhas fora de ordem; resposta incompleta.`);
    const text = (m[2] as string).replace(/\s+/g, " ");
    if (!/^[A-Za-z][A-Za-z -]*$/.test(text)) throw new ParseError(`${what}: motivo fora do formato esperado.`);
    const reason = /^no data$/i.test(text) ? null : text;
    const lastOffTime = oltClock(m[3] as string, what);
    if (reason !== null && lastOffTime === null) throw new ParseError(`${what}: queda sem horário.`);
    if (reason === null && lastOffTime !== null) throw new ParseError(`${what}: horário de queda sem motivo.`);
    entries.push({ no, reason, lastOffTime, lastOnTime: oltClock(m[4] as string, what) });
  }
  if (entries.length === 0) throw new ParseError(`${what}: tabela sem linhas; resposta incompleta.`);
  return entries;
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
    const out = await this.cli.exec(commands.whitelist(a));
    try {
      return parseWhitelist(out, a);
    } catch (e) {
      // O prompt diz em que modo da CLI a sessão estava: sem ele, uma resposta vazia não tem explicação.
      const prompt = this.cli.lastPrompt;
      if (e instanceof ParseError && prompt) throw new ParseError(`${e.message.replace(/\.$/, "")} (prompt da OLT: "${prompt}").`);
      throw e;
    }
  }

  async authorization(pon: number): Promise<AuthorizationEntry[]> {
    const a = this.address(pon);
    const cmd = `show authorization ${intIn("frame", a.frame, 0, 16)}/${intIn("slot", a.slot, 0, 16)}/${intIn("pon", a.pon, 1, 16)}`;
    return parseAuthorization(await this.cli.exec(cmd), a);
  }

  /** Respostas já lidas nesta sessão: o comando por slot serve às 16 PONs com um único envio. */
  private discoveryOutputs = new Map<string, string>();

  async discoveries(pon: number): Promise<DiscoveryEntry[]> {
    const template = this.settings.discovery;
    if (!template) throw new ValidationError("Leitura de descobertas não configurada.");
    const a = this.address(pon);
    const cmds = renderCommands(template, a);
    const key = cmds.join("\n");
    let out = this.discoveryOutputs.get(key);
    if (out === undefined) {
      out = "";
      for (const cmd of cmds) out += `${await this.cli.exec(cmd)}\n`;
      this.discoveryOutputs.set(key, out);
    }
    return parseDiscovery(out, a, template.includes("{pon}"));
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

  async onuState(pon: number, onuId: number): Promise<OnuStateEntry[]> {
    return parseOnuState(await this.cli.exec(commands.onuState(this.address(pon), onuId)));
  }
}
