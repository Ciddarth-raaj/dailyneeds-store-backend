-- Per item, from RetailPilot's article attributes (masterhub
-- derived.article_store_attributes), copied daily for Expiry Capture and
-- the Expiry Log: purchase_return_allowed and total_shelf_life_in_days.
-- Written only by the sync; the item master is not changed.
CREATE TABLE IF NOT EXISTS `item_retailpilot_facts` (
  `product_id` INT NOT NULL COMMENT 'product_table.product_id = RetailPilot article slug',
  `return_allowed` TINYINT(1) NULL COMMENT 'purchase_return_allowed: 0 = no purchase return',
  `shelf_life_days` INT NULL COMMENT 'total_shelf_life_in_days',
  `synced_at` DATETIME NOT NULL,
  PRIMARY KEY (`product_id`),
  KEY `idx_item_retailpilot_facts_synced_at` (`synced_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
