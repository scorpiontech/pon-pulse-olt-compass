import { createHash } from "node:crypto";

const pseudo = (v: string, len: number) => createHash("sha256").update(v).digest("hex").toUpperCase().slice(0, len);

/** Troca seriais/PHY-IDs, MACs e IPs por pseudônimos estáveis, mantendo o formato da saída. */
export function anonymize(text: string): string {
  return text
    .replace(/(\bwpakey\s+)\S+/gi, "$1***")
    .replace(/(\bpppoe\s+proxy\s+\S+\s+)\S+\s+\S+/gi, "$1*** ***")
    .replace(/\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b/g, (m) => pseudo(m, 12).replace(/(..)(?=.)/g, "$1:"))
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "192.0.2.1")
    .replace(/\b(?=[0-9A-Za-z]*\d)(?=[0-9A-Za-z]*[A-Za-z])[0-9A-Za-z]{10,20}\b/g, (m) => `ANON${pseudo(m, m.length - 4)}`);
}
