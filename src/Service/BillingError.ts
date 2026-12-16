/** Erro de regra de negócio da cobrança (cartão, remessa), já com o status HTTP adequado. */
export class BillingError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "BillingError";
  }
}
