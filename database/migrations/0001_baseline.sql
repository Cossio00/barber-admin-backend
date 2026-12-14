-- =====================================================================
-- 0001_baseline.sql
-- Estado do banco barber_admin em 2026-12-10 (gerado do dump do Workbench).
-- Tudo com IF NOT EXISTS: seguro em banco vazio. Em um banco que já
-- tem tabelas NÃO altera nada (ver instruções: usar "baseline" em prod).
-- Limpezas feitas no dump: removidos DROP TABLE, AUTO_INCREMENT=N e as
-- diretivas /*!40101 ... */ do mysqldump; tabelas ordenadas por dependência.
-- =====================================================================

CREATE TABLE IF NOT EXISTS `barbershop` (
  `barbershopid`   varchar(30)  NOT NULL,
  `barbershopname` varchar(100) NOT NULL,
  `barbershopslug` varchar(150) NOT NULL,
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`barbershopid`),
  UNIQUE KEY `barbershopslug` (`barbershopslug`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `users` (
  `userid`        varchar(30)  NOT NULL,
  `username`      varchar(100) NOT NULL,
  `email`         varchar(100) NOT NULL,
  `password_hash` varchar(255) NOT NULL,
  `phone`         varchar(20)  DEFAULT NULL,
  `role`          enum('owner','barber') NOT NULL DEFAULT 'barber',
  `active`        tinyint NOT NULL DEFAULT '1',
  `barbershopid`  varchar(30)  NOT NULL,
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`userid`),
  UNIQUE KEY `email` (`email`),
  UNIQUE KEY `uk_users_id_shop` (`userid`,`barbershopid`),
  KEY `barbershopid` (`barbershopid`),
  CONSTRAINT `users_ibfk_1` FOREIGN KEY (`barbershopid`) REFERENCES `barbershop` (`barbershopid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `client` (
  `clientid`    varchar(30)  NOT NULL,
  `clientname`  varchar(100) NOT NULL,
  `clientemail` varchar(100) DEFAULT NULL,
  `clientphone` varchar(20)  NOT NULL,
  `clientcpf`   varchar(11)  DEFAULT NULL,
  PRIMARY KEY (`clientid`),
  UNIQUE KEY `uq_client_cpf` (`clientcpf`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `barbershopclient` (
  `barbershopid` varchar(30) NOT NULL,
  `clientid`     varchar(30) NOT NULL,
  `active`       tinyint NOT NULL DEFAULT '1',
  `created_at`   datetime DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`barbershopid`,`clientid`),
  KEY `clientid` (`clientid`),
  CONSTRAINT `barbershopclient_ibfk_1` FOREIGN KEY (`barbershopid`) REFERENCES `barbershop` (`barbershopid`),
  CONSTRAINT `barbershopclient_ibfk_2` FOREIGN KEY (`clientid`) REFERENCES `client` (`clientid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `category` (
  `categoryid`          int NOT NULL AUTO_INCREMENT,
  `categorydescription` varchar(100) NOT NULL,
  `categoryvalue`       double NOT NULL,
  `categoryduration`    smallint unsigned NOT NULL DEFAULT '30',
  `categoryactive`      tinyint NOT NULL DEFAULT '1',
  `categoryuserid`      varchar(30) NOT NULL,
  `barbershopid`        varchar(30) NOT NULL,
  PRIMARY KEY (`categoryid`),
  KEY `barbershopid` (`barbershopid`),
  KEY `idx_category_user` (`categoryuserid`),
  KEY `fk_category_user` (`categoryuserid`,`barbershopid`),
  CONSTRAINT `category_ibfk_1` FOREIGN KEY (`barbershopid`) REFERENCES `barbershop` (`barbershopid`),
  CONSTRAINT `fk_category_user` FOREIGN KEY (`categoryuserid`, `barbershopid`) REFERENCES `users` (`userid`, `barbershopid`),
  CONSTRAINT `chk_category_duration` CHECK ((`categoryduration` > 0))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `service` (
  `serviceid`         varchar(30) NOT NULL,
  `serviceclientid`   varchar(30) NOT NULL,
  `serviceuserid`     varchar(30) NOT NULL,
  `servicedate`       datetime NOT NULL,
  `servicecategoryid` int NOT NULL,
  `serviceduration`   smallint unsigned NOT NULL,
  `servicevalue`      double NOT NULL,
  `servicestatus`     enum('agendado','concluido','cancelado') NOT NULL DEFAULT 'agendado',
  `barbershopid`      varchar(30) NOT NULL,
  `activeslot` datetime GENERATED ALWAYS AS (if((`servicestatus` <> _utf8mb4'cancelado'),`servicedate`,NULL)) VIRTUAL,
  PRIMARY KEY (`serviceid`),
  UNIQUE KEY `uk_service_barber_slot` (`serviceuserid`,`activeslot`),
  KEY `barbershopid` (`barbershopid`),
  KEY `serviceclientid` (`serviceclientid`),
  KEY `servicecategoryid` (`servicecategoryid`),
  KEY `idx_service_date` (`servicedate`),
  KEY `idx_service_user_date` (`serviceuserid`,`servicedate`),
  KEY `fk_service_user` (`serviceuserid`,`barbershopid`),
  CONSTRAINT `fk_service_user` FOREIGN KEY (`serviceuserid`, `barbershopid`) REFERENCES `users` (`userid`, `barbershopid`),
  CONSTRAINT `service_ibfk_1` FOREIGN KEY (`barbershopid`) REFERENCES `barbershop` (`barbershopid`),
  CONSTRAINT `service_ibfk_2` FOREIGN KEY (`serviceclientid`) REFERENCES `client` (`clientid`),
  CONSTRAINT `service_ibfk_3` FOREIGN KEY (`servicecategoryid`) REFERENCES `category` (`categoryid`),
  CONSTRAINT `chk_service_duration` CHECK ((`serviceduration` > 0))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `closure` (
  `closureid`              varchar(30) NOT NULL,
  `closuremonthyear`       varchar(7)  NOT NULL,
  `closureclosed_at`       datetime DEFAULT CURRENT_TIMESTAMP,
  `closuretotalcalculated` double NOT NULL,
  `closureuserid`          varchar(30) NOT NULL,
  `barbershopid`           varchar(30) NOT NULL,
  PRIMARY KEY (`closureid`),
  UNIQUE KEY `uk_closure_user_month` (`closureuserid`,`closuremonthyear`),
  KEY `barbershopid` (`barbershopid`),
  KEY `fk_closure_user` (`closureuserid`,`barbershopid`),
  CONSTRAINT `closure_ibfk_1` FOREIGN KEY (`barbershopid`) REFERENCES `barbershop` (`barbershopid`),
  CONSTRAINT `fk_closure_user` FOREIGN KEY (`closureuserid`, `barbershopid`) REFERENCES `users` (`userid`, `barbershopid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `work_schedule` (
  `workscheduleid` int NOT NULL AUTO_INCREMENT,
  `barbershopid`   varchar(30) NOT NULL,
  `userid`         varchar(30) NOT NULL,
  `weekday`        tinyint unsigned NOT NULL,
  `starttime`      time NOT NULL,
  `endtime`        time NOT NULL,
  `active`         tinyint NOT NULL DEFAULT '1',
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`workscheduleid`),
  UNIQUE KEY `uk_ws_user_weekday` (`userid`,`weekday`),
  KEY `barbershopid` (`barbershopid`),
  KEY `fk_ws_user` (`userid`,`barbershopid`),
  CONSTRAINT `fk_ws_user` FOREIGN KEY (`userid`, `barbershopid`) REFERENCES `users` (`userid`, `barbershopid`),
  CONSTRAINT `chk_ws_times` CHECK ((`endtime` > `starttime`)),
  CONSTRAINT `chk_ws_weekday` CHECK ((`weekday` between 0 and 6))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `work_schedule_break` (
  `breakid`        int NOT NULL AUTO_INCREMENT,
  `workscheduleid` int NOT NULL,
  `breakstart`     time NOT NULL,
  `breakend`       time NOT NULL,
  `breaklabel`     varchar(50) NOT NULL DEFAULT 'Almoço',
  PRIMARY KEY (`breakid`),
  KEY `idx_wsb_schedule` (`workscheduleid`),
  CONSTRAINT `fk_wsb_schedule` FOREIGN KEY (`workscheduleid`) REFERENCES `work_schedule` (`workscheduleid`) ON DELETE CASCADE,
  CONSTRAINT `chk_wsb_times` CHECK ((`breakend` > `breakstart`))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `schedule_exception` (
  `exceptionid`   int NOT NULL AUTO_INCREMENT,
  `barbershopid`  varchar(30) NOT NULL,
  `userid`        varchar(30) NOT NULL,
  `exceptiontype` enum('horario_alterado','intervalo_extra','dia_extra','folga','periodo_fechado') NOT NULL,
  `startdate`     date NOT NULL,
  `enddate`       date NOT NULL,
  `starttime`     time DEFAULT NULL,
  `endtime`       time DEFAULT NULL,
  `reason`        varchar(150) DEFAULT NULL,
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`exceptionid`),
  KEY `idx_se_user_dates` (`userid`,`startdate`,`enddate`),
  KEY `barbershopid` (`barbershopid`),
  KEY `fk_se_user` (`userid`,`barbershopid`),
  CONSTRAINT `fk_se_user` FOREIGN KEY (`userid`, `barbershopid`) REFERENCES `users` (`userid`, `barbershopid`),
  CONSTRAINT `chk_se_dates` CHECK ((`enddate` >= `startdate`)),
  CONSTRAINT `chk_se_shape` CHECK ((((`exceptiontype` = _utf8mb4'horario_alterado') and (`startdate` = `enddate`) and ((`starttime` is not null) or (`endtime` is not null))) or ((`exceptiontype` in (_utf8mb4'intervalo_extra',_utf8mb4'dia_extra')) and (`startdate` = `enddate`) and (`starttime` is not null) and (`endtime` is not null)) or ((`exceptiontype` = _utf8mb4'folga') and (`startdate` = `enddate`) and (`starttime` is null) and (`endtime` is null)) or ((`exceptiontype` = _utf8mb4'periodo_fechado') and (`starttime` is null) and (`endtime` is null)))),
  CONSTRAINT `chk_se_times_order` CHECK (((`starttime` is null) or (`endtime` is null) or (`endtime` > `starttime`)))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;