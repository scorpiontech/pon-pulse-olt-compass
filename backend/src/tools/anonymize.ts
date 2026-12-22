import { createHash } from "node:crypto";

const pseudo = (v: string, len: number) => createHash("sha256").update(v).digest("hex").toUpperCase().slice(0, len);

/**
 * Em tabelas com régua de traços, troca por *** o conteúdo das colunas de senha e de
 * identificação lógica (Phy-Pwd, LogicId, LogicPwd), mantendo a largura da coluna.
 */
function maskSecretColumns(text: string): string {
  const lines = text.split("\n");
  let spans: [number, number][] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const next = lines[i + 1] ?? "";
    if (/pwd/i.test(line) && /^\s*-+(?:\s+-+)+\s*$/.test(next)) {
      spans = [...next.matchAll(/-+/g)].map((m): [number, number] => [m.index, m.index + m[0].length]).filter(([s, e]) => /pwd|logic-?_?id/i.test(line.slice(s, e)));
      i += 1;
      continue;
    }
    if (spans.length === 0) continue;
    if (line.trim() === "" || /^\s*-/.test(line)) {
      spans = [];
      continue;
    }
    let masked = line;
    for (const [s, e] of spans) if (masked.slice(s, e).trim() !== "") masked = masked.slice(0, s) + "***".padEnd(e - s) + masked.slice(e);
    lines[i] = masked;
  }
  return lines.join("\n");
}

/** Troca seriais/PHY-IDs, MACs e IPs por pseudônimos estáveis e mascara senhas, mantendo o formato da saída. */
export function anonymize(text: string): string {
  return maskSecretColumns(text)
    .replace(/(\bwpakey\s+)\S+/gi, "$1***")
    .replace(/(\bpppoe\s+pro\w*\s+\S+\s+)\S+\s+\S+/gi, "$1*** ***")
    .replace(/(\bpppoe\s+(?:user|pwd)\s*:\s*)\S+/gi, "$1***")
    .replace(/\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b/g, (m) => pseudo(m, 12).replace(/(..)(?=.)/g, "$1:"))
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "192.0.2.1")
    .replace(/\b(?=[0-9A-Za-z]*\d)(?=[0-9A-Za-z]*[A-Za-z])[0-9A-Za-z]{10,20}\b/g, (m) => `ANON${pseudo(m, m.length - 4)}`);
}
