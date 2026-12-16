import { AsaasError } from './AsaasError';
import { AsaasErrorItem } from './types';

/**
 * Cliente HTTP de baixo nível da API v3 do Asaas: autenticação, timeout, erros e logs seguros.
 * Não conhece regras de negócio; quem usa é o AsaasGateway.
 */

export type AsaasConfig = {
  apiUrl: string;
  apiKey: string;
  timeoutMs: number;
  userAgent: string;
};

const DEFAULT_TIMEOUT_MS = 15_000;
/** O Asaas recomenda no mínimo 60 s nas cobranças com cartão (a autorização passa pela adquirente). */
const DEFAULT_CHARGE_TIMEOUT_MS = 60_000;

/** Prazo das chamadas que cobram um cartão (ASAAS_CHARGE_TIMEOUT_MS; padrão 60 s). */
export function chargeTimeoutFromEnv(): number {
  const value = Number(process.env.ASAAS_CHARGE_TIMEOUT_MS);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_CHARGE_TIMEOUT_MS;
}

export type RequestOptions = {
  /** Sobrescreve o prazo padrão (ex.: cobrança com cartão). */
  timeoutMs?: number;
};
export const NOT_CONFIGURED_MESSAGE = 'Integração de pagamento não configurada';

/** Lê a configuração a cada chamada: o servidor sobe mesmo sem as variáveis (RF07). */
export function configFromEnv(): AsaasConfig {
  const timeout = Number(process.env.ASAAS_TIMEOUT_MS);
  return {
    apiUrl: (process.env.ASAAS_API_URL || '').replace(/\/+$/, ''),
    apiKey: process.env.ASAAS_API_KEY || '',
    timeoutMs: Number.isInteger(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
    // Obrigatório para contas Asaas criadas a partir de 13/06/2024.
    userAgent: process.env.ASAAS_USER_AGENT || 'BarberAdmin/1.0 (Node.js)',
  };
}

/** Esconde CPF/CNPJ e sequências longas de dígitos em textos que vão para o log. */
export function maskSensitive(text: string): string {
  return text.replace(/\d[\d.\-/]{9,}\d/g, (match) => {
    const digits = match.replace(/\D/g, '');
    return digits.length >= 11 ? `***${digits.slice(-2)}` : match;
  });
}

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

const TIMEOUT_CODES = new Set(['UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ETIMEDOUT']);

function parseJson(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export class AsaasClient {
  constructor(private readonly getConfig: () => AsaasConfig = configFromEnv) {}

  /** true quando URL e chave estão configuradas (sem fazer chamada). */
  isConfigured(): boolean {
    const config = this.getConfig();
    return !!config.apiUrl && !!config.apiKey;
  }

  async request<T>(method: Method, path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
    const config = this.getConfig();
    if (!config.apiUrl || !config.apiKey) {
      throw new AsaasError('NOT_CONFIGURED', NOT_CONFIGURED_MESSAGE);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? config.timeoutMs);
    const startedAt = Date.now();

    try {
      // O prazo cobre a resposta inteira (headers e corpo), não só a conexão.
      const response = await fetch(`${config.apiUrl}${path}`, {
        method,
        headers: {
          access_token: config.apiKey,
          'Content-Type': 'application/json',
          'User-Agent': config.userAgent,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      const payload: any = parseJson(text);

      if (!response.ok) {
        const errors: AsaasErrorItem[] = Array.isArray(payload?.errors)
          ? payload.errors.map((e: any) => ({ code: String(e?.code ?? ''), description: String(e?.description ?? '') }))
          : [];
        const summary = errors.map((e) => `${e.code}: ${e.description}`).join('; ') || `HTTP ${response.status}`;
        this.log(method, path, `${response.status} ${errors.map((e) => e.code).join(',')}`, startedAt);
        throw new AsaasError('HTTP', maskSensitive(summary), response.status, errors);
      }

      return payload as T;
    } catch (err: any) {
      if (err instanceof AsaasError) throw err;
      // Timeout nosso (abort) ou os timeouts internos do fetch do Node (conexão ~10 s, headers, corpo).
      const timedOut = controller.signal.aborted || TIMEOUT_CODES.has(err?.cause?.code) || TIMEOUT_CODES.has(err?.code);
      this.log(method, path, timedOut ? 'TIMEOUT' : `NETWORK (${err?.cause?.code ?? err?.name ?? 'erro'})`, startedAt);
      throw timedOut
        ? new AsaasError('TIMEOUT', `Asaas não respondeu em ${Math.round((Date.now() - startedAt) / 1000)} s`)
        : new AsaasError('NETWORK', 'Falha de comunicação com o Asaas');
    } finally {
      clearTimeout(timer);
    }
  }

  /** Log mínimo: método, caminho (só ids do Asaas), resultado e duração. Nunca corpo, chave ou dados pessoais. */
  private log(method: Method, path: string, result: string, startedAt: number): void {
    const cleanPath = maskSensitive(path.split('?')[0]);
    console.warn(`[asaas] ${method} ${cleanPath} -> ${result} (${Date.now() - startedAt} ms)`);
  }
}
