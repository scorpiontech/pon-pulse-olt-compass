import type { Quality } from "./types";

const TZ = "America/Sao_Paulo";
const dateTime = new Intl.DateTimeFormat("pt-BR", {
  timeZone: TZ,
  day: "2-digit",
  month: "2-digit",
  year: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
const timeOnly = new Intl.DateTimeFormat("pt-BR", {
  timeZone: TZ,
  hour: "2-digit",
  minute: "2-digit",
});
const dayTime = new Intl.DateTimeFormat("pt-BR", {
  timeZone: TZ,
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});
const num1 = new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const num2 = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 2 });

export function fmtDateTime(iso: string | null | undefined): string {
  return iso ? dateTime.format(new Date(iso)).replace(",", "") : "—";
}
export function fmtTime(iso: string | number): string {
  return timeOnly.format(new Date(iso));
}
export function fmtDayTime(iso: string | number): string {
  return dayTime.format(new Date(iso)).replace(",", "");
}
export function fmtDbm(v: number | null | undefined): string {
  return v === null || v === undefined ? "—" : `${num1.format(v)} dBm`;
}
export function fmtBps(v: number | null | undefined): string {
  if (v === null || v === undefined) return "—";
  if (v >= 1e9) return `${num2.format(v / 1e9)} Gbps`;
  if (v >= 1e6) return `${num2.format(v / 1e6)} Mbps`;
  if (v >= 1e3) return `${num2.format(v / 1e3)} kbps`;
  return `${Math.round(v)} bps`;
}
export function fmtPercent(v: number | null | undefined): string {
  return v === null || v === undefined ? "—" : `${num1.format(v)} %`;
}
export function fmtUptime(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return "—";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return d > 0 ? `${d}d ${h}h ${m}min` : `${h}h ${m}min`;
}
export function fmtAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "—";
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return `há ${s}s`;
  if (s < 3600) return `há ${Math.floor(s / 60)}min`;
  if (s < 86400) return `há ${Math.floor(s / 3600)}h`;
  return `há ${Math.floor(s / 86400)}d`;
}

export const QUALITY_LABEL: Record<Quality, string> = {
  available: "Disponível",
  stale: "Desatualizado",
  unavailable: "Indisponível",
  unsupported: "Não suportado",
};
