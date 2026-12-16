import snmp from "net-snmp";
import type { WorkerConfig } from "../config.js";
import { TransportError } from "./errors.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

export const OID = {
  sysUpTime: "1.3.6.1.2.1.1.3.0",
  ifDescr: "1.3.6.1.2.1.2.2.1.2",
  ifOperStatus: "1.3.6.1.2.1.2.2.1.8",
  ifName: "1.3.6.1.2.1.31.1.1.1.1",
  ifHCInOctets: "1.3.6.1.2.1.31.1.1.1.6",
  ifHCOutOctets: "1.3.6.1.2.1.31.1.1.1.10",
  ifHighSpeed: "1.3.6.1.2.1.31.1.1.1.15",
  ifCounterDiscontinuityTime: "1.3.6.1.2.1.31.1.1.1.19",
} as const;

export type SnmpValue = string | number | bigint | null;

export interface SnmpClient {
  /** Valor por OID; null quando o agente responde noSuchObject/noSuchInstance. */
  get(oids: string[]): Promise<Map<string, SnmpValue>>;
  /** Subárvore: índice (sufixo do OID) → valor. */
  walk(oid: string): Promise<Map<string, SnmpValue>>;
  close(): void;
}

/** Counter64 chega como Buffer de até 8 bytes: converte sem perder precisão. */
export function decodeValue(vb: { type: number; value: unknown }): SnmpValue {
  const T = snmp.ObjectType;
  if (vb.type === T.NoSuchObject || vb.type === T.NoSuchInstance || vb.type === T.EndOfMibView || vb.type === T.Null) return null;
  if (vb.type === T.Counter64) {
    const b = vb.value as Buffer;
    return b.length === 0 ? 0n : BigInt(`0x${b.toString("hex")}`);
  }
  if (Buffer.isBuffer(vb.value)) return vb.value.toString("latin1");
  if (typeof vb.value === "number" || typeof vb.value === "bigint" || typeof vb.value === "string") return vb.value;
  return null;
}

const AUTH: Record<string, string> = { sha: "sha", sha256: "sha256", sha512: "sha512", md5: "md5" };
const PRIV: Record<string, string> = { aes: "aes", aes256: "aes256b", des: "des" };

export function createSnmpClient(cfg: WorkerConfig): SnmpClient {
  const options = { port: cfg.SNMP_PORT, timeout: cfg.SNMP_TIMEOUT_MS, retries: 1 };
  const session: any =
    cfg.SNMP_VERSION === "3"
      ? snmp.createV3Session(
          cfg.OLT_HOST,
          {
            name: cfg.SNMP_USER,
            level: snmp.SecurityLevel.authPriv,
            authProtocol: snmp.AuthProtocols[AUTH[cfg.SNMP_AUTH_PROTOCOL] as string],
            authKey: cfg.SNMP_AUTH_KEY,
            privProtocol: snmp.PrivProtocols[PRIV[cfg.SNMP_PRIV_PROTOCOL] as string],
            privKey: cfg.SNMP_PRIV_KEY,
          },
          { ...options, version: snmp.Version3 },
        )
      : snmp.createSession(cfg.OLT_HOST, cfg.SNMP_COMMUNITY, { ...options, version: snmp.Version2c });
  session.on("error", () => undefined);
  const wrap = (e: Error) => new TransportError(`SNMP falhou: ${e.message}`, /timed? ?out/i.test(e.message) ? "timeout" : "closed");

  return {
    get: (oids) =>
      new Promise((resolve, reject) => {
        session.get(oids, (err: Error | null, vbs: any[]) => {
          if (err) return reject(wrap(err));
          const out = new Map<string, SnmpValue>();
          for (const vb of vbs) out.set(vb.oid, snmp.isVarbindError(vb) ? null : decodeValue(vb));
          resolve(out);
        });
      }),
    walk: (oid) =>
      new Promise((resolve, reject) => {
        const out = new Map<string, SnmpValue>();
        session.subtree(
          oid,
          20,
          (vbs: any[]) => {
            for (const vb of vbs) if (!snmp.isVarbindError(vb)) out.set(String(vb.oid).slice(oid.length + 1), decodeValue(vb));
          },
          (err: Error | null) => (err ? reject(wrap(err)) : resolve(out)),
        );
      }),
    close: () => session.close(),
  };
}
