-- Purchase return allowed, per item: a daily copy of RetailPilot's
-- purchase_return_allowed article attribute (masterhub
-- derived.article_store_attributes), shown on Expiry Capture and the Expiry
-- Log. Written only by the sync; the item master is not changed.
CREATE TABLE IF NOT EXISTS `item_return_flag` (
  `product_id` INT NOT NULL COMMENT 'product_table.product_id = RetailPilot article slug',
  `return_allowed` TINYINT(1) NOT NULL COMMENT '0 = no purchase return',
  `synced_at` DATETIME NOT NULL,
  PRIMARY KEY (`product_id`),
  KEY `idx_item_return_flag_synced_at` (`synced_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
