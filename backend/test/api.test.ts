import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/api/app.js";
import { createTestDb, createUser, ORIGIN, TEST_DB, type TestDb } from "./helpers.js";

const PASSWORD = "senha-de-teste-123";

describe.skipIf(!TEST_DB)("API local", () => {
  let t: TestDb;
  let app: FastifyInstance;

  async function signIn(username: string) {
    const res = await app.inject({ method: "POST", url: "/api/v1/session", headers: { origin: ORIGIN }, payload: { username, password: PASSWORD } });
    expect(res.statusCode).toBe(200);
    const cookie = String(res.headers["set-cookie"]).split(";")[0] as string;
    return { cookie, csrf: res.json().csrfToken as string, setCookie: String(res.headers["set-cookie"]) };
  }
  const get = (url: string, cookie: string) => app.inject({ method: "GET", url, headers: { cookie } });
  const post = (url: string, s: { cookie: string; csrf: string }, payload: unknown = {}, headers: Record<string, string> = {}) =>
    app.inject({ method: "POST", url, headers: { cookie: s.cookie, "x-csrf-token": s.csrf, origin: ORIGIN, ...headers }, payload: payload as object });

  beforeAll(async () => {
    t = await createTestDb();
    app = await buildApp({ db: t.db, cfg: t.cfg, oltId: t.oltId });
    await createUser(t.db, "leitor", "viewer");
    await createUser(t.db, "operador", "operator");
    await createUser(t.db, "chefe", "admin");
  });
  afterAll(async () => {
    await app.close();
    await t.drop();
  });

  describe("sessão", () => {
    it("exige sessão em todas as rotas de dados", async () => {
      for (const url of ["/dashboard", "/pons", "/onus", "/discoveries", "/alarms", "/uplinks", "/operations", "/system", "/session"])
        expect((await app.inject({ method: "GET", url: `/api/v1${url}` })).statusCode, url).toBe(401);
    });

    it("login devolve cookie HttpOnly, Secure e SameSite=Strict e guarda só o hash do token", async () => {
      const s = await signIn("leitor");
      expect(s.setCookie).toMatch(/HttpOnly/i);
      expect(s.setCookie).toMatch(/Secure/i);
      expect(s.setCookie).toMatch(/SameSite=Strict/i);
      const me = await get("/api/v1/session", s.cookie);
      expect(me.json().user).toMatchObject({ name: "leitor", role: "viewer" });
      const token = s.cookie.split("=")[1] as string;
      const stored = await t.db.query("select encode(token_hash, 'base64') as h from sessions");
      expect(stored.rows.some((r) => r.h.includes(token))).toBe(false);
      const hash = (await t.db.query("select password_hash from users where username = 'leitor'")).rows[0].password_hash;
      expect(hash).toMatch(/^\$argon2id\$/);
    });

    it("senha errada dá 401 com a mesma mensagem de usuário inexistente", async () => {
      const bad = await app.inject({ method: "POST", url: "/api/v1/session", payload: { username: "chefe", password: "errada-errada" } });
      const none = await app.inject({ method: "POST", url: "/api/v1/session", payload: { username: "ninguem", password: "errada-errada" } });
      expect(bad.statusCode).toBe(401);
      expect(none.statusCode).toBe(401);
      expect(bad.json()).toEqual(none.json());
    });

    it("bloqueia o usuário depois do limite de tentativas falhas", async () => {
      await createUser(t.db, "alvo", "viewer");
      for (let i = 0; i < 3; i++) await app.inject({ method: "POST", url: "/api/v1/session", payload: { username: "alvo", password: "errada-errada" } });
      const res = await app.inject({ method: "POST", url: "/api/v1/session", payload: { username: "alvo", password: PASSWORD } });
      expect(res.statusCode).toBe(429);
    });

    it("sair revoga a sessão no servidor", async () => {
      const s = await signIn("leitor");
      const out = await app.inject({ method: "DELETE", url: "/api/v1/session", headers: { cookie: s.cookie, "x-csrf-token": s.csrf, origin: ORIGIN } });
      expect(out.statusCode).toBe(204);
      expect((await get("/api/v1/session", s.cookie)).statusCode).toBe(401);
    });

    it("usuário desativado perde o acesso mesmo com cookie válido", async () => {
      await createUser(t.db, "exfunc", "operator");
      const s = await signIn("exfunc");
      await t.db.query("update users set disabled_at = now() where username = 'exfunc'");
      expect((await get("/api/v1/dashboard", s.cookie)).statusCode).toBe(401);
    });
  });

  describe("mutações", () => {
    it("recusa mutação sem token CSRF ou de outra origem", async () => {
      const s = await signIn("operador");
      const noCsrf = await app.inject({ method: "POST", url: "/api/v1/alarms/alm_1/acknowledge", headers: { cookie: s.cookie, origin: ORIGIN } });
      expect(noCsrf.statusCode).toBe(403);
      expect(noCsrf.json().error.code).toBe("csrf");
      const foreign = await post("/api/v1/alarms/alm_1/acknowledge", s, {}, { origin: "https://evil.example" });
      expect(foreign.json().error.code).toBe("bad_origin");
    });

    it("visualizador tem mutações negadas no servidor e a negativa é auditada", async () => {
      const s = await signIn("leitor");
      for (const url of ["/alarms/alm_1/acknowledge", "/onus/onu_1/optics/refresh", "/operations"]) {
        const res = await post(`/api/v1${url}`, s, { previewToken: "x" }, { "idempotency-key": "chave-0001" });
        expect(res.statusCode, url).toBe(403);
        expect(res.json().error.code).toBe("forbidden");
      }
      const audit = await t.db.query("select count(*)::int as n from audit_log where username = 'leitor' and outcome = 'denied'");
      expect(audit.rows[0].n).toBe(3);
    });

    it("sem prévia válida nada é criado nem enfileirado, nem para administrador", async () => {
      const s = await signIn("chefe");
      const res = await post("/api/v1/operations", s, { previewToken: "qualquer" }, { "idempotency-key": "chave-0002" });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("invalid_preview");
      expect((await t.db.query("select count(*)::int as n from operations")).rows[0].n).toBe(0);
      expect((await t.db.query("select count(*)::int as n from jobs")).rows[0].n).toBe(0);
    });

    it("reconhecer alarme registra o operador e não o normaliza", async () => {
      const id = (
        await t.db.query(
          "insert into alarms (olt_id, dedup_key, severity, source, scope, scope_label, type, type_label, evidence) values ($1, 'k1', 'major', 'teste', 'olt', 'OLT', 'T', 'Teste', 'e') returning id",
          [t.oltId],
        )
      ).rows[0].id;
      const res = await post(`/api/v1/alarms/alm_${id}/acknowledge`, await signIn("operador"));
      expect(res.json()).toMatchObject({ acknowledgedBy: "operador", clearedAt: null });
    });

    it("coleta óptica sob demanda é recusada com o motivo enquanto a capacidade está desligada", async () => {
      const pon = (await t.db.query("select id from pon_ports where number = 1")).rows[0].id;
      const onu = (await t.db.query("insert into onus (olt_id, serial, model, pon_id, onu_number) values ($1, 'SYNT00000B01', 'ONU-B1', $2, 1) returning id", [t.oltId, pon])).rows[0].id;
      const res = await post(`/api/v1/onus/onu_${onu}/optics/refresh`, await signIn("operador"));
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("capability_disabled");
    });
  });

  describe("descoberta sob demanda", () => {
    it("recusa visualizador e capacidade desligada", async () => {
      expect((await post("/api/v1/discoveries/refresh", await signIn("leitor"))).statusCode).toBe(403);
      expect((await post("/api/v1/discoveries/refresh", await signIn("operador"))).statusCode).toBe(409);
    });
    it("enfileira leitura com prioridade, acompanha conclusão e limita repetição", async () => {
      await t.db.query("insert into capabilities (olt_id,id,position,label,kind,state) values ($1,'discoveries',0,'Descobertas','read','verified') on conflict (olt_id,id) do update set state='verified'", [t.oltId]);
      const s = await signIn("operador");
      const timer = setInterval(() => void t.db.query("update jobs set status='done', started_at=now(), finished_at=now() where kind='discovery_refresh' and status='queued'"), 20);
      try {
        const res = await post("/api/v1/discoveries/refresh", s);
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().status).toBe("completed");
        const job = (await t.db.query("select * from jobs where kind='discovery_refresh' order by id desc limit 1")).rows[0];
        expect(job.priority).toBe(10);
        expect(job.requested_by).toBe("operador");
        expect((await post("/api/v1/discoveries/refresh", s)).statusCode).toBe(429);
      } finally { clearInterval(timer); }
    });
  });

  describe("identificação local", () => {
    let onu: number;
    beforeAll(async () => {
      const pon = (await t.db.query("select id from pon_ports where number = 16")).rows[0].id;
      onu = (await t.db.query("insert into onus (olt_id, serial, model, pon_id, onu_number) values ($1, 'SYNTCLIENTE01', 'ONU-B1', $2, 100) returning id", [t.oltId, pon])).rows[0].id;
    });
    it("operador salva nome do cliente em modo somente leitura e a pesquisa encontra nome ou serial", async () => {
      const res = await post(`/api/v1/onus/onu_${onu}/identification`, await signIn("operador"), { label: "  João da Silva — Loja 2  " });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ label: "João da Silva — Loja 2" });
      const reader = await signIn("leitor");
      expect((await get(`/api/v1/onus/onu_${onu}`, reader.cookie)).json().label).toBe("João da Silva — Loja 2");
      for (const needle of ["joão da silva", "syntcliente01"]) {
        const list = (await get(`/api/v1/onus?serial=${encodeURIComponent(needle)}`, reader.cookie)).json();
        expect(list.total).toBe(1);
        expect(list.items[0].id).toBe(`onu_${onu}`);
      }
      expect((await t.db.query("select count(*)::int as n from operations")).rows[0].n).toBe(0);
      expect((await t.db.query("select count(*)::int as n from onu_events where onu_id = $1", [onu])).rows[0].n).toBe(1);
    });
    it("visualizador, visitante e pedido sem CSRF não alteram a identificação", async () => {
      const url = `/api/v1/onus/onu_${onu}/identification`;
      expect((await post(url, await signIn("leitor"), { label: "Outro" })).statusCode).toBe(403);
      expect((await app.inject({ method: "POST", url, payload: { label: "Outro" } })).statusCode).toBe(401);
      const s = await signIn("operador");
      expect((await app.inject({ method: "POST", url, headers: { cookie: s.cookie, origin: ORIGIN }, payload: { label: "Outro" } })).statusCode).toBe(403);
      expect((await get(`/api/v1/onus/onu_${onu}`, s.cookie)).json().label).toBe("João da Silva — Loja 2");
    });
    it("recusa texto inválido e administrador pode limpar a descrição", async () => {
      const s = await signIn("chefe");
      const url = `/api/v1/onus/onu_${onu}/identification`;
      for (const label of ["a".repeat(201), "nome\ncomando", 123]) expect((await post(url, s, { label })).statusCode).toBe(400);
      expect((await post(url, s, { label: "   " })).json()).toEqual({ label: "" });
      expect((await t.db.query("select label from onus where id = $1", [onu])).rows[0].label).toBe("");
      await t.db.query("update onus set removed_at = now() where id = $1", [onu]);
      expect((await post(url, s, { label: "Não deve salvar" })).statusCode).toBe(409);
    });
  });

  describe("cadastro de VLANs", () => {
    const del = (id: string, s: { cookie: string; csrf: string }) => app.inject({ method: "DELETE", url: `/api/v1/vlans/${id}`, headers: { cookie: s.cookie, "x-csrf-token": s.csrf, origin: ORIGIN } });
    it("administrador cadastra a VLAN de uma porta e a coringa; a mesma VLAN não entra duas vezes", async () => {
      const boss = await signIn("chefe");
      const pon1 = (await t.db.query("select id from pon_ports where olt_id = $1 and number = 1", [t.oltId])).rows[0].id;
      const a = await post("/api/v1/vlans", boss, { vlan: 3001, description: " Clientes da PON 1 ", ponId: `pon_${pon1}` });
      expect(a.statusCode, a.body).toBe(201);
      expect(a.json()).toMatchObject({ vlan: 3001, description: "Clientes da PON 1", ponId: `pon_${pon1}`, ponLabel: "1/1/1" });
      const b = await post("/api/v1/vlans", boss, { vlan: 1001, description: "Coringa", ponId: null });
      expect(b.json()).toMatchObject({ vlan: 1001, ponId: null, ponLabel: null });
      const dup = await post("/api/v1/vlans", boss, { vlan: 3001, description: "", ponId: null });
      expect(dup.statusCode).toBe(409);
      expect(dup.json().error.code).toBe("vlan_exists");
      const list = (await get("/api/v1/vlans", (await signIn("leitor")).cookie)).json().items;
      expect(list.map((v: { vlan: number }) => v.vlan)).toEqual([3001, 1001]);
      expect((await t.db.query("select outcome from audit_log where action = 'vlan.create' and target = $1", [a.json().id])).rows[0].outcome).toBe("succeeded");
      expect((await del(a.json().id, boss)).statusCode).toBe(204);
      expect((await del(a.json().id, boss)).statusCode).toBe(404);
      expect((await get("/api/v1/vlans", boss.cookie)).json().items.map((v: { vlan: number }) => v.vlan)).toEqual([1001]);
    });
    it("só administrador altera o cadastro e valores inválidos são recusados", async () => {
      const boss = await signIn("chefe");
      for (const user of ["operador", "leitor"]) {
        const s = await signIn(user);
        expect((await post("/api/v1/vlans", s, { vlan: 3002, description: "", ponId: null })).statusCode, user).toBe(403);
        expect((await del("vln_1", s)).statusCode, user).toBe(403);
      }
      expect((await app.inject({ method: "GET", url: "/api/v1/vlans" })).statusCode).toBe(401);
      for (const body of [{ vlan: 0, description: "", ponId: null }, { vlan: 4095, description: "", ponId: null }, { vlan: 3002, description: "", ponId: "pon_999999" }, { vlan: 3002, description: "x".repeat(81), ponId: null }])
        expect((await post("/api/v1/vlans", boss, body)).statusCode, JSON.stringify(body).slice(0, 60)).toBe(400);
      expect((await t.db.query("select count(*)::int as n from service_vlans where vlan = 3002")).rows[0].n).toBe(0);
    });
  });

  describe("leituras", () => {
    let cookie: string;
    beforeAll(async () => {
      cookie = (await signIn("leitor")).cookie;
    });

    it("sem coleta, o dashboard devolve null com motivo e nunca zero", async () => {
      const d = (await get("/api/v1/dashboard", cookie)).json();
      for (const key of ["inventory", "pendingDiscoveries", "cpu", "agentUptimeSeconds", "systemUptimeSeconds", "reachable"]) {
        expect(d[key].value, key).toBeNull();
        expect(d[key].quality, key).not.toBe("available");
        expect(d[key].reason, key).toBeTruthy();
      }
      expect(d.onuState.quality).toBe("unsupported");
      const pons = (await get("/api/v1/pons", cookie)).json().items;
      expect(pons).toHaveLength(16);
      expect(pons.every((p: { counts: { value: unknown } }) => p.counts.value === null)).toBe(true);
    });

    it("ONU sem leitura óptica devolve null com motivo; estado sem fonte fica desconhecido", async () => {
      const page = (await get("/api/v1/onus?serial=synt00000b", cookie)).json();
      expect(page.total).toBe(1);
      const o = page.items[0];
      expect(o).toMatchObject({ status: "unknown", profileId: null, opticalLevel: null });
      expect(o.rxOnuDbm).toMatchObject({ value: null });
      expect(o.rxOnuDbm.reason).toBeTruthy();
      expect(o.statusQuality).not.toBe("available");
    });

    it("leitura que falhou depois de uma válida mostra null com o horário da última amostra", async () => {
      await t.db.query("insert into capabilities (olt_id, id, label, kind, state) values ($1, 'optics', 'Óptica', 'read', 'verified')", [t.oltId]);
      await t.db.query("update onus set rx_onu_dbm = -20.5, rx_olt_dbm = -22.1, optics_at = now() - interval '1 minute', optics_source = 'teste' where serial = 'SYNT00000B01'");
      let o = (await get("/api/v1/onus?serial=SYNT00000B01", cookie)).json().items[0];
      expect(o.rxOnuDbm).toMatchObject({ value: -20.5, quality: "available" });
      expect(o.txOnuDbm).toMatchObject({ value: null, quality: "unsupported" });
      expect(o.opticalLevel).toBe("ok");
      await t.db.query("update onus set optics_error = 'Timeout aguardando resposta da OLT.' where serial = 'SYNT00000B01'");
      o = (await get("/api/v1/onus?serial=SYNT00000B01", cookie)).json().items[0];
      expect(o.rxOnuDbm).toMatchObject({ value: null, quality: "unavailable", reason: "Timeout aguardando resposta da OLT." });
      expect(o.rxOnuDbm.lastValidAt).toBeTruthy();
      await t.db.query("update onus set optics_error = null, optics_at = now() - interval '3 hours' where serial = 'SYNT00000B01'");
      o = (await get("/api/v1/onus?serial=SYNT00000B01", cookie)).json().items[0];
      expect(o.rxOnuDbm).toMatchObject({ value: -20.5, quality: "stale" });
    });

    it("tráfego: taxa pelo delta de 64 bits, com reinício de contador como lacuna", async () => {
      const u = (await t.db.query("insert into uplinks (olt_id, name, physical_port, if_match, if_index, speed_bps) values ($1, 'XGE 1', 'porta 1', 'xge0/1', 17, 10000000000) returning id", [t.oltId])).rows[0].id;
      await t.db.query("insert into collectors (olt_id, id, label, source, interval_s, enabled) values ($1, 'uplink', 'Uplink', 'SNMP IF-MIB', 30, true)", [t.oltId]);
      const base = 18_000_000_000_000_000_000n;
      const t0 = Math.floor(Date.now() / 30_000) * 30_000 - 5 * 30_000;
      const counters = [base, base + 3_750_000n, base + 7_500_000n, 1000n, 1000n + 37_500_000n];
      for (const [i, c] of counters.entries())
        await t.db.query("insert into traffic_samples (uplink_id, t, if_index, in_octets, out_octets) values ($1, $2, 17, $3, $3)", [u, new Date(t0 + i * 30_000), c.toString()]);
      const url = `/api/v1/uplinks/upl_${u}/traffic?from=${new Date(t0 - 1000).toISOString()}&to=${new Date(t0 + 200_000).toISOString()}`;
      const h = (await get(url, cookie)).json();
      expect(h.points.map((p: { rxBps: number | null }) => p.rxBps)).toEqual([null, 1_000_000, 1_000_000, null, 10_000_000]);
      expect(h.points[3].gapReason).toBe("Redução ou reinício de contador");
      expect(h.speedBps).toBe(10_000_000_000);
    });

    it("valida intervalo de datas e identificadores", async () => {
      const u = (await t.db.query("select id from uplinks limit 1")).rows[0].id;
      expect((await get(`/api/v1/uplinks/upl_${u}/traffic?from=ontem&to=hoje`, cookie)).statusCode).toBe(400);
      expect((await get(`/api/v1/uplinks/upl_${u}/traffic?from=2026-01-01T00:00:00Z&to=2026-03-01T00:00:00Z`, cookie)).json().error.code).toBe("range_too_long");
      expect((await get("/api/v1/onus/1%20or%201=1", cookie)).statusCode).toBe(404);
      expect((await get("/api/v1/onus?pageSize=5000", cookie)).statusCode).toBe(400);
    });

    it("configuração informa modo real, somente leitura", async () => {
      const s = (await get("/api/v1/system", cookie)).json();
      expect(s).toMatchObject({ mode: "real", writeMode: "read_only" });
    });
  });
  describe("usuários do painel", () => {
    const patch = (id: string, s: { cookie: string; csrf: string }, payload: object) =>
      app.inject({ method: "PATCH", url: `/api/v1/users/${id}`, headers: { cookie: s.cookie, "x-csrf-token": s.csrf, origin: ORIGIN }, payload });
    const tryLogin = (username: string, password: string) => app.inject({ method: "POST", url: "/api/v1/session", headers: { origin: ORIGIN }, payload: { username, password } });

    it("só o administrador lista, cria e altera usuários; a negativa é auditada", async () => {
      for (const user of ["leitor", "operador"]) {
        const s = await signIn(user);
        expect((await get("/api/v1/users", s.cookie)).statusCode, user).toBe(403);
        expect((await post("/api/v1/users", s, { username: "intruso", role: "admin", password: "senha-bem-comprida-1" })).statusCode, user).toBe(403);
        expect((await patch("usr_1", s, { role: "admin" })).statusCode, user).toBe(403);
      }
      expect((await app.inject({ method: "GET", url: "/api/v1/users" })).statusCode).toBe(401);
      expect((await t.db.query("select count(*)::int as n from users where username = 'intruso'")).rows[0].n).toBe(0);
      expect((await t.db.query("select count(*)::int as n from audit_log where action like '%usuários' and outcome = 'denied'")).rows[0].n).toBe(6);
    });

    it("cria usuário que consegue entrar; resposta e auditoria não trazem a senha; nome repetido dá 409", async () => {
      const boss = await signIn("chefe");
      const res = await post("/api/v1/users", boss, { username: " Tecnico.Campo ", role: "operator", password: "senha-de-campo-123" });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ username: "tecnico.campo", role: "operator", active: true, lastSeenAt: null });
      expect(res.body).not.toContain("senha-de-campo");
      expect((await tryLogin("tecnico.campo", "senha-de-campo-123")).json().user.role).toBe("operator");
      expect((await post("/api/v1/users", boss, { username: "tecnico.campo", role: "viewer", password: "senha-de-campo-123" })).json().error.code).toBe("user_exists");
      for (const body of [{ username: "ab", role: "viewer", password: "senha-de-campo-123" }, { username: "curta.senha", role: "viewer", password: "12345678901" }, { username: "papel.ruim", role: "root", password: "senha-de-campo-123" }])
        expect((await post("/api/v1/users", boss, body)).statusCode, body.username).toBe(400);
      const list = (await get("/api/v1/users", boss.cookie)).json().items as { username: string; lastSeenAt: string | null }[];
      expect(list.find((u) => u.username === "tecnico.campo")?.lastSeenAt).not.toBeNull();
      expect(JSON.stringify(list)).not.toMatch(/argon2|password/i);
      const audit = await t.db.query("select detail::text as d from audit_log where action like 'user.%'");
      expect(audit.rows.map((r) => r.d).join()).not.toContain("senha-de-campo");
    });

    it("mudar o perfil vale na hora; desativar e redefinir a senha derrubam as sessões abertas", async () => {
      const boss = await signIn("chefe");
      const made = await post("/api/v1/users", boss, { username: "muda.perfil", role: "viewer", password: "senha-original-123" });
      const id = made.json().id as string;
      const s = { cookie: String((await tryLogin("muda.perfil", "senha-original-123")).headers["set-cookie"]).split(";")[0] as string };
      expect((await patch(id, boss, { role: "operator" })).json().role).toBe("operator");
      expect((await get("/api/v1/session", s.cookie)).json().user.role).toBe("operator");

      expect((await patch(id, boss, { password: "senha-redefinida-456" })).statusCode).toBe(200);
      expect((await get("/api/v1/session", s.cookie)).statusCode).toBe(401);
      expect((await tryLogin("muda.perfil", "senha-original-123")).statusCode).toBe(401);
      const again = String((await tryLogin("muda.perfil", "senha-redefinida-456")).headers["set-cookie"]).split(";")[0] as string;

      expect((await patch(id, boss, { active: false })).json().active).toBe(false);
      expect((await get("/api/v1/session", again)).statusCode).toBe(401);
      expect((await tryLogin("muda.perfil", "senha-redefinida-456")).statusCode).toBe(401);
      expect((await patch(id, boss, { active: true })).json().active).toBe(true);
      expect((await tryLogin("muda.perfil", "senha-redefinida-456")).statusCode).toBe(200);
      expect((await patch("usr_999999", boss, { active: false })).statusCode).toBe(404);
      expect((await patch(id, boss, {})).statusCode).toBe(400);
    });

    it("administrador não rebaixa nem desativa a própria conta", async () => {
      const boss = await signIn("chefe");
      const me = (await get("/api/v1/session", boss.cookie)).json().user.id as string;
      for (const body of [{ role: "viewer" }, { active: false }, { password: "outra-senha-forte-1" }]) expect((await patch(me, boss, body)).statusCode, JSON.stringify(body)).toBe(400);
      expect((await t.db.query("select role, disabled_at from users where username = 'chefe'")).rows[0]).toMatchObject({ role: "admin", disabled_at: null });
    });

    it("troca da própria senha exige a senha atual e mantém só a sessão que trocou", async () => {
      await createUser(t.db, "troca.senha", "viewer");
      const a = await signIn("troca.senha");
      const b = await signIn("troca.senha");
      const wrong = await post("/api/v1/session/password", a, { currentPassword: "nao-e-a-senha", newPassword: "minha-nova-senha-1" });
      expect(wrong.statusCode).toBe(400);
      expect(wrong.json().error.code).toBe("wrong_password");
      expect((await post("/api/v1/session/password", a, { currentPassword: PASSWORD, newPassword: "curta" })).statusCode).toBe(400);
      expect((await post("/api/v1/session/password", a, { currentPassword: PASSWORD, newPassword: "minha-nova-senha-1" })).statusCode).toBe(204);
      expect((await get("/api/v1/session", a.cookie)).statusCode).toBe(200);
      expect((await get("/api/v1/session", b.cookie)).statusCode).toBe(401);
      expect((await tryLogin("troca.senha", PASSWORD)).statusCode).toBe(401);
      expect((await tryLogin("troca.senha", "minha-nova-senha-1")).statusCode).toBe(200);
    });
  });
});
