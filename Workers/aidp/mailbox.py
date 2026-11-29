"""The notification outbox, from the sending end.

`queue.py` claims work out of `job`; this claims messages out of
`notification`. Two tables, the same shape, and deliberately not the same
module: a message has no document, no organisation credentials, no model calls
and no next stage, and folding it into the job queue would mean one message
carrying two retry policies in two tables.

## There is nothing here about what a message says

The row arrives with `subject`, `html` and `text` already written — composed by
`enqueue()` in the app when the news happened, not here when it is sent. That
is the whole reason this module can exist in Python at all: the templates, the
HTML escaping and the catalogue of what a "report_ready" is all stay in
TypeScript, and the sender never needs any of it.

## Claiming

`FOR UPDATE SKIP LOCKED` over one row at a time, the way `queue.claim` does.
Two things make it safe to run several mail containers, and to run them beside
the app's own drainer:

  * the lock means two claimants never take the same row, and
  * an expired lease is claimable again, which is what recovers a container
    killed between taking a message and sending it. Without that the row would
    sit `leased` for ever, which is the one state nothing else looks at.

## Retrying

`min(3600, 30 * 2^(attempts-1))` seconds, dead-lettering at `maxAttempts`.

The base is thirty seconds rather than two, and the reason is arithmetic the
old drainer got wrong: at `2^attempts` with five attempts the whole retry
budget was spent in about thirty *seconds*, so a provider that was briefly
unavailable dead-lettered everything owed at that moment. The cap of an hour
was unreachable — it needed twelve attempts. At this base, eight attempts cover
a little over an hour, which is what the cap was always meant to mean.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from . import db

#: The ceiling on one wait. An hour is long enough to ride out an outage and
#: short enough that recovery is not an overnight wait.
BACKOFF_CAP_SECONDS = 3600

#: First wait after a failure. See the note above.
BACKOFF_BASE_SECONDS = 30


@dataclass(frozen=True)
class Message:
    """One message owed to one person, ready to hand to a provider."""

    id: str
    organisation_id: str
    kind: str
    to_email: str | None
    to_name: str
    subject: str
    html: str
    text: str
    attempts: int
    max_attempts: int
    correlation_id: str

    @classmethod
    def from_row(cls, row: dict[str, Any]) -> Message:
        return cls(
            id=row["id"],
            organisation_id=row["organisationId"],
            kind=row["kind"],
            to_email=row["toEmail"],
            to_name=row["toName"] or "",
            subject=row["subject"] or "",
            html=row["html"] or "",
            text=row["text"] or "",
            attempts=row["attempts"],
            max_attempts=row["maxAttempts"],
            correlation_id=row["correlationId"],
        )


def backoff_seconds(attempts: int) -> int:
    """How long to wait before trying this message again."""
    return min(BACKOFF_CAP_SECONDS, BACKOFF_BASE_SECONDS * 2 ** max(0, attempts - 1))


#: Email only. A portal notification is delivered by drawing it on a screen,
#: which is a different drain entirely; claiming one here would mark it sent
#: without anybody having seen it.
_CLAIM = """
UPDATE "notification"
   SET "state"      = 'leased',
       "leaseUntil" = now() + make_interval(secs => %(lease)s),
       "leaseOwner" = %(owner)s,
       "attempts"   = "attempts" + 1,
       "updatedAt"  = now()
 WHERE "id" = (
       SELECT "id"
         FROM "notification"
        WHERE "channel" = 'email'
          AND (
                ("state" = 'queued' AND "runAfter" <= now())
             OR ("state" = 'leased' AND "leaseUntil" < now())
              )
        ORDER BY "runAfter"
          FOR UPDATE SKIP LOCKED
        LIMIT 1
 )
RETURNING *
"""


def claim(owner: str, lease_seconds: int) -> Message | None:
    """Take the oldest message that is due, or return None if the outbox is empty.

    Oldest-due-first so a retry cannot be starved by fresh arrivals.
    """
    with db.connection() as conn:
        row = db.one(conn, _CLAIM, {"owner": owner, "lease": lease_seconds})
    return Message.from_row(row) if row else None


def sent(message_id: str, provider_id: str) -> None:
    """Record that the provider took it, and what it called the message.

    The id is kept because the provider's own logs are measured in days and the
    retention this record answers to is measured in years.
    """
    with db.connection() as conn:
        db.execute(
            conn,
            """
            UPDATE "notification"
               SET "state"      = 'sent',
                   "sentAt"     = now(),
                   "providerId" = %(provider)s,
                   "lastError"  = NULL,
                   "leaseOwner" = NULL,
                   "leaseUntil" = NULL,
                   "updatedAt"  = now()
             WHERE "id" = %(id)s
            """,
            {"id": message_id, "provider": provider_id[:200]},
        )


def skipped(message_id: str, reason: str) -> None:
    """An outcome, not a failure.

    A recipient with no address is a message that was correctly not sent, and
    filing it as an error would bury the real ones.
    """
    with db.connection() as conn:
        db.execute(
            conn,
            """
            UPDATE "notification"
               SET "state"      = 'skipped',
                   "lastError"  = %(reason)s,
                   "leaseOwner" = NULL,
                   "leaseUntil" = NULL,
                   "updatedAt"  = now()
             WHERE "id" = %(id)s
            """,
            {"id": message_id, "reason": reason[:2000]},
        )


def failed(message: Message, reason: str, *, fatal: bool = False) -> str:
    """Put a message back for another try, or dead-letter it.

    `fatal` is for the failures no retry can mend — a message with no words in
    it, an address the provider has rejected as malformed. Spending seven more
    attempts proving the same point only pushes the real reason further down
    the log.

    Returns the state it was left in.
    """
    dead = fatal or message.attempts >= message.max_attempts
    with db.connection() as conn:
        if dead:
            db.execute(
                conn,
                """
                UPDATE "notification"
                   SET "state"      = 'dead',
                       "lastError"  = %(reason)s,
                       "leaseOwner" = NULL,
                       "leaseUntil" = NULL,
                       "updatedAt"  = now()
                 WHERE "id" = %(id)s
                """,
                {"id": message.id, "reason": reason[:2000]},
            )
        else:
            db.execute(
                conn,
                """
                UPDATE "notification"
                   SET "state"      = 'queued',
                       "lastError"  = %(reason)s,
                       "runAfter"   = now() + make_interval(secs => %(wait)s),
                       "leaseOwner" = NULL,
                       "leaseUntil" = NULL,
                       "updatedAt"  = now()
                 WHERE "id" = %(id)s
                """,
                {
                    "id": message.id,
                    "reason": reason[:2000],
                    "wait": backoff_seconds(message.attempts),
                },
            )
    return "dead" if dead else "queued"
