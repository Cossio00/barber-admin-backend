/** Planos do seed do card 01, fixos para os testes não dependerem dos dados locais. */
export const PLAN_SEED = [
  { planid: 'plan_basico', name: 'Básico', description: 'Até 2 profissionais (incluindo o dono)', max_barbers: 2, price_monthly: 49.9, price_yearly: 499, sort_order: 1 },
  { planid: 'plan_pro', name: 'Pro', description: 'Até 6 profissionais (incluindo o dono)', max_barbers: 6, price_monthly: 89.9, price_yearly: 899, sort_order: 2 },
  { planid: 'plan_premium', name: 'Premium', description: 'Profissionais ilimitados', max_barbers: null, price_monthly: 149.9, price_yearly: 1499, sort_order: 3 },
];
