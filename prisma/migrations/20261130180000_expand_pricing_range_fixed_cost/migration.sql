-- Preserve 20 decimal places while allowing larger fixed costs in pricing ranges.
ALTER TABLE `pricing_range_rules`
  MODIFY `costoC` DECIMAL(38, 20) NOT NULL;
