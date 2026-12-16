import dotenv from 'dotenv';

dotenv.config();

import express, { json } from 'express';
import cors from 'cors';
import routes from './routes';
import { startBillingScheduler, startMissedRoutineRecovery } from './Jobs/scheduler';
import { trustedProxyHops } from './Utils/ClientIp';

const app = express();

const allowedOrigins = [
  'http://localhost:5173',
  'https://barber-admin.com',
];

const port = process.env.PORT || 3010;

// Atrás de proxy (Render), sem isto o IP enviado ao Asaas seria o do proxy, não o do cliente.
app.set('trust proxy', trustedProxyHops());

app.use(json());
app.use(cors({
  origin: allowedOrigins,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true,
}));
app.use(routes);

// Corpo JSON inválido: responde 400 sem logar. A mensagem do parser traz um trecho do corpo,
// que no checkout pode ter dados de cartão (card 08, RF09).
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err?.type === 'entity.parse.failed') {
        return res.status(400).json({ success: false, message: 'Corpo da requisição inválido.', error: 'INVALID_JSON' });
    }
    console.error('Unhandled error:', err?.message ?? 'erro desconhecido');
    return res.status(500).json({ success: false, message: 'Erro interno.', error: 'INTERNAL_ERROR' });
});

// Só sobe o servidor quando este arquivo é a entrada (npm run dev / npm start).
// Os testes importam o `app` sem abrir porta.
if (require.main === module) {
    app.listen(port, () => {
        console.log(`API running on port: ${port}`)
    })
    startBillingScheduler();
    startMissedRoutineRecovery();
}

export default app;
