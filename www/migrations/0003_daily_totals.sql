-- How many usage events and update checks each day (UTC) passed on to PostHog, so a day has a
-- most (worker.js `underTotal`). One number for everyone: nothing about who sent them.
CREATE TABLE daily_totals (
  day TEXT NOT NULL,
  what TEXT NOT NULL,
  total INTEGER NOT NULL,
  PRIMARY KEY (day, what)
) WITHOUT ROWID;
