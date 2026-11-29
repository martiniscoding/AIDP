-- The message itself, written when the news happened rather than when it is sent.
--
-- Until now a row carried `kind` + `payload` and the words were composed at
-- send time by src/lib/notifications/kinds.ts. That made the sender the only
-- thing that could ever hold the templates, which is why the outbox could not
-- be drained by anything but the app.
--
-- Composing at enqueue puts the finished message in the row. The sender's whole
-- job becomes "three columns to a provider", so the mail worker in
-- Workers/aidp/stages/mail.py needs no template code, no escaping and no
-- knowledge of what a "report_ready" is.
--
-- It is also the better audit record. The brief measures auditability in years
-- while the provider keeps its logs for days, and a row that stores inputs can
-- only tell you what the templates of *today* would make of them. This stores
-- what was actually sent, the same way submission_outcome.snapshot does.
--
-- DEFAULT '' so the existing rows migrate without a backfill. They are drained
-- within minutes of being written, and the drainer falls back to composing
-- from the payload when it finds one of them.
ALTER TABLE "notification" ADD COLUMN "subject" TEXT NOT NULL DEFAULT '';
ALTER TABLE "notification" ADD COLUMN "html"    TEXT NOT NULL DEFAULT '';
ALTER TABLE "notification" ADD COLUMN "text"    TEXT NOT NULL DEFAULT '';

-- Eight attempts, not five.
--
-- The retry budget was `min(3600, 2^attempts)` seconds over five attempts,
-- which is 2 + 4 + 8 + 16 — about thirty *seconds* in total. The hour-long cap
-- beside it was unreachable: it needed twelve attempts. So a provider that was
-- briefly unavailable dead-lettered everything that happened to be owed at
-- that moment, and the comment explaining the cap described behaviour the
-- numbers could not produce.
--
-- The sender now waits `min(3600, 30 * 2^(attempts-1))` — 30s, 1m, 2m, 4m, 8m,
-- 16m, 32m — which over eight attempts covers a little over an hour, which is
-- what the cap was always meant to mean. See Workers/aidp/mailbox.py.
--
-- Existing rows keep the budget they were written with. Only new ones get the
-- longer one, which is the conservative half of the change.
ALTER TABLE "notification" ALTER COLUMN "maxAttempts" SET DEFAULT 8;
