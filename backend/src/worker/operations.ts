import { authorizeType } from "../contract/types.js";
import type { CustomerAccess, OperationChecks, OperationKind, OperationStatus, ServiceType, StepStatus, WifiRadio } from "../contract/types.js";
import { tx, type Db } from "../db.js";
import { commands, parseVersion, parseWhitelist, parseDiscovery, type OpticalInfo, type WhitelistEntry } from "../driver/an6001.js";
import { DeviceError, ParseError, TransportError, ValidationError } from "../driver/errors.js";
import type { CommandRunner } from "../driver/telnet.js";
import { redactSecrets, renderCommands, renderPattern, serviceTemplates, type TemplateVars, type WriteSettingsInput } from "../driver/templates.js";
import { PPPOE_NOTE, type StepKey } from "../operations/plan.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

/** Executa uma função com a sessão Telnet da vez; em erro a sessão é descartada por quem a fornece. */
export type RunCli = <T>(fn: (cli: CommandRunner) => Promise<T>) => Promise<T>;

export interface OperationDeps {
  db: Db;
  oltId: number;
  cli: RunCli;
  settings: WriteSettingsInput & { OLT_PON_FRAME: number; OLT_PON_SLOT: number };
  /** Leitura óptica da ONU, quando a capacidade está ligada. */
  optics: ((pon: number, onuId: number) => Promise<OpticalInfo>) | null;
  /** Motivo exibido no estado de uma ONU recém-inventariada. */
  stateReason: string;
}

/** A etapa falhou de forma conhecida: nada mais é enviado. */
class Fail extends Error {
  constructor(
    message: string,
    /** Parte da sequência desta etapa já tinha sido aceita pela OLT. */
    public partial = false,
  ) {
    super(message);
  }
}
/** O resultado não pôde ser comprovado por leitura. */
class Review extends Error {}

const SOURCE = "Operação do painel";
const short = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 400);
type Probe = "applied" | "absent";
interface StepResult {
  status: Extract<StepStatus, "ok" | "skipped">;
  detail: string;
}

/**
 * Leitura não altera a OLT: uma queda de sessão ou uma resposta que não pôde ser interpretada
 * (ex.: resposta vazia logo depois de uma escrita) permite uma nova tentativa, em sessão nova.
 * Se a segunda também falhar, o erro segue adiante; nunca vira lista vazia.
 */
async function read<T>(deps: OperationDeps, fn: (cli: CommandRunner) => Promise<T>): Promise<T> {
  try {
    return await deps.cli(fn);
  } catch (e) {
    if (!(e instanceof TransportError) && !(e instanceof ParseError)) throw e;
    return deps.cli(fn);
  }
}
async function readText(deps: OperationDeps, template: string, vars: TemplateVars): Promise<string> {
  const cmds = renderCommands(template, vars);
  return read(deps, async (cli) => {
    let out = "";
    for (const c of cmds) out += `${await cli.exec(c)}\n`;
    return out;
  });
}

/**
 * Executa (ou retoma) uma operação. Cada etapa é gravada antes e depois de rodar; etapas já
 * concluídas não são repetidas. Depois de uma queda de sessão ou reinício do worker durante
 * uma escrita, a OLT é relida antes de qualquer novo envio.
 */
export async function runOperation(deps: OperationDeps, opId: number): Promise<OperationStatus> {
  const { db, settings } = deps;
  const op = (
    await db.query(
      `select o.*, p.number as pon_number, p.label as pon_label, coalesce(o.vlan, pv.vlan) as vlan, pv.lan_port, pv.vlan_mode, pv.line_profile, pv.service_type, pv.wifi_radio, pv.onu_type
         from operations o join pon_ports p on p.id = o.pon_id
         left join profile_versions pv on pv.profile_id = o.profile_id and pv.version = o.profile_version
        where o.id = $1 and o.olt_id = $2`,
      [opId, deps.oltId],
    )
  ).rows[0] as Row | undefined;
  if (!op) throw new Error(`Operação ${opId} não encontrada.`);
  if (op.status !== "queued" && op.status !== "running") return op.status as OperationStatus;
  const kind = op.kind as OperationKind;
  const resumedOp = op.status === "running";
  const steps = (await db.query("select * from operation_steps where operation_id = $1 order by idx", [opId])).rows as Row[];
  const preconditions: string[] = [...(op.preconditions as string[])];
  const recovery: Row | null = op.recovery;
  const checks = op.checks as OperationChecks;

  const address = { frame: settings.OLT_PON_FRAME, slot: settings.OLT_PON_SLOT, pon: op.pon_number as number };
  const customer = op.customer as CustomerAccess | null;
  const vars: TemplateVars = {
    ...address,
    onu: op.onu_number,
    // Nos comandos vai o serial como a OLT o exibe; nas comparações, sempre em maiúsculas.
    serial: op.serial_olt ?? op.serial,
    // O perfil pode fixar o tipo da autorização (ex.: HG6145E no lugar do 5506-SFU sugerido pela OLT).
    model: authorizeType(op.target.model, op.onu_type),
    ...(op.vlan ? { vlan: op.vlan, lan: op.lan_port, vlan_mode: op.vlan_mode, line_profile: op.line_profile } : {}),
    ...(customer ? { pppoe_user: customer.pppoeUser, pppoe_password: customer.pppoePassword, wifi_ssid: customer.wifiSsid, wifi_ssid_5g: customer.wifiSsid5g ?? customer.wifiSsid, wifi_password: customer.wifiPassword } : {}),
  };
  const serial = op.serial as string;
  const onuId = op.onu_number as number;
  const hasProfile = Boolean(op.vlan);
  const service = serviceTemplates(settings, (op.service_type ?? "bridge") as ServiceType, op.wifi_radio as WifiRadio | null);
  /** As senhas do cliente nunca entram em texto gravado (etapas, resumo, auditoria). */
  const secrets = customer ? [customer.pppoePassword, customer.wifiPassword].filter((v) => v.length > 0) : [];
  const scrub = (text: string) => secrets.reduce((t, s) => t.split(s).join("***"), text);
  const rememberSerial = async (raw: string | undefined) => {
    if (!raw || raw === vars.serial) return;
    vars.serial = raw;
    await db.query("update operations set serial_olt = $2 where id = $1", [opId, raw]);
  };

  const setStep = (idx: number, status: StepStatus, detail: string | null, command?: string) =>
    db.query(
      `update operation_steps set status = $3, detail = $4, command = coalesce($5, command),
              started_at = coalesce(started_at, now()), finished_at = case when $3 = 'running' then null else now() end
        where operation_id = $1 and idx = $2`,
      [opId, idx, status, detail === null ? null : scrub(detail), command ?? null],
    );

  async function finish(status: OperationStatus, summary: string, persistence: string): Promise<OperationStatus> {
    const applied = (await db.query("select name from operation_steps where operation_id = $1 and kind = 'write' and status = 'ok' order by idx", [opId])).rows.map((r) => r.name as string);
    await db.query("update operation_steps set status = 'skipped', detail = 'Não executada.' where operation_id = $1 and status = 'pending'", [opId]);
    await db.query(
      // O acesso do cliente é apagado ao encerrar, com qualquer resultado.
      "update operations set status = $2, finished_at = now(), summary = $3, persistence = $4, applied_changes = $5, preconditions = $6, checks = $7, recovery = $8, customer = null where id = $1",
      [opId, status, scrub(summary), persistence, JSON.stringify(applied), JSON.stringify(preconditions), JSON.stringify(checks), recovery ? JSON.stringify(recovery) : null],
    );
    await db.query("insert into audit_log (username, role, action, target, outcome, detail) values ($1, $2, $3, $4, $5, $6)", [
      op!.requested_by_name,
      op!.requested_by_role,
      `operation.${kind}`,
      `op_${opId}`,
      status,
      JSON.stringify({ serial, pon: op!.pon_label, onuId, applied }),
    ]);
    return status;
  }

  // O tipo de escrita pode ter sido desligado depois do pedido.
  const enabled = kind === "provision" ? settings.CAP_PROVISION : settings.CAP_DEPROVISION;
  if (!enabled) {
    const touched = steps.some((s) => s.kind === "write" && s.status !== "pending");
    return touched
      ? finish("needs_review", "Requer revisão: a escrita foi desligada na configuração com a operação em andamento. Confira o estado na OLT antes de qualquer nova tentativa.", "not_confirmed")
      : finish("failed", "Operação cancelada: este tipo de escrita está desligado na configuração local. Nenhum comando foi enviado à OLT.", "not_applicable");
  }
  if (!resumedOp) await db.query("update operations set status = 'running', started_at = now() where id = $1", [opId]);

  // ---- Leituras de estado ----
  async function whitelist(): Promise<{ bySerial: WhitelistEntry | undefined; byId: WhitelistEntry | undefined }> {
    const entries = await read(deps, async (cli) => parseWhitelist(await cli.exec(commands.whitelist(address)), address));
    return { bySerial: entries.find((e) => e.phyId === serial), byId: entries.find((e) => e.onuId === onuId) };
  }
  async function probeAuthorized(): Promise<Probe> {
    const w = await whitelist();
    if (w.byId?.phyId === serial) return "applied";
    if (!w.bySerial && !w.byId) return "absent";
    throw new Review(w.byId ? `O ONU-ID ${onuId} aparece na OLT com o serial ${w.byId.phyId}.` : `O serial aparece na OLT no ONU-ID ${w.bySerial?.onuId}, diferente do reservado.`);
  }
  async function probeRemoved(): Promise<Probe> {
    const w = await whitelist();
    if (!w.bySerial) return "applied";
    if (w.byId?.phyId === serial) return "absent";
    throw new Review(`O serial aparece na OLT no ONU-ID ${w.bySerial.onuId}, diferente do registrado.`);
  }
  const serviceText = () => readText(deps, service.read, vars);
  const probeService = async (): Promise<Probe> => (renderPattern(service.expect, vars).test(await serviceText()) ? "applied" : "absent");
  const hasPersistRead = Boolean(settings.OLT_READ_PERSISTENCE.trim() && settings.OLT_READ_PERSISTENCE_EXPECT.trim());
  const probePersisted = async (): Promise<Probe> =>
    renderPattern(settings.OLT_READ_PERSISTENCE_EXPECT, vars).test(await readText(deps, settings.OLT_READ_PERSISTENCE, vars)) ? "applied" : "absent";

  /** Releitura para decidir depois de uma escrita interrompida; sem resposta clara, exige revisão. */
  async function decide(probe: (() => Promise<Probe>) | null): Promise<Probe> {
    if (!probe) return "absent";
    try {
      return await probe();
    } catch (e) {
      if (e instanceof Review) throw e;
      throw new Review(`A releitura não esclareceu o resultado: ${short(e)}`);
    }
  }

  async function write(idx: number, template: string, probe: (() => Promise<Probe>) | null, resumed: boolean, repeatable = false): Promise<StepResult> {
    let cmds: string[];
    try {
      cmds = renderCommands(template, vars);
    } catch (e) {
      throw new Fail(`Sequência não montada; nenhum comando enviado. ${short(e)}`);
    }
    // O texto gravado na etapa traz as senhas do cliente mascaradas.
    const text = renderCommands(template, vars, true).join(" ; ");
    // Só uma sequência de um comando (ou idempotente, como gravar) pode ser reenviada com segurança.
    const canResend = cmds.length === 1 || repeatable;
    if (resumed) {
      if ((await decide(probe)) === "applied") return { status: "ok", detail: "O worker reiniciou durante esta etapa; a releitura da OLT confirmou que ela foi aplicada." };
      if (!canResend) throw new Review("O worker reiniciou durante esta etapa e a releitura não mostra o resultado completo da sequência.");
    }
    for (let attempt = 0; ; attempt++) {
      let i = 0;
      try {
        await setStep(idx, "running", attempt ? "Reenviando após releitura da OLT." : null, text);
        await deps.cli(async (cli) => {
          for (i = 0; i < cmds.length; i++) await cli.exec(cmds[i] as string);
        });
        return { status: "ok", detail: attempt || resumed ? "Comando aceito pela OLT depois de releitura e reenvio." : "Comandos aceitos pela OLT." };
      } catch (e) {
        if (e instanceof DeviceError) throw new Fail(`${e.message}${i > 0 ? ` Os ${i} comando(s) anteriores desta etapa foram aceitos.` : ""}`, i > 0);
        if (!(e instanceof TransportError)) throw new Review(`Erro inesperado durante a escrita: ${short(e)}`);
        const nothingSent = i === 0 && !e.sent;
        if (nothingSent) {
          if (attempt === 0) continue;
          throw new Fail(`Sem sessão com a OLT; nenhum comando desta etapa foi enviado. ${e.message}`);
        }
        // A sessão caiu depois do envio: só a releitura diz se a etapa valeu.
        if ((await decide(probe)) === "applied") return { status: "ok", detail: "A sessão Telnet caiu depois do envio; a releitura da OLT confirmou que a etapa foi aplicada." };
        if (canResend && attempt === 0) continue;
        throw new Review(`A sessão Telnet caiu depois do envio e a releitura não comprovou o resultado. ${e.message}`);
      }
    }
  }

  async function precheck(): Promise<StepResult> {
    try {
      const version = await read(deps, async (cli) => parseVersion(await cli.exec(commands.version())));
      // Todas as placas têm de estar no firmware homologado, não só uma delas.
      if (!version.firmwares.every((f) => new RegExp(settings.WRITE_FIRMWARE_MATCH).test(f))) throw new Fail(`Firmware "${version.firmware}" diferente do homologado; nenhuma escrita enviada.`);
      preconditions.push(`Firmware lido: ${version.firmware} (registro de homologação: ${settings.WRITE_HOMOLOGATION_REF})`);
      const mode = await readText(deps, settings.OLT_READ_AUTH_MODE, vars);
      if (!renderPattern(settings.OLT_READ_AUTH_MODE_EXPECT, vars).test(mode)) throw new Fail("O modo de autenticação da PON não é o da sequência homologada; nenhuma escrita enviada.");
      preconditions.push("Modo de autenticação da PON igual ao da sequência homologada");
      const w = await whitelist();
      if (kind === "provision") {
        if (w.bySerial) throw new Fail(`O alvo mudou: o serial já está autorizado na OLT (ONU-ID ${w.bySerial.onuId}).`);
        if (w.byId) throw new Fail(`ONU-ID ${onuId} ocupado na OLT pelo serial ${w.byId.phyId}. Gere uma nova prévia.`);
        const found = await read(deps, async (cli) => {
          let out = "";
          for (const c of renderCommands(settings.OLT_CLI_DISCOVERY, address)) out += `${await cli.exec(c)}\n`;
          return parseDiscovery(out, address, settings.OLT_CLI_DISCOVERY.includes("{pon}"));
        });
        const hit = found.find((d) => d.phyId === serial);
        if (!hit) throw new Fail("O alvo mudou: a ONU não aparece mais como descoberta nesta PON.");
        await rememberSerial(hit.phyIdRaw);
        preconditions.push("Serial presente nas descobertas da PON e ausente da whitelist", `ONU-ID ${onuId} livre na OLT`);
        return { status: "ok", detail: "Alvo confere com a prévia." };
      }
      if (!w.bySerial || w.bySerial.onuId !== onuId) throw new Fail(w.bySerial ? `O alvo mudou: o serial está no ONU-ID ${w.bySerial.onuId} na OLT.` : "O alvo mudou: o serial não está mais autorizado nesta PON.");
      await rememberSerial(w.bySerial.phyIdRaw);
      preconditions.push(`Serial, PON e ONU-ID ${onuId} conferem com a OLT`);
      if (recovery) {
        const settingsNow = [`Cadastro na OLT: ${w.bySerial.model}, ONU-ID ${w.bySerial.onuId} em ${op!.pon_label}`];
        try {
          const text = (await serviceText()).trim();
          // A leitura de uma ONT roteada traz a chave do Wi-Fi e a senha PPPoE: saem antes de gravar.
          if (text) settingsNow.push(`Serviço lido antes da remoção: ${redactSecrets(text).replace(/\s+/g, " ").slice(0, 600)}`);
        } catch (e) {
          settingsNow.push(`Serviço não lido antes da remoção: ${short(e)}`);
        }
        recovery["settings"] = [...(recovery["settings"] as string[]), ...settingsNow];
        await db.query("update operations set recovery = $2 where id = $1", [opId, JSON.stringify(recovery)]);
      }
      return { status: "ok", detail: "Alvo confere com a prévia; estado anterior registrado para recuperação." };
    } catch (e) {
      // Nada foi escrito até aqui: qualquer falha de leitura encerra sem alteração.
      if (e instanceof Fail) throw e;
      throw new Fail(`Releitura da OLT falhou; nenhuma escrita enviada. ${short(e)}`);
    }
  }

  async function verify(probe: () => Promise<Probe>, ok: string, missing: string): Promise<StepResult> {
    if ((await decide(probe)) !== "applied") throw new Review(missing);
    return { status: "ok", detail: ok };
  }

  const run: Record<StepKey, (idx: number, resumed: boolean) => Promise<StepResult>> = {
    precheck: () => precheck(),
    authorize: (idx, resumed) => write(idx, settings.OLT_WRITE_AUTHORIZE, probeAuthorized, resumed),
    verify_auth: () => verify(probeAuthorized, `Serial associado ao ONU-ID ${onuId} na whitelist.`, "O comando foi aceito, mas a leitura não mostra o serial associado ao ONU-ID."),
    service: (idx, resumed) => write(idx, service.write, probeService, resumed),
    verify_service: async () => {
      const r = await verify(probeService, "Serviço lido na OLT confere com o perfil.", "O comando foi aceito, mas a leitura não mostra o serviço do perfil.");
      checks.service = { state: "confirmed", detail: "Serviço configurado na OLT, conferido por leitura." };
      return r;
    },
    deauthorize: (idx, resumed) => write(idx, settings.OLT_WRITE_DEAUTHORIZE, probeRemoved, resumed),
    verify_removed: async () => {
      const r = await verify(probeRemoved, "Serial ausente da whitelist da PON.", "O comando foi aceito, mas o serial continua na whitelist.");
      // ONU cadastrada fora do painel não tem perfil: não há serviço conhecido para conferir.
      if (!hasProfile) {
        checks.service = { state: "not_checked", detail: "ONU sem perfil no painel: só a retirada do cadastro foi conferida por leitura." };
        return { status: "ok", detail: `${r.detail} Serviço não conferido (ONU sem perfil no painel).` };
      }
      let left = false;
      let note = "leitura do serviço sem o vínculo";
      try {
        left = (await probeService()) === "applied";
      } catch (e) {
        // A leitura de um perfil "router" pode depender do acesso do cliente, que não é guardado.
        if (e instanceof ValidationError) {
          checks.service = { state: "not_checked", detail: `Cadastro removido; a leitura do serviço não pôde ser montada: ${e.message}` };
          return { status: "ok", detail: `${r.detail} Serviço não conferido: ${e.message}` };
        }
        if (!(e instanceof DeviceError)) throw new Review(`Não foi possível ler o serviço depois da remoção: ${short(e)}`);
        note = `a OLT respondeu à leitura do serviço: ${e.message}`;
      }
      if (left) throw new Review("O serial saiu da whitelist, mas a leitura ainda mostra o serviço configurado.");
      checks.service = { state: "confirmed", detail: `Vínculos removidos (${note}).` };
      return { status: "ok", detail: `${r.detail} Serviço ausente (${note}).` };
    },
    save: (idx, resumed) => write(idx, settings.OLT_WRITE_SAVE, hasPersistRead ? probePersisted : null, resumed, true),
    verify_persist: async () => {
      if (!hasPersistRead) return { status: "skipped", detail: "Sem leitura de persistência homologada: o comando de gravação foi aceito, mas a persistência não foi comprovada." };
      return verify(probePersisted, "Persistência confirmada por leitura.", "A gravação foi aceita, mas a leitura não comprova a persistência.");
    },
  };

  let persistence = "pending";
  for (const s of steps) {
    if (s.status === "ok" || s.status === "skipped") {
      if (s.key === "verify_persist") persistence = s.status === "ok" ? "confirmed" : "not_confirmed";
      continue;
    }
    const resumed = s.status === "running";
    const handler = run[s.key as StepKey];
    try {
      if (!handler) throw new Review(`Etapa desconhecida: ${s.key}.`);
      if (!resumed || s.kind !== "write") await setStep(s.idx, "running", null);
      const r = await handler(s.idx, resumed && s.kind === "write");
      await setStep(s.idx, r.status, r.detail);
      if (s.key === "verify_persist") persistence = r.status === "ok" ? "confirmed" : "not_confirmed";
    } catch (e) {
      const wroteBefore = steps.some((x) => x.kind === "write" && (x.status === "ok" || x.idx < s.idx));
      if (e instanceof Fail) {
        const wrote = wroteBefore || e.partial;
        await setStep(s.idx, "failed", e.message);
        const tail = !wrote || s.key === "precheck"
          ? "Nenhuma alteração foi feita na OLT."
          : kind === "provision"
            ? "As alterações já aplicadas permanecem na OLT: a ONU pode estar autorizada sem o serviço completo. Confira e, se preciso, desprovisione."
            : "As alterações já aplicadas permanecem na OLT. Confira o estado antes de repetir.";
        return finish("failed", `${kind === "provision" ? "Provisionamento" : "Desprovisionamento"} interrompido na etapa ${s.idx}: ${e.message} ${tail}`, wrote && s.key !== "precheck" ? "not_confirmed" : "not_applicable");
      }
      await setStep(s.idx, "indeterminate", short(e));
      return finish("needs_review", `Requer revisão: o resultado da etapa ${s.idx} não pôde ser comprovado por leitura. ${short(e)} Confira o estado na OLT antes de qualquer nova tentativa.`, "not_confirmed");
    }
  }

  // ---- Sucesso: reflete no inventário do painel ----
  const eventNote = `Operação op_${opId}`;
  if (kind === "provision") {
    const onuRef = await tx(db, async (c) => {
      const active = (await c.query("select id from onus where olt_id = $1 and serial = $2 and removed_at is null", [deps.oltId, serial])).rows[0];
      const old = active ? null : (await c.query("select id from onus where olt_id = $1 and serial = $2 order by removed_at desc limit 1", [deps.oltId, serial])).rows[0];
      let id: number;
      if (active ?? old) {
        id = (active ?? old).id as number;
        await c.query("update onus set removed_at = null, pon_id = $2, onu_number = $3, model = $4, profile_id = $5, profile_version = $6, service_vlan = $7, authorized_at = now() where id = $1", [id, op.pon_id, onuId, vars.model, op.profile_id, op.profile_version, op.vlan ?? null]);
        await c.query("update onu_address_history set valid_to = now() where onu_id = $1 and valid_to is null", [id]);
      } else {
        id = (
          await c.query("insert into onus (olt_id, serial, model, pon_id, onu_number, status, status_reason, profile_id, profile_version, service_vlan) values ($1, $2, $3, $4, $5, 'unknown', $6, $7, $8, $9) returning id", [deps.oltId, serial, vars.model, op.pon_id, onuId, deps.stateReason, op.profile_id, op.profile_version, op.vlan ?? null])
        ).rows[0].id as number;
      }
      if (typeof op.target.label === "string") await c.query("update onus set label = $2 where id = $1", [id, op.target.label]);
      await c.query("insert into onu_address_history (onu_id, pon_label, onu_number) values ($1, $2, $3)", [id, op.pon_label, onuId]);
      await c.query("insert into onu_events (onu_id, kind, message, source) values ($1, 'operation', $2, $3)", [id, `${eventNote}: ONU provisionada em ${op.pon_label}, ONU-ID ${onuId}.`, SOURCE]);
      await c.query("update discoveries set gone_at = now() where olt_id = $1 and serial = $2 and gone_at is null", [deps.oltId, serial]);
      await c.query("update operations set onu_ref = $2 where id = $1", [opId, id]);
      return id;
    });
    // Ativação óptica é uma conferência à parte do serviço configurado.
    if (!deps.optics) checks.opticalActivation = { state: "not_checked", detail: "Coleta óptica desligada na configuração: a ativação óptica não foi verificada." };
    else
      try {
        const o = await deps.optics(op.pon_number, onuId);
        checks.opticalActivation = { state: "confirmed", detail: `ONU respondeu à leitura óptica: RX da ONU ${o.rxOnuDbm} dBm, RX da OLT ${o.rxOltDbm} dBm.` };
        await db.query("update onus set rx_onu_dbm = $2, rx_olt_dbm = $3, tx_onu_dbm = $4, optics_at = now(), optics_attempt_at = now(), optics_error = null, optics_source = $5 where id = $1", [onuRef, o.rxOnuDbm, o.rxOltDbm, o.txOnuDbm, "Telnet: show onu optical-info"]);
      } catch (e) {
        checks.opticalActivation = { state: "not_confirmed", detail: `Sem leitura óptica válida da ONU: ${short(e)}` };
      }
    checks.pppoe = { state: "not_checked", detail: PPPOE_NOTE };
    if (op.service_type === "veip") checks.pppoe = { state: "not_checked", detail: `Configure PPPoE e Wi-Fi na própria ONT, com a WAN marcada na VLAN de pré-configuração; a OLT entrega esse tráfego na VLAN ${op.vlan}. ${PPPOE_NOTE}` };
    return finish("succeeded", `Provisionamento concluído: serial associado ao ONU-ID ${onuId} e serviço conferidos por leitura.${persistence === "confirmed" ? " Persistência confirmada." : " Persistência não comprovada por leitura."}`, persistence);
  }
  await tx(db, async (c) => {
    if (!op.onu_ref) return;
    await c.query("update onus set removed_at = now() where id = $1 and removed_at is null", [op.onu_ref]);
    await c.query("update onu_address_history set valid_to = now() where onu_id = $1 and valid_to is null", [op.onu_ref]);
    await c.query("insert into onu_events (onu_id, kind, message, source) values ($1, 'operation', $2, $3)", [op.onu_ref, `${eventNote}: ONU desprovisionada; histórico preservado.`, SOURCE]);
  });
  return finish("succeeded", `Desprovisionamento concluído: remoção dos vínculos conferida por leitura.${persistence === "confirmed" ? " Persistência confirmada." : " Persistência não comprovada por leitura."}`, persistence);
}

/** Próxima operação a executar: primeiro as interrompidas, depois a mais antiga da fila. Uma por vez. */
export async function nextOperation(db: Db, oltId: number): Promise<number | null> {
  const r = await db.query("select id from operations where olt_id = $1 and status in ('running', 'queued') and not simulated order by (status = 'running') desc, id limit 1", [oltId]);
  return (r.rows[0]?.id as number | undefined) ?? null;
}
