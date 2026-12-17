import type { Metric, Onu } from "./types";

/** Limite visual: também sinaliza APIs que ainda devolvem qualidade disponível. */
const MAX_OPTICAL_AGE_MS = 20 * 60_000;

export function opticalFreshness(metric: Metric<number>, now = Date.now()): Metric<number> {
  if (metric.quality !== "available" || metric.value === null || !metric.lastValidAt) return metric;
  if (now - Date.parse(metric.lastValidAt) <= MAX_OPTICAL_AGE_MS) return metric;
  return {
    ...metric,
    quality: "stale",
    reason: "Sem leitura óptica nova há mais de 20 minutos; exibindo a última amostra válida.",
  };
}

export function withOpticalFreshness<T extends Onu>(onu: T, now = Date.now()): T {
  return {
    ...onu,
    rxOnuDbm: opticalFreshness(onu.rxOnuDbm, now),
    rxOltDbm: opticalFreshness(onu.rxOltDbm, now),
    txOnuDbm: opticalFreshness(onu.txOnuDbm, now),
  };
}