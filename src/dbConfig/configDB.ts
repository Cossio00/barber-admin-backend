/**
 * DB_SSL=true (mesma variável do runner de migrations): só conecta se o certificado do banco for válido.
 * Sem ela, a conexão é cifrada mas aceita qualquer certificado, como o do MySQL local.
 */
const ssl =
    process.env.DB_SSL === "true"
        ? { minVersion: "TLSv1.2", rejectUnauthorized: true }
        : { minVersion: "TLSv1.2", rejectUnauthorized: false };

const config = {
    db: {
        host: process.env.DB_HOST || "localhost",
        port: Number(process.env.DB_PORT || 3306),
        user: process.env.DB_USER || "",
        password: process.env.DB_PASSWORD || "",
        database: process.env.DB_NAME || process.env.DB_DATABASE || "barber_admin",
        ssl,
    }
};
  
export default config;