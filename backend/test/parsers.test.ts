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
