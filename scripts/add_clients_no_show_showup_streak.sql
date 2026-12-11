-- Streak of show-ups used to lift clients.no_show_flag.
-- One studio day counts once. Two in a row clear the flag.

ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS no_show_showup_streak INTEGER NOT NULL DEFAULT 0;

ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS no_show_showup_last_date DATE NULL;

COMMENT ON COLUMN clients.no_show_showup_streak IS
  'Show-ups in a row since the no-show flag was turned on. Cleared at 2, which also clears no_show_flag.';

COMMENT ON COLUMN clients.no_show_showup_last_date IS
  'Denver date of the last show-up counted toward no_show_showup_streak. Same day does not count twice.';
