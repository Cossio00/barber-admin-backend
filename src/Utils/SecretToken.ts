import { createHash, timingSafeEqual } from "crypto";

/**
 * Compara o token recebido com o esperado em tempo constante. Os hashes têm o mesmo tamanho, então o tamanho do token
 * não vaza. Sem token esperado (variável não definida), nada é aceito.
 */
export function tokenMatches(received: unknown, expected: string | undefined): boolean {
  if (!expected || typeof received !== "string" || !received) return false;
  const a = createHash("sha256").update(received).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}
