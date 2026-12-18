-- =====================================================================
-- 0003_categoria_compartilhada_dados.sql
-- Passo 2/3: migra os dados existentes.
--
-- Hoje cada barbeiro tem as suas categorias. Aqui, dentro de cada
-- barbearia, categorias com a mesma descricao (sem diferenciar
-- maiusculas/acentos, ignorando espacos nas pontas) viram UMA categoria.
--
-- Categoria "canonica" do grupo: a do owner; senao a ativa; senao a de
-- menor id. O valor dela vira o preco padrao.
--
-- Para nao perder o preco que cada barbeiro praticava:
--   * se o preco dele difere do padrao, vai para categoryuser.customvalue;
--   * a barbearia que tinha precos divergentes recebe
--     barbershopallowpriceoverride = 1 (mantem o comportamento atual).
--     As demais ficam com 0.
--
-- Servicos ja realizados sao reapontados para a categoria canonica. O
-- historico (servicevalue / serviceduration) nao muda.
-- Barbeiros sem linha em categoryuser = nao realizam o servico.
-- =====================================================================

DROP TABLE IF EXISTS `_category_merge_map`;

CREATE TABLE `_category_merge_map` (
  `oldid` int NOT NULL,
  `newid` int NOT NULL,
  PRIMARY KEY (`oldid`)
) ENGINE=InnoDB;

START TRANSACTION;

INSERT INTO `_category_merge_map` (`oldid`, `newid`)
SELECT c.`categoryid`,
       (SELECT c2.`categoryid`
          FROM `category` c2
          JOIN `users` u2 ON u2.`userid` = c2.`categoryuserid`
                         AND u2.`barbershopid` = c2.`barbershopid`
         WHERE c2.`barbershopid` = c.`barbershopid`
           AND TRIM(c2.`categorydescription`) = TRIM(c.`categorydescription`)
         ORDER BY (u2.`role` = 'owner') DESC, c2.`categoryactive` DESC, c2.`categoryid` ASC
         LIMIT 1)
  FROM `category` c;

-- barbearias que tinham precos diferentes para o "mesmo" servico
UPDATE `barbershop` b
   SET b.`barbershopallowpriceoverride` = 1
 WHERE EXISTS (
   SELECT 1
     FROM `category` c
     JOIN `_category_merge_map` m ON m.`oldid` = c.`categoryid`
     JOIN `category` k ON k.`categoryid` = m.`newid`
    WHERE c.`barbershopid` = b.`barbershopid`
      AND c.`categoryvalue` <> k.`categoryvalue`
 );

-- vinculo barbeiro x categoria (uma linha por categoria antiga)
INSERT INTO `categoryuser` (`categoryid`, `userid`, `barbershopid`, `active`, `customvalue`)
SELECT m.`newid`,
       c.`categoryuserid`,
       c.`barbershopid`,
       c.`categoryactive`,
       IF(c.`categoryvalue` <> k.`categoryvalue`, c.`categoryvalue`, NULL)
  FROM `category` c
  JOIN `_category_merge_map` m ON m.`oldid` = c.`categoryid`
  JOIN `category` k ON k.`categoryid` = m.`newid`
ON DUPLICATE KEY UPDATE `categoryuser`.`categoryid` = `categoryuser`.`categoryid`;

-- se a canonica estava inativa mas alguem do grupo a usava, reativa
UPDATE `category` k
  JOIN (
    SELECT DISTINCT m.`newid`
      FROM `_category_merge_map` m
      JOIN `category` c ON c.`categoryid` = m.`oldid`
     WHERE c.`categoryactive` = 1
  ) a ON a.`newid` = k.`categoryid`
   SET k.`categoryactive` = 1;

-- servicos passam a apontar para a categoria canonica
UPDATE `service` s
  JOIN `_category_merge_map` m ON m.`oldid` = s.`servicecategoryid`
   SET s.`servicecategoryid` = m.`newid`
 WHERE m.`oldid` <> m.`newid`;

-- remove as duplicadas
DELETE FROM `category`
 WHERE `categoryid` IN (SELECT `oldid` FROM `_category_merge_map` WHERE `oldid` <> `newid`);

UPDATE `category` SET `categorydescription` = TRIM(`categorydescription`);

COMMIT;

DROP TABLE IF EXISTS `_category_merge_map`;