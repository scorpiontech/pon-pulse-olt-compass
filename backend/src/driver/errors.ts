/** Falha de transporte: conexão, login ou timeout. `sent` indica se o comando chegou a ser enviado. */
export class TransportError extends Error {
  constructor(
    message: string,
    public kind: "connect" | "auth" | "timeout" | "closed",
    public sent = false,
  ) {
    super(message);
  }
}
/** A OLT respondeu com erro ao comando. */
export class DeviceError extends Error {}
/** A resposta não tem o formato esperado: nunca é tratada como vazio ou zero. */
export class ParseError extends Error {}
/** Parâmetro fora do conjunto permitido para o comando. */
export class ValidationError extends Error {}
