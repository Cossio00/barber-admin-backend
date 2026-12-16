import { canTransition, InvoiceStatus, isOpenInvoice, mapAsaasPaymentStatus } from '../../src/Utils/InvoiceStatus';

/** Card 06: status próprio da fatura. */
describe('status da fatura', () => {
  it.each([
    ['PENDING', 'ISSUED'],
    ['AWAITING_RISK_ANALYSIS', 'ISSUED'],
    ['CONFIRMED', 'PAID'],
    ['RECEIVED', 'PAID'],
    ['RECEIVED_IN_CASH', 'PAID'],
    ['REFUNDED', 'CANCELED'],
    ['CHARGEBACK_REQUESTED', 'CANCELED'],
    ['CHARGEBACK_DISPUTE', 'CANCELED'],
    ['AWAITING_CHARGEBACK_REVERSAL', 'CANCELED'],
  ])('Asaas %s -> %s', (asaas, ours) => {
    expect(mapAsaasPaymentStatus(asaas)).toBe(ours);
  });

  it('status desconhecido, OVERDUE ou vazio -> null (quem chama decide)', () => {
    expect(mapAsaasPaymentStatus('XYZ')).toBeNull();
    expect(mapAsaasPaymentStatus('OVERDUE')).toBeNull();
    expect(mapAsaasPaymentStatus('REFUND_REQUESTED')).toBeNull();
    expect(mapAsaasPaymentStatus(null)).toBeNull();
    expect(mapAsaasPaymentStatus('')).toBeNull();
  });

  it('transições permitidas', () => {
    expect(canTransition('ISSUED', 'PAID')).toBe(true);
    expect(canTransition('ISSUED', 'FAILED')).toBe(true);
    expect(canTransition('ISSUED', 'CANCELED')).toBe(true);
    expect(canTransition('FAILED', 'PAID')).toBe(true); // erro de cobrança pode virar paga
    expect(canTransition('FAILED', 'FAILED')).toBe(true); // nova remessa recusada
    expect(canTransition('FAILED', 'CANCELED')).toBe(true);
    expect(canTransition('PAID', 'CANCELED')).toBe(true); // estorno integral / chargeback
  });

  it('transições proibidas (CT07)', () => {
    expect(canTransition('PAID', 'FAILED')).toBe(false);
    expect(canTransition('PAID', 'ISSUED')).toBe(false);
    expect(canTransition('PAID', 'PAID')).toBe(false);
    expect(canTransition('FAILED', 'ISSUED')).toBe(false);
    for (const to of Object.values(InvoiceStatus)) expect(canTransition('CANCELED', to)).toBe(false);
  });

  it('fatura em aberto', () => {
    expect(isOpenInvoice('ISSUED')).toBe(true);
    expect(isOpenInvoice('FAILED')).toBe(true);
    expect(isOpenInvoice('PAID')).toBe(false);
    expect(isOpenInvoice('CANCELED')).toBe(false);
  });
});
