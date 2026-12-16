import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { fmtBps, fmtDayTime, fmtDbm, fmtTime } from "@/lib/olt/format";
import type { OpticsHistory, TrafficHistory } from "@/lib/olt/types";

const AXIS = { stroke: "var(--muted-foreground)", fontSize: 11, tickLine: false, axisLine: false } as const;
const TIP = {
  contentStyle: { background: "var(--popover)", border: "1px solid var(--border)", borderRadius: 6, fontSize: 12 },
  labelStyle: { color: "var(--muted-foreground)" },
} as const;

function Legend({ items }: { items: [string, string][] }) {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 px-4 pb-3 text-xs text-muted-foreground">
      {items.map(([label, color]) => (
        <li key={label} className="flex items-center gap-1.5">
          <span className="h-0.5 w-4 rounded" style={{ background: color }} />
          {label}
        </li>
      ))}
    </ul>
  );
}

/** Lacunas (null) interrompem a linha: não são ligadas nem desenhadas como zero. */
export function TrafficChart({ data }: { data: TrafficHistory }) {
  const long = data.stepSeconds > 300;
  const rows = data.points.map((p) => ({ t: Date.parse(p.t), rx: p.rxBps, tx: p.txBps }));
  return (
    <div>
      <div className="h-64 w-full px-1 pt-3" role="img" aria-label="Gráfico de tráfego RX e TX do uplink">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={rows} margin={{ top: 4, right: 16, bottom: 0, left: 8 }}>
            <CartesianGrid stroke="var(--border)" strokeDasharray="2 4" vertical={false} />
            <XAxis dataKey="t" type="number" scale="time" domain={["dataMin", "dataMax"]} tickFormatter={(v: number) => (long ? fmtDayTime(v) : fmtTime(v))} minTickGap={48} {...AXIS} />
            <YAxis tickFormatter={(v: number) => fmtBps(v)} width={78} {...AXIS} />
            <Tooltip {...TIP} labelFormatter={(v) => fmtDayTime(Number(v))} formatter={(v, name) => [fmtBps(Number(v)), name === "rx" ? "RX" : "TX"]} />
            <Line dataKey="rx" stroke="var(--chart-1)" strokeWidth={1.6} dot={false} isAnimationActive={false} connectNulls={false} />
            <Line dataKey="tx" stroke="var(--chart-2)" strokeWidth={1.6} dot={false} isAnimationActive={false} connectNulls={false} />
          </LineChart>
        </ResponsiveContainer>
      </div>
      <Legend items={[["RX (entrada no uplink)", "var(--chart-1)"], ["TX (saída no uplink)", "var(--chart-2)"]]} />
    </div>
  );
}

export function OpticsChart({ data }: { data: OpticsHistory }) {
  const long = data.stepSeconds > 900;
  const rows = data.points.map((p) => ({ t: Date.parse(p.t), rxOnu: p.rxOnuDbm, rxOlt: p.rxOltDbm, txOnu: p.txOnuDbm }));
  const names: Record<string, string> = { rxOnu: "RX da ONU", rxOlt: "RX da OLT", txOnu: "TX da ONU" };
  return (
    <div>
      <div className="h-64 w-full px-1 pt-3" role="img" aria-label="Histórico de potência óptica">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={rows} margin={{ top: 4, right: 16, bottom: 0, left: 0 }}>
            <CartesianGrid stroke="var(--border)" strokeDasharray="2 4" vertical={false} />
            <XAxis dataKey="t" type="number" scale="time" domain={["dataMin", "dataMax"]} tickFormatter={(v: number) => (long ? fmtDayTime(v) : fmtTime(v))} minTickGap={48} {...AXIS} />
            <YAxis domain={[-32, 6]} ticks={[-30, -25, -20, -15, -10, -5, 0, 5]} unit=" dBm" width={64} {...AXIS} />
            <Tooltip {...TIP} labelFormatter={(v) => fmtDayTime(Number(v))} formatter={(v, name) => [fmtDbm(Number(v)), names[String(name)] ?? String(name)]} />
            <ReferenceLine y={data.thresholds.rxOnuCritDbm} stroke="var(--destructive)" strokeDasharray="4 4" strokeOpacity={0.6} />
            <Line dataKey="rxOnu" stroke="var(--chart-1)" strokeWidth={1.6} dot={false} isAnimationActive={false} connectNulls={false} />
            <Line dataKey="rxOlt" stroke="var(--chart-3)" strokeWidth={1.6} dot={false} isAnimationActive={false} connectNulls={false} />
            <Line dataKey="txOnu" stroke="var(--chart-4)" strokeWidth={1.6} dot={false} isAnimationActive={false} connectNulls={false} />
          </LineChart>
        </ResponsiveContainer>
      </div>
      <Legend
        items={[
          ["RX da ONU", "var(--chart-1)"],
          ["RX da OLT (para esta ONU)", "var(--chart-3)"],
          ["TX da ONU", "var(--chart-4)"],
          [`Limite crítico RX da ONU (${fmtDbm(data.thresholds.rxOnuCritDbm)})`, "var(--destructive)"],
        ]}
      />
    </div>
  );
}
