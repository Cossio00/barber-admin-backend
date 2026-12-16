-- =====================================================================
-- 0002_assinatura.sql
-- Épico de assinatura (Asaas): leva o banco da 0001 ao estado que a
-- feature/assinatura usa. Reúne o SQL aplicado à mão nos cards 01, 06, 08 e 13.
--
--   1. Seis tabelas novas, em ordem de dependência: plan, subscription,
--      subscription_payment, payment_card, billing_attempt, billing_event.
--   2. Os três planos (preços provisórios: decisão D30).
--   3. Coluna barbershop.cpf_cnpj.
--
-- Banco que JÁ tem as tabelas do épico criadas à mão: não execute, registre
-- com "npm run db:migrate:baseline -- 0002". Se executar, as tabelas e os
-- planos ficam como estão e o ALTER final falha com "Duplicate column name".
--
-- O ALTER é o último comando de propósito: é o único que não pode ser
-- repetido. Se algo falhar antes dele, basta corrigir e rodar de novo.
--
-- Barbearias que já existem não recebem assinatura aqui: a API cria o trial
-- sob demanda (card 02, RF05).
-- =====================================================================

CREATE TABLE IF NOT EXISTS `plan` (
  `planid`        varchar(30)   NOT NULL,
  `name`          varchar(60)   NOT NULL,
  `description`   varchar(255)  DEFAULT NULL,
  `max_barbers`   int           DEFAULT NULL, -- NULL = ilimitado
  `price_monthly` decimal(10,2) NOT NULL,
  `price_yearly`  decimal(10,2) NOT NULL,
  `active`        tinyint       NOT NULL DEFAULT '1',
  `sort_order`    int           NOT NULL DEFAULT '0',
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`planid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Uma assinatura por barbearia. `price` é o preço congelado na contratação.
CREATE TABLE IF NOT EXISTS `subscription` (
  `subscriptionid`       varchar(30) NOT NULL,
  `barbershopid`         varchar(30) NOT NULL,
  `planid`               varchar(30) NOT NULL,
  `cycle`                enum('MONTHLY','YEARLY') NOT NULL DEFAULT 'MONTHLY',
  `price`                decimal(10,2) DEFAULT NULL,
  `status`               enum('trialing','active','past_due','suspended','canceled','expired','comped') NOT NULL,
  `first_paid_at`        datetime DEFAULT NULL,
  `sale_date`            datetime DEFAULT NULL,
  `trial_ends_at`        datetime DEFAULT NULL,
  `current_period_end`   datetime DEFAULT NULL,
  `billing_anchor_day`   tinyint DEFAULT NULL,
  `cancel_at_period_end` tinyint NOT NULL DEFAULT '0',
  `canceled_at`          datetime DEFAULT NULL,
  `cancel_reason`        enum('PRICE','NOT_USING','CLOSED','MISSING_FEATURES','SWITCHED_SYSTEM','OTHER') DEFAULT NULL,
  `cancel_reason_detail` varchar(500) DEFAULT NULL,
  `past_due_since`       datetime DEFAULT NULL,
  `suspended_at`         datetime DEFAULT NULL,
  `pending_planid`       varchar(30) DEFAULT NULL,
  `pending_cycle`        enum('MONTHLY','YEARLY') DEFAULT NULL,
  `pending_price`        decimal(10,2) DEFAULT NULL,
  `asaas_customer_id`    varchar(50) DEFAULT NULL,
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`subscriptionid`),
  UNIQUE KEY `uq_subscription_barbershop` (`barbershopid`),
  KEY `idx_subscription_status` (`status`),
  KEY `fk_subscription_plan` (`planid`),
  KEY `fk_subscription_pending_plan` (`pending_planid`),
  CONSTRAINT `fk_subscription_barbershop` FOREIGN KEY (`barbershopid`) REFERENCES `barbershop` (`barbershopid`),
  CONSTRAINT `fk_subscription_pending_plan` FOREIGN KEY (`pending_planid`) REFERENCES `plan` (`planid`),
  CONSTRAINT `fk_subscription_plan` FOREIGN KEY (`planid`) REFERENCES `plan` (`planid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Faturas. As colunas geradas garantem, por assinatura, uma única fatura em
-- aberto (open_marker) e um único pagamento por período (paid_period).
CREATE TABLE IF NOT EXISTS `subscription_payment` (
  `paymentid`        varchar(30) NOT NULL,
  `subscriptionid`   varchar(30) NOT NULL,
  `origin`           enum('CHECKOUT','RENEWAL','UPGRADE') NOT NULL,
  `planid`           varchar(30) NOT NULL,
  `cycle`            enum('MONTHLY','YEARLY') NOT NULL,
  `asaas_payment_id` varchar(50) DEFAULT NULL,
  `value`            decimal(10,2) NOT NULL,
  `status`           enum('ISSUED','PAID','FAILED','CANCELED') NOT NULL,
  `asaas_status`     varchar(40) DEFAULT NULL,
  `due_date`         date NOT NULL,
  `period_start`     datetime NOT NULL,
  `period_end`       datetime NOT NULL,
  `paid_at`          datetime DEFAULT NULL,
  `paid_value`       decimal(10,2) DEFAULT NULL,
  `net_value`        decimal(10,2) DEFAULT NULL,
  `refunded_value`   decimal(10,2) NOT NULL DEFAULT '0.00',
  `next_attempt_at`  datetime DEFAULT NULL,
  `canceled_at`      datetime DEFAULT NULL,
  `cancel_reason`    enum('CHECKOUT_REPLACED','ABANDONED','TRIAL_EXPIRED','REFUND','CHARGEBACK','SUBSCRIPTION_CANCELED','UPGRADE_FAILED','PLAN_CHANGED') DEFAULT NULL,
  `receipt_url`      varchar(255) DEFAULT NULL,
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `open_marker` tinyint GENERATED ALWAYS AS (if((`status` in (_utf8mb4'ISSUED',_utf8mb4'FAILED')),1,NULL)) VIRTUAL,
  `paid_period` datetime GENERATED ALWAYS AS (if(((`status` = _utf8mb4'PAID') and (`origin` <> _utf8mb4'UPGRADE')),`period_start`,NULL)) VIRTUAL,
  PRIMARY KEY (`paymentid`),
  UNIQUE KEY `uq_payment_asaas` (`asaas_payment_id`),
  UNIQUE KEY `uq_payment_open` (`subscriptionid`,`open_marker`),
  UNIQUE KEY `uq_payment_paid_period` (`subscriptionid`,`paid_period`),
  KEY `idx_payment_subscription` (`subscriptionid`),
  KEY `idx_payment_next_attempt` (`status`,`next_attempt_at`),
  KEY `fk_payment_plan` (`planid`),
  CONSTRAINT `fk_payment_plan` FOREIGN KEY (`planid`) REFERENCES `plan` (`planid`),
  CONSTRAINT `fk_payment_subscription` FOREIGN KEY (`subscriptionid`) REFERENCES `subscription` (`subscriptionid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Cartão tokenizado e titular. Número, validade e CVV nunca são gravados.
-- active_marker garante um único cartão ativo por barbearia.
CREATE TABLE IF NOT EXISTS `payment_card` (
  `cardid`                varchar(30) NOT NULL,
  `barbershopid`          varchar(30) NOT NULL,
  `status`                enum('ACTIVE','REPLACED','REJECTED') NOT NULL,
  `asaas_card_token`      varchar(100) DEFAULT NULL,
  `brand`                 varchar(20)  DEFAULT NULL,
  `last4`                 char(4)      DEFAULT NULL,
  `holder_name`           varchar(100) DEFAULT NULL,
  `holder_full_name`      varchar(100) DEFAULT NULL,
  `holder_cpf_cnpj`       varchar(14)  DEFAULT NULL,
  `holder_email`          varchar(255) DEFAULT NULL,
  `holder_phone`          varchar(20)  DEFAULT NULL,
  `holder_postal_code`    char(8)      DEFAULT NULL,
  `holder_address_number` varchar(20)  DEFAULT NULL,
  `remote_ip`             varchar(45)  NOT NULL,
  `error_code`            varchar(60)  DEFAULT NULL,
  `error_message`         varchar(255) DEFAULT NULL,
  `created_by`            varchar(30)  NOT NULL,
  `created_at`  datetime DEFAULT CURRENT_TIMESTAMP,
  `replaced_at` datetime DEFAULT NULL,
  `active_marker` tinyint GENERATED ALWAYS AS (if((`status` = _utf8mb4'ACTIVE'),1,NULL)) VIRTUAL,
  PRIMARY KEY (`cardid`),
  UNIQUE KEY `uq_card_active` (`barbershopid`,`active_marker`),
  KEY `idx_card_barbershop_created` (`barbershopid`,`created_at`),
  KEY `fk_card_user` (`created_by`,`barbershopid`),
  CONSTRAINT `fk_card_barbershop` FOREIGN KEY (`barbershopid`) REFERENCES `barbershop` (`barbershopid`),
  CONSTRAINT `fk_card_user` FOREIGN KEY (`created_by`, `barbershopid`) REFERENCES `users` (`userid`, `barbershopid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Remessas: cada tentativa de cobrança de uma fatura no cartão.
CREATE TABLE IF NOT EXISTS `billing_attempt` (
  `attemptid`        varchar(30) NOT NULL,
  `paymentid`        varchar(30) NOT NULL,
  `attempt_number`   int NOT NULL,
  `origin`           enum('CHECKOUT','SCHEDULED','CARD_UPDATE','UPGRADE') NOT NULL,
  `cardid`           varchar(30) NOT NULL,
  `card_brand`       varchar(20) DEFAULT NULL,
  `card_last4`       char(4) DEFAULT NULL,
  `value`            decimal(10,2) NOT NULL,
  `result`           enum('PROCESSING','APPROVED','REFUSED','PENDING_ANALYSIS','ERROR','TIMEOUT') NOT NULL,
  `http_status`      int DEFAULT NULL,
  `error_code`       varchar(60) DEFAULT NULL,
  `error_message`    varchar(255) DEFAULT NULL,
  `asaas_payment_id` varchar(50) DEFAULT NULL,
  `request_payload`  json NOT NULL,
  `response_payload` json DEFAULT NULL,
  `requested_at`     datetime(3) NOT NULL,
  `responded_at`     datetime(3) DEFAULT NULL,
  `duration_ms`      int DEFAULT NULL,
  `resolved_by`      enum('SYNC','WEBHOOK','RECONCILIATION') DEFAULT NULL,
  PRIMARY KEY (`attemptid`),
  UNIQUE KEY `uq_attempt_number` (`paymentid`,`attempt_number`),
  KEY `idx_attempt_result` (`result`),
  KEY `fk_attempt_card` (`cardid`),
  CONSTRAINT `fk_attempt_card` FOREIGN KEY (`cardid`) REFERENCES `payment_card` (`cardid`),
  CONSTRAINT `fk_attempt_payment` FOREIGN KEY (`paymentid`) REFERENCES `subscription_payment` (`paymentid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Webhooks recebidos do Asaas (idempotência por asaas_event_id).
CREATE TABLE IF NOT EXISTS `billing_event` (
  `eventid`          varchar(30) NOT NULL,
  `asaas_event_id`   varchar(80) NOT NULL,
  `event`            varchar(60) NOT NULL,
  `payload`          json NOT NULL,
  `processed_at`     datetime DEFAULT NULL,
  `error`            text,
  `process_attempts` int NOT NULL DEFAULT '0',
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`eventid`),
  UNIQUE KEY `uq_billing_event_asaas` (`asaas_event_id`),
  KEY `idx_event_pending` (`processed_at`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Plano que já existe fica como está (não sobrescreve preço ajustado no banco).
INSERT INTO `plan` (`planid`, `name`, `description`, `max_barbers`, `price_monthly`, `price_yearly`, `sort_order`) VALUES
  ('plan_basico',  'Básico',  'Até 2 profissionais (incluindo o dono)', 2,     49.90,  499.00, 1),
  ('plan_pro',     'Pro',     'Até 6 profissionais (incluindo o dono)', 6,     89.90,  899.00, 2),
  ('plan_premium', 'Premium', 'Profissionais ilimitados',               NULL, 149.90, 1499.00, 3)
ON DUPLICATE KEY UPDATE `planid` = `plan`.`planid`;

-- Manter por último (ver cabeçalho).
ALTER TABLE `barbershop` ADD COLUMN `cpf_cnpj` varchar(14) DEFAULT NULL AFTER `barbershopslug`;
