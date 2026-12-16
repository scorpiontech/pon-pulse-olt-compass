import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";
import type { ApiConfig } from "../config.js";
import type { Role, Session } from "../contract/types.js";
import type { Db } from "../db.js";
import { HttpError } from "./errors.js";

// Argon2id (algorithm 2) com parâmetros acima do mínimo recomendado pela OWASP.
const ARGON = { algorithm: 2, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;
export const hashPassword = (password: string) => hash(password, ARGON);

// Verificado quando o usuário não existe, para o tempo de resposta não revelar isso.
let dummy: Promise<string> | undefined;
const dummyHash = () => (dummy ??= hashPassword(randomBytes(16).toString("hex")));

const sha256 = (v: string) => createHash("sha256").update(v).digest();
const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 };
export const hasRole = (role: Role, min: Role) => RANK[role] >= RANK[min];

export interface AuthContext {
  tokenHash: Buffer;
  csrfToken: string;
  expiresAt: Date;
  user: { id: number; name: string; role: Role };
}

export function toSession(a: AuthContext): Session {
  return {
    user: { id: `usr_${a.user.id}`, name: a.user.name, role: a.user.role },
    csrfToken: a.csrfToken,
    expiresAt: a.expiresAt.toISOString(),
  };
}

export async function login(
  db: Db,
  cfg: ApiConfig,
  username: string,
  password: string,
  ip: string,
): Promise<{ token: string; auth: AuthContext }> {
  const name = username.trim().toLowerCase();
  const recent = await db.query(
    `select count(*) filter (where username = $1)::int as by_user, count(*) filter (where ip = $2)::int as by_ip
       from login_attempts
      where not success and at > now() - make_interval(mins => $3) and (username = $1 or ip = $2)`,
    [name, ip, cfg.LOGIN_WINDOW_MINUTES],
  );
  const { by_user, by_ip } = recent.rows[0] as { by_user: number; by_ip: number };
  // O limite por IP é maior para não bloquear todo o NAT administrativo por um usuário.
  if (by_user >= cfg.LOGIN_MAX_FAILURES || by_ip >= cfg.LOGIN_MAX_FAILURES * 4)
    throw new HttpError(429, "too_many_attempts", `Muitas tentativas. Aguarde ${cfg.LOGIN_WINDOW_MINUTES} minutos.`);

  const u = (await db.query("select id, username, password_hash, role, disabled_at from users where username = $1", [name])).rows[0];
  const ok = await verify(u ? (u.password_hash as string) : await dummyHash(), password).catch(() => false);
  const success = Boolean(u) && ok && !u.disabled_at;
  await db.query("insert into login_attempts (username, ip, success) values ($1, $2, $3)", [name.slice(0, 64), ip, success]);
  if (!success) throw new HttpError(401, "invalid_credentials", "Usuário ou senha inválidos.");

  const token = randomBytes(32).toString("base64url");
  const csrfToken = randomBytes(24).toString("base64url");
  const expiresAt = new Date(Date.now() + cfg.SESSION_TTL_HOURS * 3600_000);
  const tokenHash = sha256(token);
  await db.query("insert into sessions (token_hash, user_id, csrf_token, ip, expires_at) values ($1, $2, $3, $4, $5)", [
    tokenHash,
    u.id,
    csrfToken,
    ip,
    expiresAt,
  ]);
  return { token, auth: { tokenHash, csrfToken, expiresAt, user: { id: u.id, name: u.username, role: u.role } } };
}

export async function authenticate(db: Db, token: string | undefined): Promise<AuthContext | null> {
  if (!token || token.length > 128) return null;
  const tokenHash = sha256(token);
  const r = await db.query(
    `update sessions s set last_seen_at = now()
       from users u
      where s.token_hash = $1 and u.id = s.user_id and s.revoked_at is null
        and s.expires_at > now() and u.disabled_at is null
  returning s.csrf_token, s.expires_at, u.id, u.username, u.role`,
    [tokenHash],
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    tokenHash,
    csrfToken: row.csrf_token,
    expiresAt: row.expires_at,
    user: { id: row.id, name: row.username, role: row.role },
  };
}

export async function revoke(db: Db, tokenHash: Buffer): Promise<void> {
  await db.query("update sessions set revoked_at = now() where token_hash = $1 and revoked_at is null", [tokenHash]);
}

export function csrfMatches(expected: string, got: unknown): boolean {
  if (typeof got !== "string") return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
}
