/**
 * Chave de idempotência de uma operação (cabeçalho Idempotency-Key, 8 a 128 caracteres [\w-]).
 * Não usa crypto.randomUUID: o navegador só o oferece em HTTPS ou localhost, e o painel
 * também é aberto por HTTP no endereço da VM. crypto.getRandomValues existe nos dois casos.
 */
export function newIdempotencyKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
