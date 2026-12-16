import type { TrafficPoint } from "./types.js";

export interface CounterSample {
  /** Instante real da amostra, em ms. */
  t: number;
  ifIndex: number;
  /** ifHCInOctets / ifHCOutOctets (64 bits). */
  inOctets: bigint;
  outOctets: bigint;
  discontinuity?: boolean;
}

/**
 * Taxa = 8 × delta de octetos / delta real de segundos, com o delta em inteiros de
 * 64 bits antes da conversão. Amostra inicial, redução/reinício de contador, mudança
 * de ifIndex, descontinuidade e amostras ausentes viram lacuna (null), nunca 0 bps.
 */
export function computeRates(samples: CounterSample[], expectedStepMs: number): TrafficPoint[] {
  const out: TrafficPoint[] = [];
  let prev: CounterSample | undefined;
  for (const s of samples) {
    const t = new Date(s.t).toISOString();
    let gap: string | null = null;
    if (!prev) gap = "Amostra inicial";
    else if (s.discontinuity) gap = "Descontinuidade de contador";
    else if (s.ifIndex !== prev.ifIndex) gap = "Mudança de ifIndex";
    else if (s.t <= prev.t) gap = "Intervalo de amostra inválido";
    else if (s.inOctets < prev.inOctets || s.outOctets < prev.outOctets)
      gap = "Redução ou reinício de contador";
    else if (s.t - prev.t > expectedStepMs * 2.5) gap = "Amostras ausentes";

    if (gap || !prev) {
      out.push({ t, rxBps: null, txBps: null, gapReason: gap });
    } else {
      const dtMs = BigInt(s.t - prev.t);
      const rx = ((s.inOctets - prev.inOctets) * 8n * 1000n) / dtMs;
      const tx = ((s.outOctets - prev.outOctets) * 8n * 1000n) / dtMs;
      out.push({ t, rxBps: Number(rx), txBps: Number(tx), gapReason: null });
    }
    prev = s;
  }
  return out;
}
