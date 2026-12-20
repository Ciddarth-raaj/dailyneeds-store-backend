-- Shelf Life Capture: net weight (g) or volume (ml) where the pack shows it,
-- typed or read from the photo. kg and L are stored as g and ml.
ALTER TABLE `item_shelf_life`
  ADD COLUMN `net_qty` DECIMAL(10,2) NULL DEFAULT NULL AFTER `expiry_date`,
  ADD COLUMN `net_qty_unit` ENUM('g','ml') NULL DEFAULT NULL AFTER `net_qty`;
