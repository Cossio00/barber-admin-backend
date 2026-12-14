import dotenv from 'dotenv';

dotenv.config();

import express, { json } from 'express';
import cors from 'cors';
import routes from './routes';

const app = express();

const allowedOrigins = [
  'http://localhost:5173',
  'https://barber-admin.com',
];

const port = process.env.PORT || 3010;

app.use(json());
app.use(cors({
  origin: allowedOrigins,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true,
}));
app.use(routes);

app.listen(port, () => {
    console.log(`API running on port: ${port}`)
})