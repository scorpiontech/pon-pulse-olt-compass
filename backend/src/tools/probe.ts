import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadWorkerConfig } from "../config.js";
import { commands, parseAuthorization, parseCardInfo, parseDiscovery, parseOpticalInfo, parseVersion, parseWhitelist } from "../driver/an6001.js";
import { assertSafeCommand, TelnetSession } from "../driver/telnet.js";
import { anonymize } from "./anonymize.js";

/**
 * Captura respostas reais de comandos de LEITURA para homologar o driver:
 *   npm run probe -- <pon> [onu-id]
 * Grava as saídas anonimizadas em fixtures/real e mostra se o driver as interpreta.
 * Só envia os comandos show (e a entrada/saída do contexto da PON para a óptica).
 */
const pon = Number(process.argv[2]);
const onuId = process.argv[3] ? Number(process.argv[3]) : null;
if (!Number.isInteger(pon)) {
  console.error("Uso: npm run probe -- <pon 1-16> [onu-id]");
  process.exit(1);
}
const cfg = loadWorkerConfig({ ...process.env, CAP_UPLINK: "false", CAP_AGENT_UPTIME: "false", CAP_CPU: "false", CAP_INVENTORY: "true" });
const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../fixtures/real");
await mkdir(outDir, { recursive: true }).catch(() => undefined);
const stamp = new Date().toISOString().slice(0, 10);
const address = { frame: cfg.OLT_PON_FRAME, slot: cfg.OLT_PON_SLOT, pon };

const session = await TelnetSession.connect({ host: cfg.OLT_HOST, port: cfg.OLT_TELNET_PORT, username: cfg.OLT_TELNET_USER, password: cfg.OLT_TELNET_PASSWORD, timeoutMs: cfg.OLT_TELNET_TIMEOUT_MS });
async function capture(name: string, command: string, parse: (o: string) => unknown) {
  let output: string;
  try {
    output = await session.exec(command);
  } catch (e) {
    console.log(`✗ ${command}: ${(e as Error).message}`);
    return;
  }
  const file = path.join(outDir, `${name}.${stamp}.txt`);
  // Sem permissão de escrita na pasta (ex.: rodando como o usuário do worker), a leitura ainda é
  // interpretada e a resposta anonimizada vai para a tela, em vez de o teste parar no primeiro comando.
  try {
    await writeFile(file, `${anonymize(output)}\n`);
  } catch (e) {
    console.log(`  (não gravei ${path.basename(file)}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}; resposta da OLT abaixo)\n${anonymize(output).replace(/^/gm, "  | ")}`);
  }
  try {
    console.log(`✓ ${command} → ${path.basename(file)}; interpretado:`, JSON.stringify(parse(output)).slice(0, 200));
  } catch (e) {
    console.log(`! ${command} → ${path.basename(file)}; o driver NÃO interpreta esta resposta: ${(e as Error).message}`);
  }
}
try {
  for (const cmd of cfg.OLT_CLI_PREAMBLE.split(";").map((c) => c.trim()).filter(Boolean)) {
    assertSafeCommand(cmd);
    await session.execWithSecret(cmd, cfg.OLT_CLI_PREAMBLE_PASSWORD);
  }
  await capture("show-version", commands.version(), parseVersion);
  await capture("show-card-info", commands.cardInfo(), parseCardInfo);
  await capture(`show-whitelist-phy-id.${address.slot}-${pon}`, commands.whitelist(address), (o) => parseWhitelist(o, address).length + " entradas");
  // Leituras ainda sem interpretador: a captura é o que permite escrevê-lo. Só comandos "show".
  const raw = () => "captura gravada; ainda sem interpretador";
  await capture("show-unauthorized-list", "show unauthorized-list", raw);
  await capture("show-port-authentication-mode", "show port authentication-mode all", raw);
  await capture(`show-discovery.${address.slot}`, `show discovery ${address.frame}/${address.slot}`, (o) => `${parseDiscovery(o, address, false).length} pendente(s) na PON ${pon}`);
  await capture(`show-authorization.${address.slot}-${pon}`, `show authorization ${address.frame}/${address.slot}/${pon}`, (o) => parseAuthorization(o, address));
  if (onuId !== null) {
    await capture(`show-onu-running-config.${address.slot}-${pon}-${onuId}`, `show onu running-config ${address.frame}/${address.slot}/${pon} ${onuId}`, raw);
    // Só existe resposta útil numa ONT com WAN pela OLT; noutra ONU a recusa também fica registrada.
    await capture(`show-onu-wan-service.${address.slot}-${pon}-${onuId}`, `show onu wan-service ${address.frame}/${address.slot}/${pon} ${onuId}`, raw);
    await session.exec(commands.ponContext(cfg.OLT_CLI_PON_CONTEXT, address));
    await capture("show-onu-optical-info", commands.opticalInfo(onuId), parseOpticalInfo);
    await session.exec(commands.exit()).catch(() => undefined);
  }
  console.log("\nConfira cada arquivo à mão, revise a anonimização e rode `npm test` antes de ligar a capacidade.");
} finally {
  session.close();
}
