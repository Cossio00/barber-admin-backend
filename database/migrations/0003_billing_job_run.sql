-- =====================================================================
-- 0003_billing_job_run.sql
-- Registro das execuções das rotinas de cobrança (card 20). A API usa para
-- saber se a rotina do dia já rodou e refazer a que se perdeu, e a rota
-- GET /health/billing usa para o alerta.
--
-- Sem finished_at = execução interrompida (conta como não concluída).
-- Datas no horário de Brasília, como nas demais tabelas do épico.
-- =====================================================================

CREATE TABLE IF NOT EXISTS `billing_job_run` (
  `runid`       varchar(30) NOT NULL,
  `routine`     enum('faturamento','cobranca','completo') NOT NULL,
  `origin`      enum('SCHEDULED','RECOVERY','MANUAL') NOT NULL,
  `started_at`  datetime NOT NULL,
  `finished_at` datetime DEFAULT NULL,
  `failures`    int DEFAULT NULL,
  `summary`     json DEFAULT NULL,
  PRIMARY KEY (`runid`),
  KEY `idx_job_run_routine` (`routine`,`started_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
