"""The mail stage: take a message off the outbox and hand it to a provider.

Not a pipeline stage. The other four claim a `job`, do something to a document
and queue the next stage; this claims a `notification` and makes one HTTP call.
It shares the image, the database pool, the logger and the backoff, and nothing
else — which is why it has its own loop here rather than a handler in
`HANDLERS`.

## Why this is a worker at all

Before it, the outbox was emptied inside the Next.js app: a server action or a
page render would send whatever was owed in `after()`. That works while
somebody is using the app and not otherwise, and "your report is ready" is
exactly the message that has to go out when nobody is looking. There was an
endpoint for a timer to call and nothing calling it.

A container that polls has no such gap. It is also where this work belongs —
the app's job is to notice that somebody is owed a message, not to stand around
waiting on a mail provider while a person watches a spinner.

## It holds no templates

The row arrives with its subject, HTML and plaintext already written, composed
by `enqueue()` in the app at the moment the news happened. So nothing here
knows what a "report_ready" is, nothing here escapes HTML, and a change to the
wording of any message is a change in TypeScript that this file never sees.

That split is the point. The alternative — reimplementing six templates and an
HTML escaper in Python — would be the same words in two languages, drifting,
with the escaping (the one security-sensitive part) duplicated.

## A message with no words is dead, not retried

Only two rows can reach here empty: one written before the app composed at
enqueue, and one whose template refused — and the second is already written
`dead` by the app, so it is never claimed. Sending an empty message is worse
than not sending it, because the recipient believes they were told something.
"""

from __future__ import annotations

import threading

import httpx

from .. import db, logs, mailbox
from ..config import Config

log = logs.get(__name__)

RESEND_URL = "https://api.resend.com/emails"

#: Generous next to the five seconds notify.py allows itself, because nothing
#: is waiting on this one: no job is held open, no request is unanswered, and a
#: provider that takes twenty seconds has still done the work.
TIMEOUT = 30.0


class Refused(Exception):
    """The provider took the request and declined to send it."""


class Unsendable(Exception):
    """Nothing a retry can mend. Dead-lettered on the first attempt."""


#: Domains that can never exist, reserved by RFC 2606 and RFC 6761.
#:
#: Handing one of these to a provider buys a guaranteed bounce, and bounces are
#: charged against the sending domain's reputation — so a handful of them from
#: a verification run makes real mail to real customers likelier to land in a
#: spam folder. They are refused here rather than sent and lost.
#:
#: This is not a test affordance. It is the same judgement as refusing to send
#: a message with no body: the address is known in advance not to work, so the
#: send is known in advance to fail, and the only question is whether the
#: failure costs anything on the way.
RESERVED_SUFFIXES = (".test", ".invalid", ".example", ".localhost", "@localhost")

RESERVED_DOMAINS = ("example.com", "example.net", "example.org")


def unroutable(address: str) -> bool:
    """Whether this address is reserved, and so cannot ever receive anything."""
    lowered = address.strip().lower()
    if lowered.endswith(RESERVED_SUFFIXES):
        return True
    _, _, domain = lowered.rpartition("@")
    return domain in RESERVED_DOMAINS


def _send(client: httpx.Client, cfg: Config, message: mailbox.Message) -> str:
    """Hand one message to Resend. Returns the provider's id for it."""
    if not message.subject.strip():
        raise Unsendable(
            "This message has no composed subject or body. It predates the app "
            "composing at enqueue, and there is nothing here to send."
        )

    if cfg.mail_console:
        # Development. The plaintext rather than the HTML, because a link in it
        # is bare and on its own line — copying it out of the terminal is the
        # whole local flow, which is what the app's ConsoleMailer was for.
        print(
            "\n".join(
                [
                    "",
                    "[AIDP] MAIL_CONSOLE is on — printing instead of sending.",
                    f"[AIDP] To:      {message.to_email}",
                    f"[AIDP] Subject: {message.subject}",
                    "",
                    message.text,
                    "",
                ]
            ),
            flush=True,
        )
        return f"console-{message.id}"

    res = client.post(
        RESEND_URL,
        headers={"Authorization": f"Bearer {cfg.resend_api_key}"},
        json={
            "from": cfg.mail_from,
            "to": message.to_email,
            "subject": message.subject,
            "html": message.html,
            "text": message.text,
        },
    )

    if res.status_code >= 400:
        try:
            body = res.json()
            detail = f"{body.get('name', res.status_code)} — {body.get('message', res.text[:200])}"
        except Exception:  # noqa: BLE001 — a provider that answers with HTML
            detail = f"{res.status_code} — {res.text[:200]}"

        # 4xx other than "too many requests" is the provider telling us the
        # message itself is wrong: an unverified sending domain, an address it
        # will not accept. Those do not improve with waiting, and the account
        # ones want an operator rather than seven more attempts.
        if 400 <= res.status_code < 500 and res.status_code != 429:
            raise Unsendable(detail)
        raise Refused(detail)

    provider_id = (res.json() or {}).get("id")
    if not provider_id:
        # Not a thrown error and not a send either. Treated as transient: the
        # alternative is assuming a message went out on the strength of a body
        # that did not say so.
        raise Refused("the provider returned neither an id nor an error")
    return str(provider_id)


class _Backoff:
    """How long to wait when the outbox is empty. Idle costs one indexed
    lookup every few seconds, not one a second."""

    def __init__(self, low: float, high: float) -> None:
        self.low = low
        self.high = high
        self.current = low

    def reset(self) -> None:
        self.current = self.low

    def wait(self, shutdown: threading.Event) -> None:
        shutdown.wait(self.current)
        self.current = min(self.current * 1.6, self.high)


def run(cfg: Config, shutdown: threading.Event) -> None:
    """Drain the outbox until asked to stop.

    Never raises. A message that could not be sent is the outbox's problem and
    is recorded as such; a loop that fell over on one of them would stop the
    mail for everybody.
    """
    backoff = _Backoff(cfg.poll_min_seconds, cfg.poll_max_seconds)

    logs.info(
        log,
        "mail worker started",
        workerId=cfg.worker_id,
        mailFrom=cfg.mail_from,
        provider="console" if cfg.mail_console else "resend",
        leaseSeconds=cfg.lease_seconds,
    )

    with httpx.Client(timeout=TIMEOUT) as client:
        while not shutdown.is_set():
            try:
                message = mailbox.claim(cfg.worker_id, cfg.lease_seconds)
            except Exception as exc:  # noqa: BLE001 — Neon naps; back off and retry
                logs.error(log, "claim failed", error=str(exc)[:300])
                backoff.wait(shutdown)
                continue

            if message is None:
                backoff.wait(shutdown)
                continue

            backoff.reset()
            logs.bind(correlation_id=message.correlation_id)

            try:
                _handle(client, cfg, message)
            except Exception as exc:  # noqa: BLE001 — one bad message must not stop the stage
                # Reaching here means settling the row itself failed, so the
                # row is still `leased`. Its lease expires and another pass
                # picks it up, which is exactly what the lease is for.
                logs.error(
                    log,
                    "could not settle a message",
                    exc=True,
                    notificationId=message.id,
                    error=str(exc)[:300],
                )
            finally:
                logs.bind()

    db.close()
    logs.info(log, "mail worker stopped")


def _handle(client: httpx.Client, cfg: Config, message: mailbox.Message) -> None:
    """Send one claimed message and record what happened to it."""
    if not message.to_email:
        # Defensive: the app writes these straight to `skipped`, so one that
        # reaches here had its address cleared after the fact.
        mailbox.skipped(message.id, "No address for this recipient.")
        logs.info(log, "message skipped, no address", notificationId=message.id)
        return

    if unroutable(message.to_email):
        # `skipped` rather than `dead`, for the reason an unaddressed recipient
        # is: this is a message correctly not sent, not one that failed. Filing
        # it as an error would bury the real ones.
        mailbox.skipped(message.id, "That address is a reserved domain and cannot receive mail.")
        logs.info(
            log,
            "message skipped, reserved address",
            notificationId=message.id,
            kind=message.kind,
        )
        return

    try:
        provider_id = _send(client, cfg, message)
    except Unsendable as exc:
        mailbox.failed(message, str(exc), fatal=True)
        logs.error(
            log,
            "message cannot be sent and will not be retried",
            notificationId=message.id,
            kind=message.kind,
            error=str(exc)[:300],
        )
        return
    except Exception as exc:  # noqa: BLE001 — Refused, a timeout, a dropped connection
        reason = f"{type(exc).__name__}: {exc}"
        state = mailbox.failed(message, reason)
        logs.warn(
            log,
            "message not sent" if state == "queued" else "message dead-lettered",
            notificationId=message.id,
            kind=message.kind,
            attempt=message.attempts,
            maxAttempts=message.max_attempts,
            retryInSeconds=(
                mailbox.backoff_seconds(message.attempts) if state == "queued" else None
            ),
            error=reason[:300],
        )
        return

    mailbox.sent(message.id, provider_id)
    logs.info(
        log,
        "message sent",
        notificationId=message.id,
        kind=message.kind,
        providerId=provider_id,
    )
