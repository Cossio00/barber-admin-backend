import { isValidCardExpiry, isValidCardNumber, isValidCcv, isValidPostalCode } from '../../src/Utils/Validators';

/** Card 07: validação local do cartão (antes de qualquer chamada ao Asaas). */
describe('validação de cartão', () => {
  it('número: Luhn, 13 a 19 dígitos, aceita máscara', () => {
    expect(isValidCardNumber('5263837253278275')).toBe(true);
    expect(isValidCardNumber('4539 6560 4839 2220')).toBe(true);
    expect(isValidCardNumber('347175696623141')).toBe(true); // Amex, 15 dígitos
    expect(isValidCardNumber('5263837253278276')).toBe(false); // dígito errado
    expect(isValidCardNumber('424242424242')).toBe(false); // 12 dígitos
    expect(isValidCardNumber('0000000000000000')).toBe(false);
    expect(isValidCardNumber(undefined)).toBe(false);
  });

  it('validade: vale até o fim do mês; vencida ou absurda é recusada', () => {
    expect(isValidCardExpiry('12', '2026', '2026-12-12')).toBe(true); // mês corrente
    expect(isValidCardExpiry('11', '2026', '2026-12-12')).toBe(false);
    expect(isValidCardExpiry('01', '2027', '2026-12-12')).toBe(true);
    expect(isValidCardExpiry('13', '2027', '2026-12-12')).toBe(false);
    expect(isValidCardExpiry('1', '2027', '2026-12-12')).toBe(false); // mês com 2 dígitos
    expect(isValidCardExpiry('12', '27', '2026-12-12')).toBe(false); // ano com 4 dígitos
    expect(isValidCardExpiry('12', '2060', '2026-12-12')).toBe(false); // mais de 20 anos
  });

  it('CVV com 3 ou 4 dígitos', () => {
    expect(isValidCcv('123')).toBe(true);
    expect(isValidCcv('1234')).toBe(true);
    expect(isValidCcv('12')).toBe(false);
    expect(isValidCcv('12a')).toBe(false);
  });

  it('CEP com 8 dígitos', () => {
    expect(isValidPostalCode('01310-100')).toBe(true);
    expect(isValidPostalCode('0131010')).toBe(false);
    expect(isValidPostalCode('00000000')).toBe(false);
  });
});
