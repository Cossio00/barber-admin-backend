import { addMonthsAnchored, anchorDayOf, computeBillingPeriod, firstPaidPeriodStart } from '../../src/Utils/BillingDates';

/** Card 06: período da fatura com dia fixo de cobrança. */
describe('período da fatura', () => {
  it('mensal comum: termina na véspera do próximo vencimento às 23:59:59', () => {
    expect(computeBillingPeriod('2026-12-12', 'MONTHLY')).toEqual({
      periodStart: '2026-12-12 00:00:00', periodEnd: '2027-01-11 23:59:59', nextStart: '2027-01-12',
    });
  });

  it('anual: 1 ano, terminando na véspera', () => {
    expect(computeBillingPeriod('2026-12-12', 'YEARLY')).toEqual({
      periodStart: '2026-12-12 00:00:00', periodEnd: '2027-12-11 23:59:59', nextStart: '2027-12-12',
    });
  });

  it('dia fixo 31: usa o último dia nos meses sem 31 e volta ao 31 quando o mês tem', () => {
    const dates = [0, 1, 2, 3, 4].map((n) => addMonthsAnchored('2027-01-31', n, 31));
    expect(dates).toEqual(['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31']);
  });

  it('fevereiro de ano bissexto', () => {
    expect(addMonthsAnchored('2028-01-31', 1, 31)).toBe('2028-02-29');
  });

  it('a partir de um mês curto, a âncora (não o dia atual) define o próximo vencimento', () => {
    // Período que começou em 28/02 por causa da âncora 31: o próximo é 31/03, não 28/03.
    expect(computeBillingPeriod('2027-02-28', 'MONTHLY', 31)).toEqual({
      periodStart: '2027-02-28 00:00:00', periodEnd: '2027-03-30 23:59:59', nextStart: '2027-03-31',
    });
  });

  it('anual em 29/02: 28/02 nos anos comuns', () => {
    expect(computeBillingPeriod('2028-02-29', 'YEARLY').nextStart).toBe('2029-02-28');
    expect(addMonthsAnchored('2029-02-28', 36, 29)).toBe('2032-02-29');
  });

  it('virada de ano e meses negativos', () => {
    expect(addMonthsAnchored('2026-12-15', 1, 15)).toBe('2027-01-15');
    expect(addMonthsAnchored('2027-01-15', -1, 15)).toBe('2026-12-15');
  });

  it('âncora inválida é recusada', () => {
    expect(() => addMonthsAnchored('2026-12-12', 1, 0)).toThrow(RangeError);
    expect(() => addMonthsAnchored('2026-12-12', 1, 32)).toThrow(RangeError);
  });

  it('dia de cobrança = dia do início', () => {
    expect(anchorDayOf('2026-12-05')).toBe(5);
  });

  describe('início do 1º período pago', () => {
    const now = '2026-12-12 15:00:00';
    it('no trial: dia seguinte ao fim do trial (mantém os dias restantes)', () => {
      expect(firstPaidPeriodStart('2026-12-25 23:59:59', true, now)).toBe('2026-12-26');
    });
    it('no último dia do trial: dia seguinte', () => {
      expect(firstPaidPeriodStart('2026-12-12 23:59:59', true, now)).toBe('2026-12-13');
    });
    it('trial vencido, ou fora do trial: hoje', () => {
      expect(firstPaidPeriodStart('2026-12-11 23:59:59', true, now)).toBe('2026-12-12');
      expect(firstPaidPeriodStart('2026-12-25 23:59:59', false, now)).toBe('2026-12-12');
      expect(firstPaidPeriodStart(null, true, now)).toBe('2026-12-12');
    });
  });
});
