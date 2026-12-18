-- =====================================================================
-- 0002_categoria_compartilhada_estrutura.sql
-- Passo 1/3: estrutura nova (somente aditivo, nao quebra o codigo atual).
--
--  * barbershop.barbershopallowpriceoverride: o owner liga/desliga a
--    possibilidade de os barbeiros terem preco proprio.
--  * category ganha UNIQUE (categoryid, barbershopid) para permitir FK
--    composta e garantir que categoryuser nunca cruze barbearias.
--  * categoryuser: quais categorias cada barbeiro realiza (+ preco opcional).
--
-- Um DDL por statement de proposito (TiDB nao e transacional em DDL).
-- =====================================================================

ALTER TABLE `barbershop`
  ADD COLUMN `barbershopallowpriceoverride` tinyint NOT NULL DEFAULT '0' AFTER `barbershopslug`;

ALTER TABLE `category`
  ADD UNIQUE KEY `uk_category_id_shop` (`categoryid`,`barbershopid`);

CREATE TABLE IF NOT EXISTS `categoryuser` (
  `categoryid`   int         NOT NULL,
  `userid`       varchar(30) NOT NULL,
  `barbershopid` varchar(30) NOT NULL,
  `active`       tinyint     NOT NULL DEFAULT '1',
  `customvalue`  double      DEFAULT NULL,
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`categoryid`,`userid`),
  KEY `idx_cu_category_shop` (`categoryid`,`barbershopid`),
  KEY `idx_cu_user_shop` (`userid`,`barbershopid`),
  KEY `barbershopid` (`barbershopid`),
  CONSTRAINT `fk_cu_category` FOREIGN KEY (`categoryid`, `barbershopid`) REFERENCES `category` (`categoryid`, `barbershopid`),
  CONSTRAINT `fk_cu_user` FOREIGN KEY (`userid`, `barbershopid`) REFERENCES `users` (`userid`, `barbershopid`),
  CONSTRAINT `chk_cu_value` CHECK ((`customvalue` is null) or (`customvalue` >= 0))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;