-- 0005_confirmation_claim: the single-use claim of a confirmation run (04 §7.3 rule 6).
--
-- A runner claims an approved confirmation by setting `claimed_at` and `claimed_by` in one
-- version-checked write, runs the action, then either marks it `consumed` or clears the
-- claim after a failed run. Only one runner can win the claim, so one approval never runs
-- twice. The status stays `approved` while a claim is held, so the record's status values
-- (and the UI contract of extension API 1) do not change.
--
-- Forward-only (03 §12 point 5): this file never changes once merged. Add another
-- migration instead. Every table keeps its `version` column for optimistic concurrency,
-- and nested structures stay JSON columns validated by their schema in @cc/schemas.

ALTER TABLE confirmations ADD COLUMN claimed_at TEXT;
ALTER TABLE confirmations ADD COLUMN claimed_by TEXT
  CHECK (claimed_by IS NULL OR json_valid(claimed_by));
