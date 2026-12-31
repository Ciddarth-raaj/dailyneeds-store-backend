-- Item master: two RetailPilot article attributes (masterhub
-- derived.article_store_attributes), filled by the RetailPilot product sync
-- and shown on Expiry Capture and the Expiry Log.
ALTER TABLE `product_table`
  ADD COLUMN `purchase_return_allowed` TINYINT(1) NULL DEFAULT NULL COMMENT 'RetailPilot purchase_return_allowed: 0 = no purchase return',
  ADD COLUMN `shelf_life_days` INT NULL DEFAULT NULL COMMENT 'RetailPilot total_shelf_life_in_days';
