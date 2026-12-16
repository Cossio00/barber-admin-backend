# Testes do backend

```bash
npm test
```

Roda testes unitários e de integração (Jest + Supertest) contra um banco **descartável**.

## Como funciona

- O banco de teste é `${DB_NAME}_test` (ex.: `barber_admin_test`), ou `TEST_DB_NAME` se definido. O nome **precisa** terminar com `_test`; caso contrário os testes não rodam.
- A cada execução, `tests/setup/globalSetup.ts` recria esse banco copiando a **estrutura** (tabelas, índices e FKs) do banco local `DB_NAME`. Nenhum dado é copiado e nenhum dump `.sql` fica no repositório.
- Os planos do seed vêm de `tests/setup/seed.ts`.
- O banco de desenvolvimento só é lido (para copiar a estrutura); nada é gravado nele.

## Pré-requisitos

- MySQL local rodando e o `.env` do backend preenchido (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `JWT_SECRET`).
- O banco local precisa estar com o schema atualizado (incluindo o SQL de cada card já aplicado), porque é dele que a estrutura é copiada.
- O usuário do MySQL precisa poder criar o banco `_test`.

## Organização

| Pasta | Conteúdo |
|---|---|
| `tests/unit` | Regras puras (datas de cobrança, nível de acesso) |
| `tests/integration/regression.test.ts` | Regressão de todas as rotas com acesso completo (dono, barbeiro, público, auth) |
| `tests/integration/*.test.ts` | Cenários de cada card do épico de assinatura |
| `tests/helpers` | Cadastro de barbearia, login, datas e alteração de assinatura |

Ao implementar um card, adicione os cenários dele e rode `npm test` inteiro antes de abrir a PR.

## Asaas

- `npm test` **nunca** chama o Asaas real: por padrão a URL aponta para uma porta fechada, e os testes do gateway (`tests/integration/asaasGateway.test.ts`) usam um servidor falso local (`tests/helpers/fakeAsaas.ts`).
- Para testar contra o **sandbox** de verdade (cria e apaga um customer e uma subscription de teste):

```bash
npm run asaas:smoke
```

Requer `ASAAS_API_URL` e `ASAAS_API_KEY` de sandbox no `.env` (veja `.env.example`). O script recusa rodar se a URL não for de sandbox.
