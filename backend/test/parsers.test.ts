import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { An6001Driver, commands, parseAuthorization, parseCardInfo, parseDiscovery, parseOnuState, parseOpticalInfo, parseVersion, parseWhitelist } from "../src/driver/an6001.js";
import { ParseError, ValidationError } from "../src/driver/errors.js";
import { redactSecrets, renderCommands, renderPattern, type TemplateVars } from "../src/driver/templates.js";

const dir = (name: string) => path.resolve(import.meta.dirname, "../fixtures", name);
const synthetic = (file: string) => readFileSync(path.join(dir("synthetic"), file), "utf8");
const PON3 = { frame: 1, slot: 1, pon: 3 };

describe("driver AN6001-G16 — respostas sintéticas", () => {
  it("show version: firmware e revisão de hardware", () => {
    expect(parseVersion(synthetic("show-version.txt"))).toMatchObject({ firmware: "RP1300-IB", hardwareRevision: "WKE2.200.000R1A" });
    expect(() => parseVersion("Welcome")).toThrow(ParseError);
  });

  it("show card info: uma linha por placa", () => {
    expect(parseCardInfo(synthetic("show-card-info.txt"))).toEqual(["1 GC16 Normal 16"]);
  });

  it("show whitelist phy-id: entradas da PON", () => {
    const list = parseWhitelist(synthetic("show-whitelist-phy-id.txt"), PON3);
    expect(list).toHaveLength(3);
    expect(list[2]).toEqual({ slot: 1, pon: 3, onuId: 7, model: "ONU-B1", phyId: "SYNT00000A07" });
  });

  it("tabela vazia com cabeçalho é porta verificada e vazia", () => {
    expect(parseWhitelist(synthetic("show-whitelist-phy-id-empty.txt"), PON3)).toEqual([]);
  });

  it("resposta incompleta, vazia ou desconhecida é erro de interpretação, nunca PON vazia", () => {
    expect(() => parseWhitelist(synthetic("show-whitelist-phy-id-truncated.txt"), PON3)).toThrow(ParseError);
    expect(() => parseWhitelist("", PON3)).toThrow(ParseError);
    expect(() => parseWhitelist("Command executed.", PON3)).toThrow(ParseError);
    // A mensagem cita o que a OLT devolveu, mas nunca uma linha de dados (pode trazer senha).
    expect(() => parseWhitelist(" ----- Logical Address Whitelist -----", PON3)).toThrow(/a OLT respondeu: "----- Logical Address Whitelist -----"/);
    expect(() => parseWhitelist("", PON3)).toThrow(/resposta vazia/);
    expect(() => parseWhitelist("1 3 1 SYNT00000001 segredo", PON3)).not.toThrow(/segredo/);
    const full = synthetic("show-whitelist-phy-id.txt");
    expect(() => parseWhitelist(full.replace("Total: 3", "Total: 5"), PON3)).toThrow(/incompleta/);
    expect(() => parseWhitelist(full, { frame: 1, slot: 1, pon: 4 })).toThrow(ParseError);
  });

  it("leitura ilegível informa o prompt da sessão, para mostrar em que modo a CLI estava", async () => {
    const driver = new An6001Driver({ exec: async () => "", close: () => undefined, lastPrompt: "Admin#" }, { frame: 1, slot: 1, ponContext: "interface pon {frame}/{slot}/{pon}" });
    await expect(driver.whitelist(3)).rejects.toThrow(/resposta vazia \(prompt da OLT: "Admin#"\)\./);
  });

  it("show onu optical-info: SEND = TX da ONU, RECV = RX da ONU, OLT RECV = RX na OLT", () => {
    expect(parseOpticalInfo(synthetic("show-onu-optical-info.txt"))).toEqual({ txOnuDbm: 2.31, rxOnuDbm: -21.85, rxOltDbm: -23.4 });
  });

  it("óptica sem valor numérico ou sem os campos é erro, nunca 0 dBm", () => {
    expect(() => parseOpticalInfo(synthetic("show-onu-optical-info-offline.txt"))).toThrow(ParseError);
    expect(() => parseOpticalInfo("ONU is offline")).toThrow(ParseError);
    expect(() => parseOpticalInfo("RECV POWER : -21.0 (dBm)")).toThrow(ParseError);
    expect(() => parseOpticalInfo("RECV POWER : -99.0\nOLT RECV POWER : -20.0")).toThrow(/plausível/);
  });

  it("comandos aceitam só parâmetros validados", () => {
    expect(commands.whitelist(PON3)).toBe("show whitelist phy-id 1/1/3");
    expect(commands.opticalInfo(12)).toBe("show onu optical-info 12");
    expect(() => commands.whitelist({ frame: 1, slot: 1, pon: 17 })).toThrow(ValidationError);
    expect(() => commands.opticalInfo(1.5)).toThrow(ValidationError);
    expect(() => commands.opticalInfo(Number("1; reboot"))).toThrow(ValidationError);
    expect(() => commands.ponContext("interface pon {pon}; reboot", PON3)).toThrow(ValidationError);
  });

  it("óptica entra no contexto da PON e sempre sai dele", async () => {
    const sent: string[] = [];
    const cli = {
      exec: async (c: string) => {
        sent.push(c);
        if (c.startsWith("show onu")) throw new Error("timeout");
        return "";
      },
      close: () => undefined,
    };
    const driver = new An6001Driver(cli, { frame: 1, slot: 1, ponContext: "interface pon {frame}/{slot}/{pon}" });
    await expect(driver.opticalInfo(3, 7)).rejects.toThrow("timeout");
    expect(sent).toEqual(["interface pon 1/1/3", "show onu optical-info 7", "exit"]);
  });
});

const real = (file: string) => readFileSync(path.join(dir("real"), file), "utf8");
const PON1 = { frame: 1, slot: 1, pon: 1 };

describe("driver AN6001-G16 — formato real do RP1300-IB (capturas de 2026-12-19)", () => {
  it("show version: firmware vem da coluna SOFEVER das placas", () => {
    const v = parseVersion(real("show-version.2026-12-19.txt"));
    expect(v).toMatchObject({ firmware: "RP1300-IB", firmwares: ["RP1300-IB"], hardwareRevision: "WKE2.202.795R1B" });
    expect(v.fields["system device version is"]).toBe("V101R001");
  });

  it("show version: placas com versões diferentes aparecem todas; linha quebrada é erro", () => {
    const text = real("show-version.2026-12-19.txt");
    expect(parseVersion(text.replace(/HSCP(\s+\S+\s+)RP1300-IB/, "HSCP$1RP1400-IB")).firmwares).toEqual(["RP1300-IB", "RP1400-IB"]);
    expect(() => parseVersion(text.replace(/\n\s+19\s+HU2P.*\n$/, "\n 19  HU2P\n"))).toThrow(ParseError);
    expect(() => parseVersion("CARD NAME HARDVER SOFEVER")).toThrow(/nenhuma placa/);
  });

  it("show card info: só placas presentes; frases do chassi ficam fora", () => {
    const text = real("show-card-info.2026-12-19.txt");
    expect(parseCardInfo(text)).toEqual(["1: GPOP (MATCH)", "9: HSCP (MATCH/M)", "19: HU2P (MATCH)", "23: FAN (NO_MATCH)", "24: PWRA (NO_MATCH)"]);
    expect(() => parseCardInfo(text.replace(" 19     YES     HU2P     HU2P       MATCH   ---", " 19     YES     HU2P"))).toThrow(ParseError);
    expect(() => parseCardInfo(text.replace("Current temperature is 54 C.", "% Unknown command"))).toThrow(ParseError);
  });

  it("whitelist real vazia é PON verificada com zero ONUs", () => {
    expect(parseWhitelist(real("show-whitelist-phy-id.1-1.2026-12-19.txt"), PON1)).toEqual([]);
  });

  it("whitelist real: rodapé ausente, de outra PON ou com total diferente é erro, nunca PON vazia", () => {
    const text = real("show-whitelist-phy-id.1-1.2026-12-19.txt");
    expect(() => parseWhitelist(text.replace(/slot 1\s+pon 1 item 0\s*$/, ""), PON1)).toThrow(/incompleta/);
    expect(() => parseWhitelist(text.replace("item 0", "item 2"), PON1)).toThrow(/incompleta/);
    expect(() => parseWhitelist(text, { frame: 1, slot: 1, pon: 2 })).toThrow(ParseError);
  });

  it("whitelist real só com a faixa de título (captura de 2026-12-21): PON verificada com zero ONUs", () => {
    const text = real("show-whitelist-phy-id.1-1.2026-12-21.txt");
    expect(text.trim()).toBe("----- Physical Address Whitelist -----");
    expect(parseWhitelist(text, PON1)).toEqual([]);
    // Só a faixa exata e sozinha vale como vazio: outro título, sobra ou resposta em branco é erro.
    expect(() => parseWhitelist(" ----- Logical Address Whitelist -----", PON1)).toThrow(ParseError);
    expect(() => parseWhitelist(`${text}\n% Unknown command`, PON1)).toThrow(ParseError);
    expect(() => parseWhitelist(`${text}\nSlot  Pon   Onu   Onu-Type       Phy-ID       Phy-Pwd    Used`, PON1)).toThrow(ParseError);
    expect(() => parseWhitelist("", PON1)).toThrow(ParseError);
  });

  it("whitelist real com linhas: lê as colunas pelo cabeçalho e não devolve a Phy-Pwd (linhas sintéticas)", () => {
    const rows = "1     1     4     ONU-B1         SYNT00000B04 pwd-teste  yes\n--------------------------\nslot 1  pon 1 item 1";
    const text = real("show-whitelist-phy-id.1-1.2026-12-19.txt").replace(/-{26}\nslot 1\s+pon 1 item 0\s*$/, rows);
    expect(parseWhitelist(text, PON1)).toEqual([{ slot: 1, pon: 1, onuId: 4, model: "ONU-B1", phyId: "SYNT00000B04" }]);
  });

  it("whitelist real com ONU sem senha: Phy-Pwd em branco é lida pela posição das colunas", () => {
    const text = real("show-whitelist-phy-id.1-1.2026-12-20.txt");
    expect(parseWhitelist(text, PON1)).toEqual([{ slot: 1, pon: 1, onuId: 1, model: "5506-01-A1", phyId: "ANONE139C6A6" }]);
    // Só a Phy-Pwd pode faltar: outra coluna em branco, ou texto fora das colunas, é erro.
    expect(() => parseWhitelist(text.replace("5506-01-A1", "          "), PON1)).toThrow(ParseError);
    expect(() => parseWhitelist(text.replace("ANONE139C6A6            Y", "            ANONE139C6A6Y"), PON1)).toThrow(ParseError);
    expect(() => parseWhitelist(text.replace("            Y    ", "                 "), PON1)).toThrow(ParseError);
    expect(() => parseWhitelist(text.replace("item 1", "item 2"), PON1)).toThrow(/incompleta/);
  });

  it("whitelist: erro de formato não repete a linha, que pode trazer a senha da ONU", () => {
    const text = real("show-whitelist-phy-id.1-1.2026-12-20.txt").replace("ANONE139C6A6            Y", "ANONE139C6A6 segredo123 x Y");
    let message = "";
    try {
      parseWhitelist(text, PON1);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/fora do formato/);
    expect(message).not.toContain("segredo123");
  });
});

describe("lista de não autorizadas no formato real (show discovery <frame>/<slot>)", () => {
  const head = "No  OnuType        PhyId        PhyPwd     LogicId                  LogicPwd     Why Vendor RealType             SoftWareVersion  HardWareVersion";
  const rule = "--- -------------- ------------ ---------- ------------------------ ------------ --- ------ -------------------- ---------------- ----------------";
  const row = (n: number, phy: string, pwd = "segredo123") => `${String(n).padEnd(3)} 5506-01-A1     ${phy.padEnd(12)} ${pwd.padEnd(10)} admin                    admin        1   ITBS   R1v2                 1.3-240719       ONUR1_v2.0`;
  const section = (pon: number, item: number, rows: string[]) => [`----- ONU Unauth Table, SLOT = 1, PON = ${pon}, ITEM = ${item} -----`, head, rule, ...rows, ""].join("\n");
  const OK = "Command executes success.";
  const at = (pon: number) => ({ frame: 1, slot: 1, pon });

  it("devolve só as ONUs da PON consultada, sem senha", () => {
    const out = `${section(1, 1, [row(1, "SYNTab00cd01")])}${section(4, 2, [row(1, "SYNT00000B02"), row(2, "SYNT00000B03", "")])}${OK}`;
    expect(parseDiscovery(out, at(1), false)).toEqual([{ phyId: "SYNTAB00CD01", phyIdRaw: "SYNTab00cd01", model: "5506-01-A1" }]);
    expect(parseDiscovery(out, at(4), false).map((d) => d.phyId)).toEqual(["SYNT00000B02", "SYNT00000B03"]);
    expect(JSON.stringify(parseDiscovery(out, at(1), false))).not.toContain("segredo");
  });

  it("PON sem seção em resposta confirmada pela OLT não tem ONU pendente", () => {
    expect(parseDiscovery(`${section(1, 1, [row(1, "SYNT00000B01")])}${OK}`, at(2), false)).toEqual([]);
    expect(parseDiscovery(OK, at(2), false)).toEqual([]);
  });

  it("resposta incompleta, de outro slot ou com contagem divergente é erro, nunca lista vazia", () => {
    const one = section(1, 1, [row(1, "SYNT00000B01")]);
    expect(() => parseDiscovery(one, at(1), false)).toThrow(/incompleta/);
    expect(() => parseDiscovery(`${section(1, 2, [row(1, "SYNT00000B01")])}${OK}`, at(1), false)).toThrow(/incompleta/);
    expect(() => parseDiscovery(`${section(1, 2, [row(1, "SYNT00000B01")])}${OK}`, at(5), false)).toThrow(ParseError);
    expect(() => parseDiscovery(`${one.replace("SLOT = 1", "SLOT = 2")}${OK}`, at(1), false)).toThrow(/slot 2/);
    expect(() => parseDiscovery(`${one}${one}${OK}`, at(1), false)).toThrow(/repetida/);
    expect(() => parseDiscovery(`No unauth onu.\n${OK}`, at(1), false)).toThrow(ParseError);
    expect(() => parseDiscovery("----- ONU Unauth Table, SLOT = 1, PON = 1, ITEM = 1 -----", at(1), false)).toThrow(ParseError);
  });

  it("erro de formato não repete a linha, que traz senhas", () => {
    const bad = `${section(1, 1, [`${row(1, "SYNT00000B01")} sobra`])}${OK}`;
    let message = "";
    try {
      parseDiscovery(bad, at(1), false);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/fora do formato/);
    expect(message).not.toContain("segredo123");
  });

  it("formato genérico sem slot/PON só vale quando o comando foi enviado por PON", () => {
    expect(parseDiscovery("Phy-ID  Type\nSYNT00000B01 ONU-B1", at(3))).toHaveLength(1);
    expect(() => parseDiscovery("Phy-ID  Type\nSYNT00000B01 ONU-B1", at(3), false)).toThrow(ParseError);
  });

  it("o comando por slot é enviado uma vez por sessão para todas as PONs", async () => {
    const sent: string[] = [];
    const cli = { exec: async (c: string) => (sent.push(c), `${section(2, 1, [row(1, "SYNT00000B09")])}${OK}`), close: () => undefined };
    const driver = new An6001Driver(cli, { frame: 1, slot: 1, ponContext: "interface pon {frame}/{slot}/{pon}", discovery: "show discovery {frame}/{slot}" });
    expect(await driver.discoveries(1)).toEqual([]);
    expect((await driver.discoveries(2)).map((d) => d.phyId)).toEqual(["SYNT00000B09"]);
    expect(sent).toEqual(["show discovery 1/1"]);
  });
});

/**
 * Ponto de entrada para capturas reais: todo arquivo em fixtures/real é interpretado
 * pelo parser do seu prefixo e comparado com <nome>.expected.json quando existir.
 */
const AUTH_MODE_EXPECT = (/^OLT_READ_AUTH_MODE_EXPECT='(.+)'$/m.exec(readFileSync(path.join(dir("real"), "../../../deploy/env/worker.rp1300-ib.env.example"), "utf8")) ?? [])[1] ?? "";
const BRIDGE_EXPECT = (/^OLT_READ_SERVICE_EXPECT='(.+)'$/m.exec(readFileSync(path.join(dir("real"), "../../../deploy/env/worker.rp1300-ib.env.example"), "utf8")) ?? [])[1] ?? "";
const BRIDGE_VARS = { frame: 1, slot: 1, pon: 1, onu: 1, lan: 1, vlan: 3001 };
const ENV_EXAMPLE = readFileSync(path.join(dir("real"), "../../../deploy/env/worker.rp1300-ib.env.example"), "utf8");
const envValue = (name: string) => (new RegExp(`^${name}='(.+)'$`, "m").exec(ENV_EXAMPLE) ?? [])[1] ?? "";
const ROUTER_EXPECT = envValue("OLT_READ_SERVICE_ROUTER_EXPECT");
const ROUTER_EXPECT_2G = envValue("OLT_READ_SERVICE_ROUTER_EXPECT_2G");
const VEIP_EXPECT = envValue("OLT_READ_SERVICE_VEIP_EXPECT");
const VEIP_VARS = { frame: 1, slot: 1, pon: 1, onu: 4, vlan: 3001 };
const ROUTER_VARS = { frame: 1, slot: 1, pon: 1, onu: 3, vlan: 3001, pppoe_user: "teste@bancada", wifi_ssid: "FIBER_ONT_2.4", wifi_ssid_5g: "FIBER_ONT_5G" };
/**
 * "show onu running-config" de 2026-12-23 (duas bandas, IPv4 e IPv6). Na bancada o operador deu um
 * nome a cada banda; o painel agora confere cada um separadamente.
 */
const dualConfig = () => real("show-onu-running-config.1-1-3.2026-12-23.txt");
/** As duas leituras de OLT_READ_SERVICE_ROUTER, na ordem em que o worker as junta (a WAN é a captura de 2026-12-22). */
const routerRead = () => `${real("show-onu-wan-service.1-1-3.2026-12-22.txt")}\n${dualConfig()}\n`;

describe("serviço roteado (ONT Fiberhome) — capturas de 2026-12-22 e 2026-12-23", () => {
  it("confere modo roteado, VLAN e usuário PPPoE na WAN 1, IPv4 e IPv6 ligados e o Wi-Fi das duas bandas com o nome da rede", () => {
    expect(envValue("OLT_READ_SERVICE_ROUTER")).toBe("show onu wan-service {frame}/{slot}/{pon} {onu};show onu running-config {frame}/{slot}/{pon} {onu}");
    const t = routerRead();
    const ok = (vars: object = {}, text = t) => renderPattern(ROUTER_EXPECT, { ...ROUTER_VARS, ...vars }).test(text);
    expect(ok()).toBe(true);
    expect(ok({}, t.replace(/\n/g, "\r\n"))).toBe(true);
    // VLAN, usuário ou nome da rede com o mesmo prefixo não aprovam.
    expect(ok({ vlan: 300 })).toBe(false);
    expect(ok({ vlan: 3002 })).toBe(false);
    expect(ok({ pppoe_user: "teste@bancad" })).toBe(false);
    expect(ok({ pppoe_user: "outro@bancada" })).toBe(false);
    expect(ok({ wifi_ssid: "FIBER_ONT_2" })).toBe(false);
    // IPv6 desligado (a linha existe sempre, com "ipv4"), 5 GHz desligado ou com outro nome: não aprova.
    expect(ok({}, t.replace("ip-stack-mode both", "ip-stack-mode ipv4"))).toBe(false);
    expect(ok({}, t.replace("serv-no 2 wifi enable", "serv-no 2 wifi disable"))).toBe(false);
    expect(ok({ wifi_ssid_5g: "Outro_5G" })).toBe(false);
    expect(ok({}, t.replace("ssid enable FIBER_ONT_5G ", "ssid enable FIBER_ONT_2.4 "))).toBe(false);
    expect(ok({ onu: 2 })).toBe(false);
    expect(ok({}, t.replace("wan connect type: route", "wan connect type: bridge"))).toBe(false);
    expect(ok({}, t.replace("serv-no 1 wifi enable", "serv-no 1 wifi disable"))).toBe(false);
    // Só uma das duas leituras, ou a ONU sem WAN, não aprova.
    expect(ok({}, real("show-onu-wan-service.1-1-3.2026-12-22.txt"))).toBe(false);
    expect(ok({}, dualConfig())).toBe(false);
    expect(ok({}, "onu(1 1 3) not authed.\nCommand executes failed.")).toBe(false);
  });
  it("a VLAN e o usuário têm de estar na WAN de índice 1, não em outra WAN da mesma ONT", () => {
    const wan = real("show-onu-wan-service.1-1-3.2026-12-22.txt");
    const second = wan.replace("wan index: 1", "wan index: 2");
    const first = wan.replace("wan vlan: 3001", "wan vlan: 100");
    const text = `${first}\n${second}\n${dualConfig()}`;
    expect(renderPattern(ROUTER_EXPECT, ROUTER_VARS).test(text)).toBe(false);
    expect(renderPattern(ROUTER_EXPECT, { ...ROUTER_VARS, vlan: 100 }).test(text)).toBe(true);
  });
  it("banda única: confere IPv6 e o 2,4 GHz sem exigir o 5 GHz; a captura com IPv6 desligado não aprova", () => {
    const wan = real("show-onu-wan-service.1-1-3.2026-12-22.txt");
    const single = real("show-onu-running-config.1-1-3.2026-12-22.txt");
    const vars = { ...ROUTER_VARS, wifi_ssid: "Wifi_Teste" };
    const ok = (expect2g: boolean, text: string) => renderPattern(expect2g ? ROUTER_EXPECT_2G : ROUTER_EXPECT, vars).test(`${wan}\n${text}\n`);
    // Captura real de 2026-12-22: 5 GHz recusado e IPv6 ainda desligado.
    expect(single).toContain("ip-stack-mode ipv4 ");
    expect(ok(true, single)).toBe(false);
    // A mesma captura com a linha do IPv6 como a OLT a grava depois do comando (alteração feita no teste).
    const withV6 = single.replace("ip-stack-mode ipv4 ipv6-src-type dhcpv6", "ip-stack-mode both ipv6-src-type slaac");
    expect(ok(true, withV6)).toBe(true);
    expect(ok(false, withV6)).toBe(false);
    expect(ok(true, withV6.replace("serv-no 1 wifi enable", "serv-no 1 wifi disable"))).toBe(false);
  });
  it("sequências do exemplo: banda única não leva o 5 GHz; as senhas saem mascaradas no texto gravado", () => {
    const vars = { ...ROUTER_VARS, serial: "SYNT00000001", model: "5506-SFU", lan: 1, pppoe_password: "Pppoe$Segredo-1", wifi_password: "Wifi$Segredo-2" };
    const seq = (name: string, mask = false) => renderCommands(envValue(name), vars, mask);
    for (const name of ["OLT_WRITE_SERVICE_ROUTER", "OLT_WRITE_SERVICE_ROUTER_WIFI5", "OLT_WRITE_SERVICE_ROUTER_2G"]) {
      const cmds = seq(name);
      expect(cmds[0]).toBe("interface pon 1/1/1");
      expect(cmds.at(-1)).toBe("exit");
      expect(cmds[1]).toBe("onu wan-cfg 3 index 1 mode internet type route 3001 0 nat enable qos disable dsp pppoe proxy disable teste@bancada Pppoe$Segredo-1 null auto entries 6 fe1 fe2 fe3 fe4 ssid1 ssid5");
      // O IPv6 vem logo depois da WAN: antes dela a OLT recusa o comando.
      expect(cmds[2]).toBe("onu ipv6-wan-cfg 3 index 1 ip-stack-mode both ipv6-src-type slaac prefix-src-type delegate");
      // Sem o "wifi attribute" o rádio fica desligado: cada "wifi connection" vem com o seu.
      for (const n of [1, 2]) expect(cmds.filter((c) => c.startsWith(`onu wifi connection 3 serv-no ${n} `)).length).toBe(cmds.filter((c) => c.startsWith(`onu wifi attribute 3 serv-no ${n} wifi enable `)).length);
      const masked = seq(name, true).join("\n");
      expect(masked).not.toContain("Pppoe$Segredo-1");
      expect(masked).not.toContain("Wifi$Segredo-2");
    }
    const count5g = (name: string) => seq(name).filter((c) => c.includes("serv-no 2")).length;
    expect(count5g("OLT_WRITE_SERVICE_ROUTER_2G")).toBe(0);
    expect(count5g("OLT_WRITE_SERVICE_ROUTER")).toBe(2);
    expect(count5g("OLT_WRITE_SERVICE_ROUTER_WIFI5")).toBe(2);
    expect(seq("OLT_WRITE_SERVICE_ROUTER").join(" ")).toMatch(/802\.11b\/g\/n\/ax .*802\.11a\/n\/ac\/ax /);
    expect(seq("OLT_WRITE_SERVICE_ROUTER_WIFI5").join(" ")).not.toMatch(/ax/);
    expect(seq("OLT_WRITE_SERVICE_ROUTER_2G").join(" ")).toMatch(/standard 802\.11b\/g\/n txpower 20 frequency 2\.4ghz/);
  });
  it("texto de leitura guardado: a chave do Wi-Fi e a senha PPPoE são trocadas por ***", () => {
    const text = "onu wan-cfg 3 ind 1 mode inter ty r 3001 0 nat en qos dis dsp pppoe pro dis teste@bancada key:mnlnkn null auto\nonu wifi connection 3 serv-no 1 index 1 ssid enable Wifi_Teste hide disable authmode wpa2psk encrypt-type aes wpakey teste12345 interval 0\nwan pppoe user: teste@bancada\nwan pppoe pwd : mnlnkn\n";
    const out = redactSecrets(text);
    expect(out).not.toMatch(/mnlnkn|teste12345/);
    expect(out).toContain("key:*** null auto");
    expect(out).toContain("wpakey *** interval 0");
    expect(out).toContain("wan pppoe pwd : ***");
    expect(out).toContain("wan pppoe user: teste@bancada");
  });
});

describe("autorização e serviço Bridge — captura de 2026-12-20", () => {
  const file = "show-authorization.1-1.2026-12-20.txt";
  it("lê ONU autorizada e ligada sem devolver campos secretos", () => {
    expect(parseAuthorization(real(file), PON1)).toEqual([{ slot: 1, pon: 1, onuId: 1, model: "5506-01-A1", phyId: "ANONE139C6A6", status: "A", link: "up", vendor: "ITBS", realType: "R1v2" }]);
  });
  it("lê ONU autorizada e desligada: a OLT escreve OST \"dn\" (captura de 2026-12-21)", () => {
    const down = "show-authorization.1-1.2026-12-21.txt";
    expect(real(down)).toMatch(/ A {2}0 {3}dn {2}/);
    expect(parseAuthorization(real(down), PON1)).toEqual(JSON.parse(real(down.replace(".txt", ".expected.json"))));
    expect(parseAuthorization(real(down), PON1)[0]?.link).toBe("down");
    expect(() => parseAuthorization(real(down).replace(" dn ", " xx "), PON1)).toThrow(/estado do enlace desconhecido/);
  });
  it("zero exige total explícito e confirmação, nunca título sozinho", () => {
    expect(parseAuthorization("----- ONU Auth Table, Total ITEM = 0 -----\nCommand executes success.", PON1)).toEqual([]);
    expect(() => parseAuthorization("----- ONU Auth Table, Total ITEM = 0 -----", PON1)).toThrow(ParseError);
    expect(() => parseAuthorization("Command executes success.", PON1)).toThrow(ParseError);
  });
  it("recusa tabela cortada e contagens divergentes", () => {
    const t = real(file);
    expect(() => parseAuthorization(t.replace("Command executes success.", ""), PON1)).toThrow(ParseError);
    expect(() => parseAuthorization(t.replace("Total ITEM = 1", "Total ITEM = 2"), PON1)).toThrow(ParseError);
    expect(() => parseAuthorization(t.replace("PON = 1, ITEM = 1", "PON = 1, ITEM = 2"), PON1)).toThrow(ParseError);
  });
  it("recusa outra PON, ONU repetida e estados desconhecidos", () => {
    const t = real(file);
    expect(() => parseAuthorization(t, PON3)).toThrow(ParseError);
    expect(() => parseAuthorization(t.replace(/\bup\b/, "xx"), PON1)).toThrow(ParseError);
    const row = t.split("\n").find((l) => l.startsWith("1 "))!;
    const duplicate = t.replace(row, `${row}\n${row}`).replace("Total ITEM = 1", "Total ITEM = 2").replace("PON = 1, ITEM = 1", "PON = 1, ITEM = 2");
    expect(() => parseAuthorization(duplicate, PON1)).toThrow(/repetido/);
  });
  it("ignora campos secretos preenchidos e não os repete em erros", () => {
    const t = real(file);
    const lines = t.split("\n");
    const h = lines.findIndex((l) => l.startsWith("Slot"));
    const start = lines[h]!.indexOf("PhyPwd");
    const row = lines[h + 2]!;
    lines[h + 2] = row.slice(0, start) + "segredo123 "+ row.slice(start + 10);
    const secret = lines.join("\n");
    expect(JSON.stringify(parseAuthorization(secret, PON1))).not.toContain("segredo123");
    expect(() => parseAuthorization(secret.replace("segredo123", "segredo123 sobra"), PON1)).toThrow(ParseError);
    try { parseAuthorization(secret.replace("segredo123", "segredo123 sobra"), PON1); } catch (e) { expect((e as Error).message).not.toContain("segredo123"); }
  });
  it("Bridge confere a linha completa da ONU, LAN e VLAN do perfil", () => {
    const t = real("show-onu-running-config.1-1-1.2026-12-20.txt");
    const pattern = renderPattern(BRIDGE_EXPECT, BRIDGE_VARS);
    expect(pattern.test(t)).toBe(true);
    expect(renderPattern(BRIDGE_EXPECT, { ...BRIDGE_VARS, vlan: 2001 }).test(t)).toBe(false);
    expect(renderPattern(BRIDGE_EXPECT, { ...BRIDGE_VARS, onu: 2 }).test(t)).toBe(false);
    expect(renderPattern(BRIDGE_EXPECT, { ...BRIDGE_VARS, lan: 2 }).test(t)).toBe(false);
    expect(pattern.test(t.replace("vid 3001", "vid 30010"))).toBe(false);
    expect(pattern.test(t.replace("vid 3001", "vid 3001 extra"))).toBe(false);
    expect(pattern.test("onu(1 1 1) not authed.\nCommand executes failed.")).toBe(false);
  });
});
describe("ONT de outro fabricante (VEIP transparente) — captura de 2026-12-28 (TP-Link XC220-G3, tipo HG260)", () => {
  const t = real("show-onu-running-config.1-1-4.2026-12-28.txt");
  const ok = (vars: object = {}, text = t) => renderPattern(VEIP_EXPECT, { ...VEIP_VARS, ...vars }).test(text);
  const only = (n: number) => t.split("\n").filter((l) => !l.includes("onu veip") || l.includes(`onuveip ${n} `)).join("\n");
  it("aprova a VEIP com a VLAN do provisionamento e sem troca de VLAN", () => {
    expect(only(1)).toContain("onuveip 1 cvlan-tpid 33024 cvlan-id 3001 cvlan-cos 0 trans-vlan-tpid 33024 trans-vlan-id 65535");
    expect(ok({}, only(1))).toBe(true);
  });
  it("recusa outra VLAN, outra ONU, VLAN com o mesmo prefixo e a VEIP com troca de VLAN", () => {
    expect(ok({ vlan: 3002 }, only(1))).toBe(false);
    expect(ok({ vlan: 300 }, only(1))).toBe(false);
    expect(ok({ onu: 5 }, only(1))).toBe(false);
    expect(only(2)).toContain("onuveip 2 cvlan-tpid 33024 cvlan-id 1001 cvlan-cos 0 trans-vlan-tpid 33024 trans-vlan-id 3001");
    expect(ok({}, only(2))).toBe(false);
    expect(ok({ vlan: 1001 }, only(2))).toBe(false);
    expect(ok({}, "onu(1 1 4) not authed.\nCommand executes failed.")).toBe(false);
  });
  it("a sequência do exemplo aplica a VLAN do provisionamento sem troca, só na ONU alvo", () => {
    const cmds = renderCommands(envValue("OLT_WRITE_SERVICE_VEIP"), { ...VEIP_VARS, serial: "SYNT00000001", model: "HG260" } as TemplateVars);
    expect(cmds).toEqual(["interface pon 1/1/1", "onu veip 4 cvlan-tpid 33024 cvlan-id 3001 cvlan-cos 0", "exit"]);
    expect(envValue("OLT_WRITE_SERVICE_VEIP")).not.toContain("trans-vlan");
    expect(envValue("OLT_READ_SERVICE_VEIP")).toBe("show onu running-config {frame}/{slot}/{pon} {onu}");
  });
});
const PARSERS: [RegExp, (text: string, file: string) => unknown][] = [
  [/^show-version/, (t) => parseVersion(t)],
  [/^show-card-info/, (t) => parseCardInfo(t)],
  [
    /^show-whitelist-phy-id\.(\d+)-(\d+)/,
    (t, f) => {
      const m = /\.(\d+)-(\d+)/.exec(f) as RegExpExecArray;
      return parseWhitelist(t, { frame: 1, slot: Number(m[1]), pon: Number(m[2]) });
    },
  ],
  [/^show-discovery\.(\d+)/, (t, f) => parseDiscovery(t, { frame: 1, slot: Number((/\.(\d+)/.exec(f) as RegExpExecArray)[1]), pon: 1 }, false)],
  [/^show-onu-optical-info/, (t) => parseOpticalInfo(t)],
  [/^show-onu-state/, (t) => parseOnuState(t)],
  [/^show-authorization\.(\d+)-(\d+)/, (t, f) => {
    const m = /\.(\d+)-(\d+)/.exec(f)!;
    return parseAuthorization(t, { frame: 1, slot: Number(m[1]), pon: Number(m[2]) });
  }],
  // O texto esperado do Bridge só aprova a ONU bridge; a captura de uma ONT roteada tem de dar false.
  [/^show-onu-running-config/, (t) => renderPattern(BRIDGE_EXPECT, BRIDGE_VARS).test(t)],
  // A WAN é conferida junto com a "show onu running-config" da mesma ONU e data.
  [/^show-onu-wan-service/, (t, f) => renderPattern(ROUTER_EXPECT, ROUTER_VARS).test(`${t}\n${real(f.replace("show-onu-wan-service", "show-onu-running-config"))}`)],
  // Sem interpretador: a conferência é o texto esperado do exemplo de configuração, PON a PON.
  [/^show-port-authentication-mode/, (t) => Array.from({ length: 16 }, (_, i) => renderPattern(AUTH_MODE_EXPECT, { frame: 1, slot: 1, pon: i + 1, onu: 1, serial: "SYNT00000001", model: "MODELO" }).test(t))],
];
describe("histórico de quedas da ONU (show onu state, capturas de 2026-12-30)", () => {
  const state = (k: string) => parseOnuState(real(`show-onu-state.1-1-2.2026-12-30${k}.txt`));

  it("ONU online: a linha 1 não tem motivo e traz só a hora em que voltou", () => {
    expect(state("d")[0]).toEqual({ no: 1, reason: null, lastOffTime: null, lastOnTime: "2012-01-19 13:50:46" });
  });

  it("ONU fora: a linha 1 traz o motivo que a OLT registrou, sem traduzir", () => {
    expect(state("b")[0]).toMatchObject({ reason: "Onu loss", lastOffTime: "2012-01-19 13:47:17" });
    expect(state("c")[0]).toMatchObject({ reason: "Onu inactive", lastOffTime: "2012-01-19 13:49:04" });
  });

  it("resposta sem tabela, cortada ou com data ilegível é erro, nunca histórico vazio", () => {
    const t = real("show-onu-state.1-1-2.2026-12-30c.txt");
    expect(() => parseOnuState("")).toThrow(ParseError);
    expect(() => parseOnuState(t.split("\n")[0] as string)).toThrow(/incompleta/);
    expect(() => parseOnuState(t.replace(/^2 .*\n/m, ""))).toThrow(/fora de ordem/);
    expect(() => parseOnuState(t.replace("13:49:4 ", "13:xx:4 "))).toThrow(ParseError);
    expect(() => parseOnuState(t.replace("Onu inactive       2012-1 -19 13:49:4 ", "Onu inactive       0   -0 -0  0 :0 :0"))).toThrow(/sem horário/);
  });

  it("comando aceita só endereço validado", () => {
    expect(commands.onuState(PON1, 2)).toBe("show onu state 1/1/1 2");
    expect(() => commands.onuState(PON1, 129)).toThrow(ValidationError);
  });
});

const realFiles = existsSync(dir("real")) ? readdirSync(dir("real")).filter((f) => f.endsWith(".txt")) : [];

describe.skipIf(realFiles.length === 0)("driver AN6001-G16 — capturas reais", () => {
  it.each(realFiles)("%s", (file) => {
    const entry = PARSERS.find(([re]) => re.test(file));
    expect(entry, `sem parser para ${file}`).toBeDefined();
    const text = readFileSync(path.join(dir("real"), file), "utf8");
    const run = () => (entry as (typeof PARSERS)[number])[1](text, file);
    if (file.endsWith(".error.txt")) return expect(run).toThrow(ParseError);
    const result = run();
    const expected = path.join(dir("real"), file.replace(/\.txt$/, ".expected.json"));
    if (existsSync(expected)) expect(result).toEqual(JSON.parse(readFileSync(expected, "utf8")));
  });
});
