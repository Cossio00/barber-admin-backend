/**
 * Quantos proxies confiáveis existem na frente da API (TRUST_PROXY; padrão 0 = nenhum).
 * Só aceita a quantidade, nunca "true": confiar em todo mundo deixaria qualquer cliente forjar o próprio IP
 * pelo header X-Forwarded-For, e esse IP vai para a análise de fraude do Asaas.
 */
export function trustedProxyHops(): number {
  const raw = process.env.TRUST_PROXY?.trim();
  if (!raw) return 0;
  if (/^\d$/.test(raw)) return Number(raw);
  console.warn("[api] TRUST_PROXY inválido: informe a quantidade de proxies (0 a 9). Usando 0.");
  return 0;
}

/** true quando TRUST_PROXY foi definido com um valor válido (inclusive 0: sem proxy na frente). */
export function isTrustProxyConfigured(): boolean {
  return /^\d$/.test(process.env.TRUST_PROXY?.trim() ?? "");
}

/** IP de quem está na tela (sem o prefixo IPv6 de endereços IPv4). Atrás de proxy, depende de TRUST_PROXY. */
export function clientIp(req: any): string {
  const ip = String(req.ip || req.socket?.remoteAddress || "");
  return ip.startsWith("::ffff:") ? ip.slice(7) : ip;
}
