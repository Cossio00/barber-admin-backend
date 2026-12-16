import { addDaysToDate, computeTrialEndsAt, daysLeftInTrial, diffInDays, getTrialDays } from '../../src/Utils/BillingDates';

describe('BillingDates', () => {
  it('fim do trial: 23:59:59 do 14º dia, contando o dia do cadastro (CT01 do card 02)', () => {
    expect(computeTrialEndsAt(new Date('2026-12-10T15:00:00-03:00'), 14)).toBe('2026-12-23 23:59:59');
  });

  it('usa a data de Brasília mesmo quando já é o dia seguinte em UTC', () => {
    expect(computeTrialEndsAt(new Date('2026-12-10T23:30:00-03:00'), 14)).toBe('2026-12-23 23:59:59');
  });

  it('atravessa a virada do ano', () => {
    expect(computeTrialEndsAt(new Date('2026-12-25T10:00:00-03:00'), 14)).toBe('2027-01-07 23:59:59');
  });

  it('dias restantes: 14 no 1º dia, 1 no último, 0 depois e sem data', () => {
    expect(daysLeftInTrial('2026-12-23 23:59:59', '2026-12-10 15:00:00')).toBe(14);
    expect(daysLeftInTrial('2026-12-23 23:59:59', '2026-12-23 23:00:00')).toBe(1);
    expect(daysLeftInTrial('2026-12-23 23:59:59', '2026-12-24 00:00:00')).toBe(0);
    expect(daysLeftInTrial(null, '2026-12-24 00:00:00')).toBe(0);
  });

  it('aritmética de datas', () => {
    expect(addDaysToDate('2027-02-28', 1)).toBe('2027-03-01');
    expect(diffInDays('2026-12-10', '2026-12-23')).toBe(13);
  });

  it('TRIAL_DAYS inválido ou ausente usa 14', () => {
    const original = process.env.TRIAL_DAYS;
    process.env.TRIAL_DAYS = 'abc';
    expect(getTrialDays()).toBe(14);
    process.env.TRIAL_DAYS = '0';
    expect(getTrialDays()).toBe(14);
    process.env.TRIAL_DAYS = '30';
    expect(getTrialDays()).toBe(30);
    process.env.TRIAL_DAYS = original;
  });
});
