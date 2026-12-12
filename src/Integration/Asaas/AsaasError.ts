import { AsaasErrorItem } from './types';

/**
 * Erro de qualquer chamada ao Asaas.
 * - HTTP: resposta não-2xx (status + errors[] do Asaas);
 * - TIMEOUT: sem resposta dentro do prazo;
 * - NETWORK: falha de rede/DNS;
 * - NOT_CONFIGURED: ASAAS_API_URL/ASAAS_API_KEY ausentes.
 *
 * Atenção: em TIMEOUT/NETWORK de um POST, o Asaas pode ter gravado o recurso mesmo assim.
 * Quem chama deve conferir (ex.: findCustomerByExternalReference) antes de tentar de novo.
 */
export type AsaasErrorKind = 'HTTP' | 'TIMEOUT' | 'NETWORK' | 'NOT_CONFIGURED';

export class AsaasError extends Error {
  readonly kind: AsaasErrorKind;
  readonly status: number | null;
  readonly errors: AsaasErrorItem[];

  constructor(kind: AsaasErrorKind, message: string, status: number | null = null, errors: AsaasErrorItem[] = []) {
    super(message);
    this.name = 'AsaasError';
    this.kind = kind;
    this.status = status;
    this.errors = errors;
  }

  /** Código do primeiro erro do Asaas (ex.: "invalid_cpfCnpj"). */
  get code(): string | null {
    return this.errors[0]?.code ?? null;
  }

  hasCode(code: string): boolean {
    return this.errors.some((e) => e.code === code);
  }
}
