/*
 * Validações de dados de cadastro (telefone, email, CPF).
 * Mantidas iguais às regras do frontend (src/lib/validators.ts).
 */

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const EMAIL_MAX_LENGTH = 100;

export function onlyDigits(value: unknown): string {
  return String(value ?? "").replace(/\D/g, "");
}

/** Verdadeiro se o valor não foi informado (undefined, null ou string vazia). */
export function isBlank(value: unknown): boolean {
  return value === undefined || value === null || String(value).trim() === "";
}

/**
 * Telefone brasileiro: 10 (fixo) ou 11 (celular) dígitos, DDD sem zero
 * e celular começando com 9. Recebe o valor com ou sem máscara.
 */
export function isValidPhone(value: unknown): boolean {
  const digits = onlyDigits(value);

  if (digits.length !== 10 && digits.length !== 11) return false;
  if (/^(\d)\1+$/.test(digits)) return false;
  if (digits[0] === "0" || digits[1] === "0") return false;
  if (digits.length === 11 && digits[2] !== "9") return false;

  return true;
}

export function normalizeEmail(value: unknown): string {
  return String(value ?? "").trim().toLowerCase();
}

export function isValidEmail(value: unknown): boolean {
  if (typeof value !== "string") return false;

  const email = normalizeEmail(value);

  return email.length <= EMAIL_MAX_LENGTH && EMAIL_REGEX.test(email);
}

/** CPF com dígitos verificadores conferidos. Recebe o valor com ou sem máscara. */
export function isValidCpf(value: unknown): boolean {
  const cpf = onlyDigits(value);

  if (cpf.length !== 11 || /^(\d)\1+$/.test(cpf)) return false;

  const checkDigit = (length: number) => {
    let sum = 0;

    for (let i = 0; i < length; i++) {
      sum += Number(cpf[i]) * (length + 1 - i);
    }

    const rest = (sum * 10) % 11;

    return rest === 10 ? 0 : rest;
  };

  return checkDigit(9) === Number(cpf[9]) && checkDigit(10) === Number(cpf[10]);
}

/** CNPJ com dígitos verificadores conferidos. Recebe o valor com ou sem máscara. */
export function isValidCnpj(value: unknown): boolean {
  const cnpj = onlyDigits(value);

  if (cnpj.length !== 14 || /^(\d)\1+$/.test(cnpj)) return false;

  const checkDigit = (length: number) => {
    const weights = length === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const sum = weights.reduce((acc, weight, i) => acc + Number(cnpj[i]) * weight, 0);
    const rest = sum % 11;

    return rest < 2 ? 0 : 11 - rest;
  };

  return checkDigit(12) === Number(cnpj[12]) && checkDigit(13) === Number(cnpj[13]);
}

/** CPF (11 dígitos) ou CNPJ (14 dígitos) válido. */
export function isValidCpfCnpj(value: unknown): boolean {
  const digits = onlyDigits(value);
  return digits.length === 11 ? isValidCpf(digits) : digits.length === 14 ? isValidCnpj(digits) : false;
}
