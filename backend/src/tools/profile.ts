import { loadApiConfig } from "../config.js";
import { DEFAULT_WIFI_RADIO, ONU_TYPE_PATTERN, WIFI_RADIO_LABEL, wifiRadioOf, type WifiRadio } from "../contract/types.js";
import { createPool } from "../db.js";

/**
 * Perfis de serviço usados no provisionamento. Cada alteração cria uma versão nova; só a
 * versão mais recente, com homologação registrada, pode ser usada.
 *   node dist/tools/profile.js list
 *   node dist/tools/profile.js create <nome> --models M1,M2 --vlan 100 [--service bridge|veip|router] [--wifi wifi6|wifi5|2g|none] [--onu-type TIPO] [--vlan-mode tag] [--lan 1] [--line-profile X] [--note "..."]
 * --onu-type fixa o tipo usado ao autorizar a ONU na OLT, quando o tipo que a OLT sugere na descoberta
 * (o de --models) não serve; ex.: a HG6145D aparece como 5506-SFU e é autorizada como HG6145E.
 * --wifi vale só para --service router: wifi6 (2,4 e 5 GHz, padrão), wifi5 (2,4 e 5 GHz sem ax) ou 2g (banda única).
 *   node dist/tools/profile.js approve <nome> <versão> "<registro da homologação>"
 */
const [cmd, name, ...rest] = process.argv.slice(2);
const cfg = loadApiConfig();
const db = createPool(cfg.DATABASE_URL);
const fail = (msg: string): never => {
  console.error(msg);
  process.exit(1);
};
const flag = (f: string): string | undefined => {
  const i = rest.indexOf(`--${f}`);
  return i >= 0 ? rest[i + 1] : undefined;
};

try {
  if (cmd === "list") {
    const rows = (await db.query("select p.name, pv.* from profile_versions pv join profiles p on p.id = pv.profile_id order by p.name, pv.version desc")).rows;
    if (rows.length === 0) console.log("Nenhum perfil cadastrado.");
    for (const r of rows) console.log(`${r.name} v${r.version}  serviço=${r.service_type}${r.service_type === "router" ? ` (${WIFI_RADIO_LABEL[wifiRadioOf("router", r.wifi_radio) as WifiRadio]})` : ""}  modelos=${(r.models as string[]).join(",")}${r.onu_type ? `  autoriza como ${r.onu_type}` : ""}  VLAN ${r.vlan} (${r.vlan_mode}) LAN ${r.lan_port}  line-profile=${r.line_profile ?? "-"}  ${r.homologation === "approved" ? `homologado: ${r.homologation_note}` : "homologação pendente"}`);
  } else if (cmd === "create" && name) {
    if (!/^[\w .-]{2,48}$/.test(name)) fail("Nome inválido (2 a 48 letras, números, espaço, ponto, hífen ou sublinhado).");
    const models = (flag("models") ?? "").split(",").map((m) => m.trim()).filter(Boolean);
    const vlan = Number(flag("vlan"));
    const lan = Number(flag("lan") ?? 1);
    const vlanMode = flag("vlan-mode") ?? "tag";
    const lineProfile = flag("line-profile") ?? null;
    const service = flag("service") ?? "bridge";
    if (!["bridge", "veip", "router"].includes(service)) fail("--service deve ser bridge (ONU bridge), veip (ONT de outro fabricante) ou router (ONT Fiberhome com PPPoE e Wi-Fi pela OLT).");
    const wifiFlag = flag("wifi");
    const WIFI: Record<string, WifiRadio> = { wifi6: "dual_wifi6", wifi5: "dual_wifi5", "2g": "single_2g", none: "manual" };
    if (wifiFlag !== undefined && service !== "router") fail("--wifi só se aplica a --service router.");
    if (wifiFlag !== undefined && !(wifiFlag in WIFI)) fail("--wifi deve ser wifi6 (2,4 e 5 GHz), wifi5 (2,4 e 5 GHz sem ax) 2g (banda única, só 2,4 GHz) ou none (somente PPPoE, Wi-Fi manual).");
    const radio = service === "router" ? ((wifiFlag !== undefined ? WIFI[wifiFlag] : undefined) ?? DEFAULT_WIFI_RADIO) : null;
    if (models.length === 0 || models.some((m) => !/^[\w.-]{1,32}$/.test(m))) fail("Informe --models com os modelos compatíveis, separados por vírgula.");
    if (!Number.isInteger(vlan) || vlan < 1 || vlan > 4094) fail("Informe --vlan entre 1 e 4094.");
    if (!Number.isInteger(lan) || lan < 1 || lan > 24) fail("--lan deve ficar entre 1 e 24.");
    if (!/^[\w-]{1,24}$/.test(vlanMode)) fail("--vlan-mode inválido.");
    if (lineProfile !== null && !/^[\w.-]{1,64}$/.test(lineProfile)) fail("--line-profile inválido.");
    const onuType = flag("onu-type") ?? null;
    if (onuType !== null && !new RegExp(ONU_TYPE_PATTERN).test(onuType)) fail("--onu-type inválido: use o tipo como a OLT o aceita (ex.: HG6145E).");
    const thresholds = { rxOnuWarnDbm: cfg.OPTICS_RX_ONU_WARN_DBM, rxOnuCritDbm: cfg.OPTICS_RX_ONU_CRIT_DBM, rxOltWarnDbm: cfg.OPTICS_RX_OLT_WARN_DBM, rxOltCritDbm: cfg.OPTICS_RX_OLT_CRIT_DBM };
    const id = (await db.query("insert into profiles (name) values ($1) on conflict (name) do update set name = excluded.name returning id", [name])).rows[0].id as number;
    const version = ((await db.query("select coalesce(max(version), 0)::int as v from profile_versions where profile_id = $1", [id])).rows[0].v as number) + 1;
    await db.query(
      "insert into profile_versions (profile_id, version, models, auth_mode, vlan_mode, vlan, lan_port, line_profile, thresholds, note, service_type, wifi_radio, onu_type) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)",
      [id, version, models, "Whitelist física (PHY-ID)", vlanMode, vlan, lan, lineProfile, JSON.stringify(thresholds), flag("note") ?? "", service, radio, onuType],
    );
    console.log(`Perfil ${name} v${version} (${service}${radio ? `, ${WIFI_RADIO_LABEL[radio]}` : ""}${onuType ? `, autoriza como ${onuType}` : ""}) criado com homologação pendente. Prévias feitas com a versão anterior deixam de valer.`);
  } else if (cmd === "approve" && name) {
    const version = Number(rest[0]);
    const note = (rest[1] ?? "").trim();
    if (!Number.isInteger(version) || note.length < 8) fail('Uso: approve <nome> <versão> "<registro da homologação: data, responsável, firmware>"');
    const r = await db.query("update profile_versions pv set homologation = 'approved', homologation_note = $3 from profiles p where p.id = pv.profile_id and p.name = $1 and pv.version = $2", [name, version, note]);
    if (!r.rowCount) fail("Perfil ou versão não encontrados.");
    console.log(`Perfil ${name} v${version} marcado como homologado.`);
  } else fail('Uso: profile.js list | create <nome> --models M1,M2 --vlan N [--service bridge|veip|router] [--wifi wifi6|wifi5|2g|none] [--onu-type TIPO] [--vlan-mode tag] [--lan 1] [--line-profile X] [--note "..."] | approve <nome> <versão> "<registro>"');
} finally {
  await db.end();
}
