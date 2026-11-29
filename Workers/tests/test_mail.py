"""The mail worker takes a written message and hands it to a provider.

The whole point of this stage is that it holds no templates. A row arrives with
its subject, HTML and plaintext already composed by the app at enqueue, and
this process decides one thing only: what happened to it. So that is what these
check — not what any message says, which is TypeScript's problem and is tested
in AIDP/scripts/verify-notifications.mts.

What this proves:

  · a message goes to the provider in the shape Resend accepts, with the key in
    the header and the stored words in the body — not rendered here;
  · the provider's id is kept, because its own logs last days and the record
    this answers to lasts years;
  · the three endings are told apart. A provider having a bad minute is retried
    with a backoff counted in minutes; a message the provider will never accept
    is dead-lettered on the first attempt rather than spending seven more
    proving it; a recipient with no address is `skipped`, which is an outcome
    and not a failure;
  · a message with no composed words is never sent. An empty mail is worse than
    no mail, because the reader believes they were told something;
  · the retry budget actually covers an outage. The drainer this replaced spent
    all five of its attempts in about thirty seconds while its own comment
    claimed an hour.

No database and no network: the client and the outbox writes are replaced.

    python tests/test_mail.py
"""

from __future__ import annotations

import pathlib
import sys
from dataclasses import replace

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

import httpx  # noqa: E402

from aidp import mailbox  # noqa: E402
from aidp.config import Config  # noqa: E402
from aidp.stages import mail  # noqa: E402

passed = 0
failed = 0


def ok(name: str, condition: bool, extra: object = "") -> None:
    global passed, failed
    if condition:
        passed += 1
        print(f"  PASS {name}")
    else:
        failed += 1
        print(f"  FAIL {name}", extra)


def config(**overrides) -> Config:
    """A config carrying only the two fields this stage reads.

    `replace` rather than poking the dataclass, so a field named here that the
    real Config does not have fails loudly instead of being ignored.
    """
    base = dict(resend_api_key="re_test", mail_from="AIDP <aidp@example.test>")
    base.update(overrides)
    return replace(Config(stage="mail", database_url="postgresql://unused"), **base)


def message(**overrides) -> mailbox.Message:
    base = dict(
        id="n1",
        organisation_id="org1",
        kind="report_ready",
        to_email="nitin@acme.co",
        to_name="Nitin Sharma",
        subject="AR-0012 — your review report is ready",
        html="<p>Namaste Nitin</p>",
        text="Namaste Nitin",
        attempts=1,
        max_attempts=8,
        correlation_id="corr-1",
    )
    base.update(overrides)
    return mailbox.Message(**base)


class _Client:
    """Stands in for httpx.Client. Records the call, or raises instead."""

    sent: dict = {}

    def __init__(self, response=None, raises=None):
        self._response = response
        self._raises = raises

    def post(self, url, headers, json):
        _Client.sent = {"url": url, "headers": headers, "json": json}
        if self._raises is not None:
            raise self._raises
        return self._response


# What the outbox was told, instead of a database.
recorded: list[tuple] = []

mail.mailbox.sent = lambda mid, pid: recorded.append(("sent", mid, pid))  # type: ignore[assignment]
mail.mailbox.skipped = lambda mid, reason: recorded.append(("skipped", mid, reason))  # type: ignore[assignment]


def _failed(msg, reason, *, fatal=False):
    state = "dead" if (fatal or msg.attempts >= msg.max_attempts) else "queued"
    recorded.append(("dead" if state == "dead" else "retry", msg.id, reason))
    return state


mail.mailbox.failed = _failed  # type: ignore[assignment]


def handle(client, msg, cfg=None):
    recorded.clear()
    _Client.sent = {}
    mail._handle(client, cfg or config(), msg)
    return recorded[0] if recorded else ("nothing", "", "")


print("\nA message the provider accepts")

accepted = _Client(response=httpx.Response(200, json={"id": "prov_abc"}))
outcome = handle(accepted, message())

ok("it is recorded as sent", outcome[0] == "sent", outcome)
ok("with the provider's own id", outcome[2] == "prov_abc", outcome)
ok("posted to Resend", _Client.sent["url"] == mail.RESEND_URL, _Client.sent.get("url"))
ok(
    "with the key as a bearer token",
    _Client.sent["headers"]["Authorization"] == "Bearer re_test",
    _Client.sent["headers"],
)
ok(
    "from the configured sender",
    _Client.sent["json"]["from"] == "AIDP <aidp@example.test>",
    _Client.sent["json"]["from"],
)
ok(
    "to the stored address",
    _Client.sent["json"]["to"] == "nitin@acme.co",
    _Client.sent["json"]["to"],
)
ok(
    "carrying the words the app composed, not words made here",
    _Client.sent["json"]["subject"] == "AR-0012 — your review report is ready"
    and _Client.sent["json"]["html"] == "<p>Namaste Nitin</p>"
    and _Client.sent["json"]["text"] == "Namaste Nitin",
    _Client.sent["json"],
)
ok(
    "and both bodies, because a gateway may strip either",
    {"html", "text"} <= set(_Client.sent["json"]),
    sorted(_Client.sent["json"]),
)


print("\nA provider having a bad minute is tried again")

for name, client in [
    ("a 500", _Client(response=httpx.Response(500, json={"name": "internal", "message": "x"}))),
    ("a rate limit", _Client(response=httpx.Response(429, json={"name": "rate", "message": "x"}))),
    ("a timeout", _Client(raises=httpx.ReadTimeout("slow"))),
    ("a dropped connection", _Client(raises=httpx.ConnectError("refused"))),
]:
    outcome = handle(client, message())
    ok(name, outcome[0] == "retry", outcome)

sent_nothing = _Client(response=httpx.Response(200, json={}))
outcome = handle(sent_nothing, message())
ok(
    "an answer with no id is not taken as a send",
    outcome[0] == "retry",
    outcome,
)

outcome = handle(_Client(raises=httpx.ReadTimeout("slow")), message(attempts=8, max_attempts=8))
ok("the last attempt dead-letters", outcome[0] == "dead", outcome)


print("\nA message the provider will never accept is not retried")

for name, status in [
    ("an unverified sending domain", 403),
    ("a malformed address", 422),
    ("a bad key", 401),
]:
    client = _Client(response=httpx.Response(status, json={"name": "x", "message": "no"}))
    outcome = handle(client, message())
    ok(name, outcome[0] == "dead", outcome)

ok(
    "and 429 is not treated as one of them",
    handle(_Client(response=httpx.Response(429, json={})), message())[0] == "retry",
)


print("\nWhat is never sent")

outcome = handle(accepted, message(to_email=None))
ok("a recipient with no address is skipped, not failed", outcome[0] == "skipped", outcome)
ok("and nothing reached the provider", _Client.sent == {}, _Client.sent)

outcome = handle(accepted, message(subject="", html="", text=""))
ok("a message with no composed words is dead", outcome[0] == "dead", outcome)
ok("and nothing reached the provider", _Client.sent == {}, _Client.sent)
ok("it says why", "nothing here to send" in outcome[2], outcome[2])


print("\nAn address that cannot exist is never handed to the provider")

# RFC 2606 reserves these so that nothing anybody writes down can collide with
# a real address. Sending to one buys a bounce, and bounces are charged against
# the sending domain's reputation — so a verification run would make real mail
# to real customers likelier to be filtered.
for name, address in [
    ("a reserved TLD", "nobody@example.test"),
    (".invalid", "nobody@thing.invalid"),
    ("an example domain", "nobody@example.com"),
    ("localhost", "root@localhost"),
]:
    outcome = handle(accepted, message(to_email=address))
    ok(f"{name} is skipped, not failed", outcome[0] == "skipped", outcome)
    ok(f"{name}: nothing reached the provider", _Client.sent == {}, _Client.sent)

outcome = handle(accepted, message(to_email="someone@example.co"))
ok("a real address that merely looks similar still sends", outcome[0] == "sent", outcome)


print("\nThe retry budget covers an outage, which is what it is for")

waits = [mailbox.backoff_seconds(n) for n in range(1, 8)]
ok("the first wait is half a minute", waits[0] == 30, waits)
ok("each one doubles", waits[:4] == [30, 60, 120, 240], waits)
ok("capped at an hour", mailbox.backoff_seconds(40) == 3600, mailbox.backoff_seconds(40))
ok(
    "eight attempts span more than an hour, not thirty seconds",
    sum(waits) > 3600,
    f"{sum(waits)}s",
)

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
