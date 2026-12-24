import { DEFAULT_WIFI_RADIO, type OperationChecks, type OperationKind, type PlannedStep, type ServiceType, type WifiRadio } from "../contract/types.js";

export type StepKey = "precheck" | "authorize" | "verify_auth" | "service" | "verify_service" | "deauthorize" | "verify_removed" | "save" | "verify_persist";
export interface PlanStep extends PlannedStep {
  key: StepKey;
}

const step = (key: StepKey, kind: PlannedStep["kind"], name: string): PlanStep => ({ key, kind, name, command: null });

/** Etapas na ordem de execução. Os comandos ficam na configuração do worker, não aqui. */
export function planFor(kind: OperationKind): PlanStep[] {
  const tail = [step("save", "write", "Gravar a configuração na OLT"), step("verify_persist", "verify", "Confirmar a persistência conforme o procedimento homologado")];
  if (kind === "provision")
    return [
      step("precheck", "read", "Reler a OLT: firmware, serial descoberto, modo de autenticação da PON e ONU-ID livre"),
      step("authorize", "write", "Autorizar a ONU com o ONU-ID reservado"),
      step("verify_auth", "verify", "Confirmar por leitura a associação do serial ao ONU-ID"),
      step("service", "write", "Aplicar o serviço do perfil"),
      step("verify_service", "verify", "Confirmar por leitura o serviço configurado"),
      ...tail,
    ];
  return [
    step("precheck", "read", "Reler a OLT: firmware, serial, PON, ONU-ID e modo de autenticação; registrar o estado para recuperação"),
    step("deauthorize", "write", "Retirar o serviço e a autorização da ONU"),
    step("verify_removed", "verify", "Confirmar por leitura a remoção dos vínculos"),
    ...tail,
  ];
}

export const PPPOE_NOTE = "O painel não testa PPPoE: confirme a sessão do assinante no concentrador.";
export function initialChecks(kind: OperationKind): OperationChecks {
  const waiting = { state: "not_checked" as const, detail: "Aguardando a execução." };
  if (kind === "provision") return { service: waiting, opticalActivation: waiting, pppoe: { state: "not_checked", detail: PPPOE_NOTE } };
  const na = { state: "not_applicable" as const, detail: "Não se aplica à remoção." };
  return { service: waiting, opticalActivation: na, pppoe: na };
}

/** Identificação da capacidade que libera um tipo de serviço (e, no "router", o rádio Wi-Fi da ONT). */
export function serviceCapabilityId(type: ServiceType, radio?: WifiRadio | null): string {
  const r = radio ?? DEFAULT_WIFI_RADIO;
  if (type !== "router" || r === "dual_wifi6") return `service_${type}`;
  if (r === "manual") return "service_router_manual";
  return r === "dual_wifi5" ? "service_router_wifi5" : "service_router_2g";
}
