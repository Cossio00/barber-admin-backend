import type { RequestHandler } from "express";
import { ipKeyGenerator, rateLimit, type ClientRateLimitInfo, type Store } from "express-rate-limit";
import ApiResponse from "../Utils/apiResponse";
import { clientIp, isTrustProxyConfigured } from "../Utils/ClientIp";

/**
 * Limite de tentativas por IP nas rotas sem login (card 19).
 *
 * A contagem fica na memória do processo: zera quando a API reinicia e não é compartilhada entre instâncias.
 * Com mais de uma instância, trocar o BlockingStore por um store compartilhado (Redis).
 */

export type AttemptLimitOptions = {
  /** Nome da rota nas variáveis e no log. */
  name: string;
  /** Tentativas permitidas; 0 desliga. */
  max: number;
  windowMinutes: number;
  /** Quais respostas contam como tentativa (as demais são devolvidas à contagem). */
  counts: (status: number) => boolean;
  /** Complemento da chave além do IP (ex.: a barbearia). */
  scope?: (req: any) => string;
};

type Entry = { hits: number; resetAt: number };

/**
 * Janela contada a partir da 1ª tentativa, que recomeça quando o limite é atingido: assim o bloqueio dura a janela
 * inteira. Tentar durante o bloqueio não o prolonga.
 */
class BlockingStore implements Store {
  readonly localKeys = true;
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly max: number, private readonly windowMs: number) {
    // Remove quem já venceu, para a memória não crescer com IPs que não voltam. Não segura o processo aberto.
    setInterval(() => this.removeExpired(), windowMs).unref();
  }

  increment(key: string): ClientRateLimitInfo {
    const now = Date.now();
    let entry = this.entries.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { hits: 0, resetAt: now + this.windowMs };
      this.entries.set(key, entry);
    }
    entry.hits++;
    if (entry.hits === this.max) entry.resetAt = now + this.windowMs;
    return { totalHits: entry.hits, resetTime: new Date(entry.resetAt) };
  }

  decrement(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.hits--;
    if (entry.hits <= 0) this.entries.delete(key);
  }

  resetKey(key: string): void {
    this.entries.delete(key);
  }

  private removeExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.entries) if (entry.resetAt <= now) this.entries.delete(key);
  }
}

let warnedUntrustedProxy = false;

/**
 * Atrás de um proxy sem TRUST_PROXY, todo mundo chega com o IP do proxy: 10 senhas erradas de uma pessoa travariam o
 * login de todos. Nesse caso o limite não é aplicado, e a API avisa no log.
 */
function behindUnknownProxy(req: any): boolean {
  if (isTrustProxyConfigured() || !req.headers["x-forwarded-for"]) return false;
  if (!warnedUntrustedProxy) {
    console.warn("[api] limite de tentativas DESLIGADO: a API está atrás de um proxy e TRUST_PROXY não foi definido");
    warnedUntrustedProxy = true;
  }
  return true;
}

export function attemptLimit(options: AttemptLimitOptions): RequestHandler {
  const { name, max, windowMinutes, counts, scope } = options;
  if (max === 0) return (_req, _res, next) => next();

  const windowMs = windowMinutes * 60_000;
  return rateLimit({
    windowMs,
    limit: max,
    store: new BlockingStore(max, windowMs),
    standardHeaders: false,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false }, // tratado em behindUnknownProxy
    skip: behindUnknownProxy,
    // IPv6 é agrupado por sub-rede: um cliente só tem milhões de endereços.
    keyGenerator: (req) => `${ipKeyGenerator(clientIp(req))}|${scope?.(req) ?? ""}`,
    // A tentativa é contada na chegada (segura rajadas) e devolvida se a resposta não for do tipo que conta.
    skipSuccessfulRequests: true,
    requestWasSuccessful: (_req, res) => !counts(res.statusCode),
    handler: (req: any, res) => {
      const seconds = Math.max(1, Math.ceil((req.rateLimit.resetTime.getTime() - Date.now()) / 1000));
      console.warn(`[api] limite de tentativas atingido: ${name}`);
      res.setHeader("Retry-After", String(seconds));
      ApiResponse.error(res, `Muitas tentativas. Tente novamente em ${Math.ceil(seconds / 60)} min.`, "TOO_MANY_ATTEMPTS", 429);
    },
  });
}

/** Inteiro do .env dentro do mínimo; ausente usa o padrão, e inválido também, com aviso. */
function intFromEnv(name: string, fallback: number, min: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (/^\d{1,5}$/.test(raw) && Number(raw) >= min) return Number(raw);
  console.warn(`[api] ${name} inválido: usando o padrão ${fallback}`);
  return fallback;
}

function limitFromEnv(
  prefix: string,
  defaults: { max: number; windowMinutes: number },
  rest: Pick<AttemptLimitOptions, "name" | "counts" | "scope">
): RequestHandler {
  return attemptLimit({
    ...rest,
    max: intFromEnv(`${prefix}_MAX`, defaults.max, 0),
    windowMinutes: intFromEnv(`${prefix}_WINDOW_MINUTES`, defaults.windowMinutes, 1),
  });
}

/** 10 senhas (ou e-mails) erradas → 15 min de bloqueio. Login certo não conta. */
export const loginLimit = limitFromEnv("RATE_LIMIT_LOGIN", { max: 10, windowMinutes: 15 }, {
  name: "login",
  counts: (status) => status === 401,
});

/** 5 barbearias cadastradas por hora. Cadastro com erro não conta. */
export const registerLimit = limitFromEnv("RATE_LIMIT_REGISTER", { max: 5, windowMinutes: 60 }, {
  name: "cadastro",
  counts: (status) => status === 201,
});

/** 20 agendamentos concluídos por hora em cada barbearia. */
export const publicBookingLimit = limitFromEnv("RATE_LIMIT_BOOKING", { max: 20, windowMinutes: 60 }, {
  name: "agendamento público",
  counts: (status) => status >= 200 && status < 300,
  scope: (req) => String(req.params.slug ?? "").toLowerCase(),
});
