import { describe, expect, it } from "vitest";
import { countsOf, createDemoApi } from "@/lib/olt/demo/adapter";
import { buildDemoState } from "@/lib/olt/demo/state";
import { computeRates } from "@/lib/olt/traffic";
import { opticalFreshness, withOpticalFreshness } from "@/lib/olt/optics";
import { newIdempotencyKey } from "@/lib/olt/idempotency";
import { passwordProblem, userChangeProblem, usernameProblem, authorizeType, onuLabelProblem, customerAccessProblem, profileServiceLabel, resolveServiceVlan, serviceSummary, serviceVlanProblem, vlanChoicesFor, wifiRadioOf } from "@/lib/olt/types";

const s = (t: number, inO: bigint, outO: bigint, ifIndex = 17) => ({ t, ifIndex, inOctets: inO, outOctets: outO });

describe("taxa do uplink", () => {
  it("calcula 8 × delta de octetos / delta real de segundos", () => {
    const pts = computeRates([s(0, 1000n, 500n), s(30_000, 1000n + 3_750_000n, 500n + 375_000n)], 30_000);
    expect(pts[1]).toMatchObject({ rxBps: 1_000_000, txBps: 100_000, gapReason: null });
  });
  it("usa o intervalo real entre amostras", () => {
    const pts = computeRates([s(0, 0n, 0n), s(40_000, 5_000_000n, 0n)], 30_000);
    expect(pts[1]?.rxBps).toBe(1_000_000);
  });
  it("preserva contadores de 64 bits acima de 2^53", () => {
    const base = 18_000_000_000_000_000_000n;
    const pts = computeRates([s(0, base, base), s(30_000, base + 3_750_000n, base)], 30_000);
    expect(pts[1]?.rxBps).toBe(1_000_000);
  });
  it("trata amostra inicial, reinício de contador e troca de ifIndex como lacuna, nunca 0 bps", () => {
    const pts = computeRates(
      [s(0, 9000n, 9000n), s(30_000, 100n, 9500n), s(60_000, 200n, 9600n, 18), s(90_000, 300n, 9700n, 18)],
      30_000,
    );
    expect(pts.map((p) => p.rxBps)).toEqual([null, null, null, expect.any(Number)]);
    expect(pts[0]?.gapReason).toBe("Amostra inicial");
    expect(pts[1]?.gapReason).toBe("Redução ou reinício de contador");
    expect(pts[2]?.gapReason).toBe("Mudança de ifIndex");
  });
  it("trata amostras ausentes como lacuna", () => {
    const pts = computeRates([s(0, 0n, 0n), s(120_000, 9000n, 9000n)], 30_000);
    expect(pts[1]).toMatchObject({ rxBps: null, gapReason: "Amostras ausentes" });
  });
});

describe("inventário", () => {
  const state = buildDemoState(Date.UTC(2026, 11, 16, 19, 0));
  it("online, offline e desconhecidas particionam as autorizadas", () => {
    const c = countsOf(state.onus);
    expect(c.online + c.offline + c.unknown).toBe(c.authorized);
    expect(c.authorized).toBeGreaterThan(0);
  });
  it("descobertas pendentes ficam fora das autorizadas", () => {
    const serials = new Set(state.onus.map((o) => o.serial));
    expect(state.discoveries.some((d) => serials.has(d.serial))).toBe(false);
  });
  it("ONU sem leitura devolve null com motivo, nunca 0 dBm", () => {
    const offline = state.onus.filter((o) => o.status === "offline");
    expect(offline.length).toBeGreaterThan(0);
    for (const o of offline) {
      expect(o.rxOnuDbm.value).toBeNull();
      expect(o.rxOnuDbm.reason).toBeTruthy();
    }
  });
  it("PON sem coleta mantém o último inventário como desatualizado; PON vazia verificada mostra zero", async () => {
    const pons = await createDemoApi().getPons();
    const stale = pons.find((p) => p.number === 12);
    const empty = pons.find((p) => p.number === 16);
    expect(stale?.counts.quality).toBe("stale");
    expect(stale?.counts.value?.authorized).toBeGreaterThan(0);
    expect(empty?.counts).toMatchObject({ quality: "available", value: { authorized: 0 } });
  });
});

describe("qualidade óptica e alarmes", () => {
  const now = Date.UTC(2026, 11, 17, 15);
  const reading = (minutes: number) => ({ value: -21.8, quality: "available" as const, reason: null, source: "Sintética", lastValidAt: new Date(now - minutes * 60_000).toISOString() });

  it("sinaliza óptica com mais de 20 minutos sem alterar o estado online", () => {
    const onu = buildDemoState(now).onus.find((o) => o.status === "online" && o.statusQuality === "available")!;
    const result = withOpticalFreshness({ ...onu, rxOnuDbm: reading(21), rxOltDbm: reading(1) }, now);
    expect(result.status).toBe("online");
    expect(result.statusQuality).toBe("available");
    expect(result.rxOnuDbm).toMatchObject({ quality: "stale", value: -21.8, lastValidAt: reading(21).lastValidAt });
    expect(result.rxOltDbm.quality).toBe("available");
    expect(opticalFreshness(reading(20), now).quality).toBe("available");
  });

  it("preserva ausência de leitura e a qualidade informada pela fonte", () => {
    const absent = { ...reading(40), value: null, quality: "unavailable" as const, reason: "ONU offline" };
    expect(opticalFreshness(absent, now)).toEqual(absent);
    const stale = { ...reading(1), quality: "stale" as const, reason: "Coleta sem resposta" };
    expect(opticalFreshness(stale, now)).toEqual(stale);
  });

  it("violações críticas do perfil geram alarmes críticos, não avisos", () => {
    const state = buildDemoState(now);
    const alarms = state.alarms.filter((a) => a.type === "RX_LOW");
    expect(alarms.length).toBeGreaterThan(0);
    for (const alarm of alarms) {
      expect(alarm.severity).toBe("critical");
      expect(state.onus.find((o) => o.id === alarm.entityId)?.opticalLevel).toBe("critical");
    }
  });

  it("reconhecer mantém o alarme ativo e não normaliza a condição", async () => {
    const api = createDemoApi();
    const alarm = (await api.getAlarms({ state: "active" })).items.find((a) => !a.acknowledgedAt)!;
    const ack = await api.acknowledgeAlarm(alarm.id);
    expect(ack.acknowledgedAt).toBeTruthy();
    expect(ack.clearedAt).toBeNull();
    expect((await api.getAlarms({ state: "active" })).items.some((a) => a.id === alarm.id)).toBe(true);
  });
});

describe("identificação do cliente", () => {
  it("operador edita, pesquisa pelo nome e limpa sem mudar o serial", async () => {
    const api = createDemoApi();
    await api.createSession({ username: "operador", password: "x" });
    const onu = (await api.getOnus({})).items[0]!;
    expect(await api.updateOnuLabel(onu.id, "  João da Silva — Loja 2  ")).toEqual({ label: "João da Silva — Loja 2" });
    expect((await api.getOnu(onu.id)).serial).toBe(onu.serial);
    expect((await api.getOnus({ serial: "joão da silva" })).items.map((o) => o.id)).toContain(onu.id);
    expect(await api.updateOnuLabel(onu.id, "")).toEqual({ label: "" });
  });
  it("visualizador não edita e identificação inválida é recusada", async () => {
    const api = createDemoApi();
    const onu = (await api.getOnus({})).items[0]!;
    await api.createSession({ username: "visualizador", password: "x" });
    await expect(api.updateOnuLabel(onu.id, "Outro cliente")).rejects.toMatchObject({ status: 403 });
    await api.createSession({ username: "admin", password: "x" });
    await expect(api.updateOnuLabel(onu.id, "a".repeat(201))).rejects.toMatchObject({ status: 400 });
    expect(onuLabelProblem("nome\ncomando")).toBeTruthy();
    expect(onuLabelProblem("a".repeat(200))).toBeNull();
    expect(onuLabelProblem("")).toBeNull();
  });
});

describe("operações", () => {
  it("pedido duplicado com a mesma chave gera uma única operação", async () => {
    const api = createDemoApi();
    const [d] = await api.getDiscoveries();
    const p = await api.previewOperation({ kind: "provision", discoveryId: d!.id, profileId: d!.compatibleProfileIds[0]! });
    const a = await api.createOperation({ previewToken: p.previewToken }, "k1");
    const b = await api.createOperation({ previewToken: p.previewToken }, "k1");
    expect(b.id).toBe(a.id);
    expect((await api.getOperations({ search: a.id })).total).toBe(1);
  });
  it("perfil de ONT com PPPoE e Wi-Fi pela OLT exige o acesso do cliente válido; bridge recusa esses dados", async () => {
    const api = createDemoApi();
    const profiles = (await api.getSystem()).profiles;
    const list = await api.getDiscoveries();
    const pick = (type: "router" | "bridge") => {
      const profile = profiles.find((p) => p.serviceType === type && p.homologation === "approved")!;
      return { profile, discovery: list.find((d) => profile.models.includes(d.model))! };
    };
    const customer = { pppoeUser: "cliente@gtech", pppoePassword: "Senha$123", wifiSsid: "Casa_01", wifiSsid5g: "Casa_5G", wifiPassword: "12345678" };
    const r = pick("router");
    const p = await api.previewOperation({ kind: "provision", discoveryId: r.discovery.id, profileId: r.profile.id });
    expect(p.requiresCustomerAccess).toBe(true);
    await expect(api.createOperation({ previewToken: p.previewToken }, "kc1")).rejects.toMatchObject({ code: "customer_required" });
    await expect(api.createOperation({ previewToken: p.previewToken, customer: { ...customer, wifiPassword: "curta" } }, "kc2")).rejects.toMatchObject({ code: "customer_required" });
    await expect(api.createOperation({ previewToken: p.previewToken, customer: { ...customer, pppoePassword: "duas palavras" } }, "kc3")).rejects.toMatchObject({ code: "customer_required" });
    const b = pick("bridge");
    const pb = await api.previewOperation({ kind: "provision", discoveryId: b.discovery.id, profileId: b.profile.id });
    expect(pb.requiresCustomerAccess).toBe(false);
    await expect(api.createOperation({ previewToken: pb.previewToken, customer }, "kc4")).rejects.toMatchObject({ code: "customer_not_applicable" });
    const op = await api.createOperation({ previewToken: p.previewToken, customer }, "kc5");
    expect(JSON.stringify(op)).not.toContain(customer.pppoePassword);
  });
  it("acesso do cliente: só letras, números e pontuação segura, sem espaços", () => {
    const ok = { pppoeUser: "cliente.01@gtech", pppoePassword: "New7anw409$$", wifiSsid: "Casa-01", wifiPassword: "abc12345" };
    expect(customerAccessProblem(ok)).toBeNull();
    expect(customerAccessProblem({ ...ok, wifiPassword: "1234567" })).toMatch(/Senha do Wi-Fi/);
    expect(customerAccessProblem({ ...ok, wifiSsid: "Minha Casa" })).toMatch(/Nome da rede/);
    expect(customerAccessProblem({ ...ok, pppoePassword: "a;b" })).toMatch(/Senha PPPoE/);
    expect(customerAccessProblem({ ...ok, pppoeUser: "quem?" })).toMatch(/Usuário PPPoE/);
    expect(customerAccessProblem(undefined)).toMatch(/Usuário PPPoE/);
  });
  it("dual band exige nome independente do 5 GHz; banda única dispensa esse campo", () => {
    const c = { pppoeUser: "cliente@gtech", pppoePassword: "abc123", wifiSsid: "Casa_2G", wifiPassword: "abc12345" };
    expect(customerAccessProblem(c, "dual_wifi6")).toMatch(/5 GHz/);
    expect(customerAccessProblem({ ...c, wifiSsid5g: "Casa_5G" }, "dual_wifi6")).toBeNull();
    expect(customerAccessProblem({ ...c, wifiSsid5g: "Casa;reboot" }, "dual_wifi5")).toMatch(/5 GHz/);
    expect(customerAccessProblem(c, "single_2g")).toBeNull();
  });
  it("visualizador tem mutações negadas e operador não desprovisiona", async () => {
    const api = createDemoApi();
    const onu = (await api.getOnus({ status: "online" })).items[0]!;
    await api.createSession({ username: "visualizador", password: "x" });
    await expect(api.acknowledgeAlarm("alm_001")).rejects.toMatchObject({ status: 403 });
    await expect(api.refreshOnuOptics(onu.id)).rejects.toMatchObject({ status: 403 });
    await api.createSession({ username: "operador", password: "x" });
    const p = await api.previewOperation({ kind: "deprovision", onuId: onu.id });
    expect(p.blockedReason).toContain("administradores");
    await expect(api.createOperation({ previewToken: p.previewToken, confirmSerial: onu.serial }, "k2")).rejects.toMatchObject({ status: 403 });
  });
  it("serviço, ativação óptica e PPPoE são resultados separados; a remoção guarda o perfil para recuperação", async () => {
    const api = createDemoApi();
    const ops = (await api.getOperations({ pageSize: 100 })).items;
    const done = ops.find((o) => o.kind === "provision" && o.status === "succeeded")!;
    expect(done.checks.service.state).toBe("confirmed");
    expect(done.checks.pppoe.state).toBe("not_checked");
    expect(done.recovery).toBeNull();
    const removed = ops.find((o) => o.kind === "deprovision")!;
    expect(removed.recovery?.profile).toEqual(removed.profile);
    expect(removed.checks.pppoe.state).toBe("not_applicable");
  });
  it("desprovisionar exige o serial do alvo", async () => {
    const api = createDemoApi();
    const onu = (await api.getOnus({ status: "online" })).items[0]!;
    const p = await api.previewOperation({ kind: "deprovision", onuId: onu.id });
    await expect(api.createOperation({ previewToken: p.previewToken, confirmSerial: "ERRADO" }, "k3")).rejects.toMatchObject({ code: "serial_mismatch" });
  });
});

describe("chave de idempotência", () => {
  it("é gerada sem crypto.randomUUID (painel aberto por HTTP) no formato aceito pela API", () => {
    const original = crypto.randomUUID;
    Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true });
    try {
      const a = newIdempotencyKey();
      const b = newIdempotencyKey();
      expect(a).toMatch(/^[\w-]{8,128}$/);
      expect(a).toHaveLength(32);
      expect(a).not.toBe(b);
    } finally {
      Object.defineProperty(crypto, "randomUUID", { value: original, configurable: true });
    }
  });
});

describe("VLAN por porta PON", () => {
  // Rede do usuário: 3001 a 3016 = PON 1 a PON 16; a 1001 é coringa.
  const pon = (n: number) => `pon_${n}`;
  const vlans = [...Array.from({ length: 16 }, (_, i) => ({ vlan: 3001 + i, ponId: pon(i + 1) as string | null })), { vlan: 1001, ponId: null }];

  it("cada porta usa a sua VLAN: 3001 na PON 1 até 3016 na PON 16", () => {
    for (let n = 1; n <= 16; n++) expect(resolveServiceVlan(vlans, pon(n), 100)).toEqual({ vlan: 3000 + n, problem: null });
  });
  it("a 1001 é coringa e vale em qualquer PON; a VLAN de outra PON é recusada", () => {
    for (const n of [1, 7, 16]) expect(resolveServiceVlan(vlans, pon(n), 100, 1001)).toEqual({ vlan: 1001, problem: null });
    expect(vlanChoicesFor(vlans, pon(5)).map((v) => v.vlan)).toEqual([3005, 1001]);
    expect(resolveServiceVlan(vlans, pon(1), 100, 3002)).toMatchObject({ vlan: null, problem: expect.stringMatching(/outra porta PON/) });
    expect(resolveServiceVlan(vlans, pon(1), 100, 2500)).toMatchObject({ vlan: null, problem: expect.stringMatching(/não está cadastrada/) });
    // Com VLAN cadastrada na PON, nem a VLAN do perfil é aceita no lugar.
    expect(resolveServiceVlan(vlans, pon(1), 100, 100).vlan).toBeNull();
  });
  it("PON sem VLAN cadastrada usa a VLAN do perfil, e a coringa continua valendo", () => {
    const only = [{ vlan: 1001, ponId: null }];
    expect(resolveServiceVlan(only, pon(3), 100)).toEqual({ vlan: 100, problem: null });
    expect(resolveServiceVlan(only, pon(3), 100, 100).vlan).toBe(100);
    expect(resolveServiceVlan(only, pon(3), 100, 1001).vlan).toBe(1001);
  });
  it("cadastro aceita só VLAN de 1 a 4094", () => {
    expect(serviceVlanProblem({ vlan: 3001, description: "", ponId: "pon_1" })).toBeNull();
    expect(serviceVlanProblem({ vlan: 1001, description: "Coringa", ponId: null })).toBeNull();
    for (const vlan of [0, 4095, 30.5, Number.NaN]) expect(serviceVlanProblem({ vlan, description: "", ponId: null })).not.toBeNull();
  });
  it("a prévia do provisionamento usa a VLAN da porta, aceita a coringa e bloqueia a de outra porta; só o administrador cadastra", async () => {
    const api = createDemoApi();
    const [d] = await api.getDiscoveries();
    const all = await api.getVlans();
    const own = all.find((v) => v.ponId === d!.ponId)!;
    const other = all.find((v) => v.ponId !== null && v.ponId !== d!.ponId)!;
    const req = { kind: "provision" as const, discoveryId: d!.id, profileId: d!.compatibleProfileIds[0]! };
    expect((await api.previewOperation(req)).vlan).toBe(own.vlan);
    expect(await api.previewOperation({ ...req, vlan: 1001 })).toMatchObject({ vlan: 1001, blockedReason: null });
    expect((await api.previewOperation({ ...req, vlan: other.vlan })).blockedReason).toMatch(/outra porta PON/);
    await expect(api.createVlan({ vlan: own.vlan, description: "", ponId: null })).rejects.toMatchObject({ code: "vlan_exists" });
    await api.createSession({ username: "operador", password: "demo" });
    await expect(api.createVlan({ vlan: 2000, description: "", ponId: null })).rejects.toMatchObject({ status: 403 });
    await expect(api.deleteVlan(own.id)).rejects.toMatchObject({ status: 403 });
  });
});

describe("rádio Wi-Fi da ONT roteada", () => {
  it("só o perfil de ONT roteada tem rádio; sem escolha vale o Wi-Fi 6 de duas bandas", () => {
    expect(wifiRadioOf("router", null)).toBe("dual_wifi6");
    expect(wifiRadioOf("router", "single_2g")).toBe("single_2g");
    expect(wifiRadioOf("bridge", "single_2g")).toBeNull();
    expect(wifiRadioOf("veip", undefined)).toBeNull();
  });
  it("a prévia diz quais bandas a OLT configura: banda única não promete 5 GHz", () => {
    expect(serviceSummary("router", 3001, 1, "single_2g")).toBe("PPPoE na VLAN 3001 e Wi-Fi só em 2,4 GHz (banda única) configurados pela OLT");
    expect(serviceSummary("router", 3001, 1, "dual_wifi5")).toMatch(/Wi-Fi 5 em 2,4 e 5 GHz/);
    expect(serviceSummary("router", 3001, 1)).toMatch(/Wi-Fi 6 em 2,4 e 5 GHz/);
    expect(profileServiceLabel({ serviceType: "router", wifiRadio: "single_2g" })).toMatch(/banda única/);
    expect(profileServiceLabel({ serviceType: "bridge", wifiRadio: null })).toBe("ONU bridge");
  });
  it("demonstração: o perfil de banda única gera prévia só com o Wi-Fi de 2,4 GHz e pede o acesso do cliente", async () => {
    const api = createDemoApi();
    const profile = (await api.getSystem()).profiles.find((p) => p.wifiRadio === "single_2g")!;
    const discovery = (await api.getDiscoveries()).find((d) => profile.models.includes(d.model))!;
    const p = await api.previewOperation({ kind: "provision", discoveryId: discovery.id, profileId: profile.id });
    expect(p.requiresCustomerAccess).toBe(true);
    expect(p.services.join(" ")).toMatch(/Wi-Fi só em 2,4 GHz/);
    expect(p.services.join(" ")).not.toMatch(/5 GHz/);
  });
});

describe("tipo usado na autorização da ONU", () => {
  it("vale o tipo fixado no perfil; sem ele, o tipo que a OLT informou na descoberta", () => {
    expect(authorizeType("5506-SFU", "HG6145E")).toBe("HG6145E");
    expect(authorizeType("5506-SFU", null)).toBe("5506-SFU");
    expect(authorizeType("5506-01-A1", undefined)).toBe("5506-01-A1");
    expect(authorizeType("5506-SFU", "")).toBe("5506-SFU");
  });
  it("demonstração: a prévia avisa o tipo da autorização e o comando usa esse tipo", async () => {
    const api = createDemoApi();
    await api.createSession({ username: "operador", password: "demo" });
    const profile = (await api.getSystem()).profiles.find((p) => p.onuType !== null && p.homologation === "approved")!;
    const discovery = (await api.getDiscoveries()).find((d) => profile.models.includes(d.model))!;
    expect(discovery.model).not.toBe(profile.onuType);
    const p = await api.previewOperation({ kind: "provision", discoveryId: discovery.id, profileId: profile.id });
    expect(p.target.model).toBe(discovery.model);
    expect(p.services.join(" ")).toContain(`Autorizada na OLT como tipo ${profile.onuType} (a OLT informou ${discovery.model})`);
  });
});


describe("HG6145D com Wi-Fi manual", () => {
  it("exige só PPPoE e continua rejeitando credenciais inválidas", () => {
    expect(customerAccessProblem({ pppoeUser: "teste@gtech", pppoePassword: "Teste123" }, "manual")).toBeNull();
    expect(customerAccessProblem({ pppoeUser: "teste@gtech", pppoePassword: "" }, "manual")).not.toBeNull();
    expect(customerAccessProblem({ pppoeUser: "teste;reboot", pppoePassword: "Teste123" }, "manual")).not.toBeNull();
  });
  it("demonstração provisiona sem nomes ou senha de Wi-Fi", async () => {
    const api = createDemoApi();
    const profile = (await api.getSystem()).profiles.find((p) => p.wifiRadio === "manual")!;
    const d = (await api.getDiscoveries()).find((d) => profile.models.includes(d.model))!;
    const preview = await api.previewOperation({ kind: "provision", discoveryId: d.id, profileId: profile.id });
    expect(preview.blockedReason).toBeNull();
    expect(preview.services.join(" ")).toMatch(/Wi-Fi e acesso remoto configurados manualmente/);
    expect(serviceSummary("router", 3001, 1, "manual")).toContain("PPPoE na VLAN 3001 e IPv4/IPv6");
    const op = await api.createOperation({ previewToken: preview.previewToken, customer: { pppoeUser: "teste@gtech", pppoePassword: "Teste123", wifiSsid: "", wifiPassword: "" } }, "manual-test-key-001");
    expect(op.id).toBeTruthy();
  });
});
describe("descoberta sob demanda", () => {
  it("operador solicita nova leitura; repetição imediata e visualizador são bloqueados", async () => {
    const api = createDemoApi();
    await api.createSession({ username: "operador", password: "demo" });
    const before = (await api.getDiscoveries())[0]!.lastSeenAt;
    expect((await api.refreshDiscoveries()).status).toBe("completed");
    expect((await api.getDiscoveries())[0]!.lastSeenAt).not.toBe(before);
    await expect(api.refreshDiscoveries()).rejects.toMatchObject({ status: 429 });
    await api.createSession({ username: "visualizador", password: "demo" });
    await expect(api.refreshDiscoveries()).rejects.toMatchObject({ status: 403 });
  });
});

describe("usuários e perfis de acesso", () => {
  it("usuário: 3 a 32 caracteres minúsculos; senha com ao menos 12 caracteres", () => {
    expect(usernameProblem("joao.silva")).toBeNull();
    for (const bad of ["ab", "Joao", "joao silva", "a".repeat(33)]) expect(usernameProblem(bad), bad).not.toBeNull();
    expect(passwordProblem("12345678901")).toMatch(/12 caracteres/);
    expect(passwordProblem("123456789012")).toBeNull();
  });
  it("administrador não muda o próprio perfil, não se desativa e não redefine a própria senha por aqui", () => {
    expect(userChangeProblem("usr_1", "usr_1", { role: "viewer" })).toMatch(/próprio perfil/);
    expect(userChangeProblem("usr_1", "usr_1", { active: false })).toMatch(/própria conta/);
    expect(userChangeProblem("usr_1", "usr_1", { password: "nova-senha-forte-1" })).toMatch(/Alterar minha senha/);
    expect(userChangeProblem("usr_1", "usr_2", { role: "viewer", active: false })).toBeNull();
    expect(userChangeProblem("usr_1", "usr_2", { password: "curta" })).toMatch(/12 caracteres/);
    expect(userChangeProblem("usr_1", "usr_2", {})).toMatch(/Nenhuma alteração/);
  });
  it("demonstração: só o administrador vê e altera usuários; nome repetido é recusado", async () => {
    const api = createDemoApi();
    const created = await api.createUser({ username: "tecnico.novo", role: "operator", password: "senha-de-campo-1" });
    expect(created).toMatchObject({ username: "tecnico.novo", role: "operator", active: true, lastSeenAt: null });
    expect(created).not.toHaveProperty("password");
    await expect(api.createUser({ username: "tecnico.novo", role: "viewer", password: "senha-de-campo-1" })).rejects.toMatchObject({ status: 409, code: "user_exists" });
    expect(await api.updateUser(created.id, { role: "viewer", active: false })).toMatchObject({ role: "viewer", active: false });
    await expect(api.updateUser("usr_admin", { active: false })).rejects.toMatchObject({ status: 400 });
    for (const user of ["operador", "visualizador"]) {
      await api.createSession({ username: user, password: "x" });
      await expect(api.getUsers(), user).rejects.toMatchObject({ status: 403 });
      await expect(api.createUser({ username: "outro.user", role: "admin", password: "senha-de-campo-1" }), user).rejects.toMatchObject({ status: 403 });
      await expect(api.updateUser(created.id, { role: "admin" }), user).rejects.toMatchObject({ status: 403 });
    }
  });
});
