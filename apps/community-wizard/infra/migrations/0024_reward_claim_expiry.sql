PRAGMA foreign_keys = ON;
-- 30-day reward claim expiry anchored to reward_offers.settled_at.
-- Previously settled offers receive a one-time 30-day grace from migration time.
ALTER TABLE reward_offers ADD COLUMN settled_at INTEGER;
UPDATE reward_offers
SET settled_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE state = 'settled' AND settled_at IS NULL;
