-- =====================================================================
-- 0004_categoria_compartilhada_limpeza.sql
-- Passo 3/3: category deixa de pertencer a um barbeiro.
--
-- ATENCAO: remove category.categoryuserid. O codigo antigo que le/grava
-- essa coluna para de funcionar, entao so aplique junto do deploy da
-- versao nova do app.
--
-- Tambem impede duas categorias com o mesmo nome na mesma barbearia.
-- Um DDL por statement de proposito.
-- =====================================================================

ALTER TABLE `category` DROP FOREIGN KEY `fk_category_user`;

ALTER TABLE `category` DROP INDEX `fk_category_user`;

ALTER TABLE `category` DROP INDEX `idx_category_user`;

ALTER TABLE `category` DROP COLUMN `categoryuserid`;

ALTER TABLE `category`
  ADD UNIQUE KEY `uk_category_shop_desc` (`barbershopid`,`categorydescription`);