import { getAccessLevel, hasAccess } from '../../src/Utils/SubscriptionStatus';

const NOW = '2026-12-12 12:00:00';

describe('getAccessLevel (card 01, RF08)', () => {
  it.each([
    ['active', 'full'],
    ['past_due', 'full'],
    ['comped', 'full'],
    ['suspended', 'read_only'],
    ['canceled', 'read_only'],
    ['expired', 'read_only'],
    ['status_desconhecido', 'read_only'],
  ])('%s -> %s', (status, expected) => {
    expect(getAccessLevel({ status }, NOW)).toBe(expected);
  });

  it('trial no prazo -> full; vencido ou sem data -> read_only', () => {
    expect(getAccessLevel({ status: 'trialing', trial_ends_at: '2026-12-13 23:59:59' }, NOW)).toBe('full');
    expect(getAccessLevel({ status: 'trialing', trial_ends_at: '2026-12-11 23:59:59' }, NOW)).toBe('read_only');
    expect(getAccessLevel({ status: 'trialing', trial_ends_at: null }, NOW)).toBe('read_only');
  });

  it('sem assinatura -> read_only; hasAccess é o atalho de full', () => {
    expect(getAccessLevel(null, NOW)).toBe('read_only');
    expect(hasAccess({ status: 'active' }, NOW)).toBe(true);
    expect(hasAccess({ status: 'suspended' }, NOW)).toBe(false);
  });
});
