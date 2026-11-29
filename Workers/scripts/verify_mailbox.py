"""The mailbox SQL, against the real schema.

tests/test_mail.py replaces the database; this replaces nothing and makes no
network call. It proves the four statements in aidp/mailbox.py actually run
against the migrated table, which is the half a mocked test cannot reach.

Scoped to a throwaway organisation, deleted at the end — the cascade takes its
notifications with it, so this can never touch a message somebody is owed.

    python scripts/verify_mailbox.py
"""
import os
import pathlib
import sys
import uuid

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

# The app's env, because the outbox is its table. Falls through to whatever is
# already set, so this also runs against Workers/.env.
_app_env = pathlib.Path(__file__).resolve().parents[2] / "AIDP" / ".env.local"
if _app_env.exists() and not os.environ.get("DATABASE_URL"):
    for line in _app_env.read_text().splitlines():
        if line.startswith("DATABASE_URL="):
            os.environ["DATABASE_URL"] = line.partition("=")[2].strip().strip('"').strip("'")

os.environ.setdefault("STAGE", "mail")
# Never read: nothing here sends. Present only because STAGE=mail refuses to
# start without them, which is the behaviour a production container wants.
os.environ.setdefault("RESEND_API_KEY", "unused-here")
os.environ.setdefault("MAIL_FROM", "unused@example.test")

from aidp import db, mailbox  # noqa: E402

passed = failed = 0
def ok(name, cond, extra=""):
    global passed, failed
    if cond: passed += 1; print(f"  PASS {name}")
    else: failed += 1; print(f"  FAIL {name}", extra)

org = "org_" + uuid.uuid4().hex[:12]
nid = "ntf_" + uuid.uuid4().hex[:12]

with db.connection() as conn:
    db.execute(conn, 'INSERT INTO "organisation" ("id","name","slug","updatedAt") VALUES (%s,%s,%s,now())',
               (org, "Throwaway", "throwaway-" + org))
    db.execute(conn, """
        INSERT INTO "notification"
          ("id","organisationId","kind","dedupeKey","channel","toEmail","toName",
           "payload","subject","html","text","correlationId","updatedAt")
        VALUES (%s,%s,'report_ready',%s,'email','x@example.test','X',
                '{}'::jsonb,'A subject','<p>hi</p>','hi',%s,now())
    """, (nid, org, "key-" + nid, "corr-" + nid))

print("\nClaiming")
m = mailbox.claim("worker-a", 120)
ok("a due message is claimed", m is not None and m.id == nid, m)
ok("it arrives with its composed words", m.subject == "A subject" and m.text == "hi", m)
ok("and the attempt is counted", m.attempts == 1, m.attempts)
ok("the new default budget applies", m.max_attempts == 8, m.max_attempts)
ok("a second claimant gets nothing", mailbox.claim("worker-b", 120) is None)

print("\nFailing")
state = mailbox.failed(m, "the provider said no")
ok("it goes back to queued", state == "queued", state)
ok("and is not due yet, so nobody picks it up", mailbox.claim("worker-b", 120) is None)
with db.connection() as conn:
    row = db.one(conn, 'SELECT "runAfter" > now() + interval \'20 seconds\' AS later, "lastError" FROM "notification" WHERE "id"=%s', (nid,))
ok("the backoff is counted in minutes, not seconds", row["later"] is True, row["later"])
ok("it records what went wrong", "provider said no" in (row["lastError"] or ""), row["lastError"])

print("\nExhausting")
state = mailbox.failed(mailbox.Message(**{**m.__dict__, "attempts": 8}), "still no", fatal=False)
ok("the last attempt dead-letters", state == "dead", state)
ok("and a dead row is never claimed again", mailbox.claim("worker-b", 120) is None)

print("\nSending")
with db.connection() as conn:
    db.execute(conn, 'UPDATE "notification" SET "state"=\'queued\', "runAfter"=now() WHERE "id"=%s', (nid,))
m2 = mailbox.claim("worker-a", 120)
ok("it is claimable again once requeued", m2 is not None)
mailbox.sent(m2.id, "prov_xyz")
with db.connection() as conn:
    row = db.one(conn, 'SELECT "state","providerId","sentAt","leaseOwner","lastError" FROM "notification" WHERE "id"=%s', (nid,))
ok("the row is marked sent", row["state"] == "sent", row["state"])
ok("it keeps the provider's id", row["providerId"] == "prov_xyz", row["providerId"])
ok("it records when", row["sentAt"] is not None)
ok("and releases its lease", row["leaseOwner"] is None)
ok("the last error is cleared", row["lastError"] is None, row["lastError"])
ok("a sent message is never claimed again", mailbox.claim("worker-b", 120) is None)

print("\nSkipping")
with db.connection() as conn:
    db.execute(conn, 'UPDATE "notification" SET "state"=\'queued\',"runAfter"=now(),"toEmail"=NULL WHERE "id"=%s', (nid,))
m3 = mailbox.claim("worker-a", 120)
mailbox.skipped(m3.id, "No address for this recipient.")
with db.connection() as conn:
    row = db.one(conn, 'SELECT "state" FROM "notification" WHERE "id"=%s', (nid,))
ok("an unaddressed message is skipped, not failed", row["state"] == "skipped", row["state"])

with db.connection() as conn:
    db.execute(conn, 'DELETE FROM "organisation" WHERE "id"=%s', (org,))
    left = db.one(conn, 'SELECT count(*) AS n FROM "notification" WHERE "id"=%s', (nid,))
ok("removing the customer took their outbox with them", left["n"] == 0, left["n"])

db.close()
print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
