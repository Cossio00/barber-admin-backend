import {
  DEFAULT_RETRY_SCHEDULE, firstAttemptAt, lastAttemptDay, nextAttemptAfterRefusal, parseRetrySchedule,
  resetRetryScheduleWarning, retryScheduleFromEnv,
} from '../../src/Utils/RetrySchedule';

describe('calendário de retentativas (card 10)', () => {
  afterEach(() => {
    delete process.env.BILLING_RETRY_SCHEDULE;
    resetRetryScheduleWarning();
    jest.restoreAllMocks();
  });

  it.each([
    ['0,1,2,3,4,5,6', [0, 1, 2, 3, 4, 5, 6]],
    ['0,1,3,6', [0, 1, 3, 6]],
    ['0', [0]],
    [' 2 , 5 ', [2, 5]],
  ])('"%s" é válido', (raw, expected) => {
    expect(parseRetrySchedule(raw)).toEqual(expected);
  });

  it.each(['', '   ', '3,1', '0,0,1', '-1,2', '1,a', '1.5', '1,,2'])('"%s" é inválido', (raw) => {
    expect(parseRetrySchedule(raw)).toBeNull();
  });

  it('CT06: inválido no .env usa o padrão e avisa uma vez só', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    process.env.BILLING_RETRY_SCHEDULE = '3,1';
    expect(retryScheduleFromEnv()).toEqual(DEFAULT_RETRY_SCHEDULE);
    expect(retryScheduleFromEnv()).toEqual(DEFAULT_RETRY_SCHEDULE);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/BILLING_RETRY_SCHEDULE inválido/);
  });

  it('ausente usa o padrão sem avisar', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(retryScheduleFromEnv()).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('1ª remessa e último dia', () => {
    expect(firstAttemptAt('2027-01-31', [0, 1])).toBe('2027-01-31 00:00:00');
    expect(firstAttemptAt('2027-01-31', [2, 5])).toBe('2027-02-02 00:00:00');
    expect(lastAttemptDay('2027-01-31', [0, 1, 3, 6])).toBe('2027-02-06');
  });

  it('próxima remessa depois de uma recusa é a 1ª data do calendário depois de hoje; esgotado = null', () => {
    const s = [0, 1, 3, 6];
    expect(nextAttemptAfterRefusal('2027-01-10', s, '2027-01-10')).toBe('2027-01-11 00:00:00');
    expect(nextAttemptAfterRefusal('2027-01-10', s, '2027-01-11')).toBe('2027-01-13 00:00:00');
    expect(nextAttemptAfterRefusal('2027-01-10', s, '2027-01-12')).toBe('2027-01-13 00:00:00'); // job atrasou: segue a data
    expect(nextAttemptAfterRefusal('2027-01-10', s, '2027-01-16')).toBeNull();
    expect(nextAttemptAfterRefusal('2027-01-10', [0], '2027-01-10')).toBeNull();
    expect(nextAttemptAfterRefusal('2026-12-31', [0, 1], '2026-12-31')).toBe('2027-01-01 00:00:00');
  });
});
