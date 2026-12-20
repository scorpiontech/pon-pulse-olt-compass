import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { An6001Driver, commands, parseCardInfo, parseOpticalInfo, parseVersion, parseWhitelist } from "../src/driver/an6001.js";
import { ParseError, ValidationError } from "../src/driver/errors.js";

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
    const full = synthetic("show-whitelist-phy-id.txt");
    expect(() => parseWhitelist(full.replace("Total: 3", "Total: 5"), PON3)).toThrow(/incompleta/);
    expect(() => parseWhitelist(full, { frame: 1, slot: 1, pon: 4 })).toThrow(ParseError);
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
    expect(() => parseWhitelist(" ----- Physical Address Whitelist -----", PON1)).toThrow(ParseError);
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

/**
 * Ponto de entrada para capturas reais: todo arquivo em fixtures/real é interpretado
 * pelo parser do seu prefixo e comparado com <nome>.expected.json quando existir.
 */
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
  [/^show-onu-optical-info/, (t) => parseOpticalInfo(t)],
];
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
