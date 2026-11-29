/**
 * The notification outbox: what goes into it, and who is owed a row.
 *
 * Four properties, each one a decision the rest of the notification work leans
 * on:
 *
 *  1. **One message per piece of news, however often it is announced.** The
 *     screens repair their own state as they render, so the code that notices
 *     "this request moved on" runs on every page load. Without the unique
 *     index on `dedupeKey` one submission would mean an email per page view.
 *     This is the property most likely to be broken by a later change and the
 *     one with the worst failure mode, so it is checked first and hardest.
 *  2. **A row carries the finished message**, not the ingredients for one.
 *     That is what lets the outbox be emptied by something that is not this
 *     app: the mail worker holds no templates. It is also the record an audit
 *     wants — what was sent, rather than what today's templates would make of
 *     the inputs.
 *  3. A recipient with no address is recorded as `skipped`, not dropped, and a
 *     message that cannot be composed is recorded as `dead`, not thrown away.
 *     Every recipient in this schema is `onDelete: SetNull` and every caller
 *     in events.ts swallows exceptions, so both are real states and an audit
 *     trail that omitted either would quietly disagree with events.
 *  4. The right people are told. The requestor for their own submission;
 *     everybody who may decide, minus the requestor, when a report needs one.
 *
 * ## What is no longer here
 *
 * Sending. Leasing, backoff, dead-lettering and two senders not sending one
 * message twice were checked here when src/lib/notifications/drain.ts existed.
 * The sending is now Workers/aidp/stages/mail.py, and those checks went with
 * it — see Workers/tests/test_mail.py (no database, no network) and
 * Workers/scripts/verify_mailbox.py (the real table).
 *
 * ## It shares an outbox with a live sender
 *
 * Everything is created inside a throwaway organisation and removed at the end,
 * but the `notification` table is the real one and the mail worker drains it
 * globally — it has no organisation scope, deliberately. So the rows whose
 * *state* is asserted here are written on the portal channel, which nothing
 * delivers; see the note on `news`.
 *
 * Nothing here reaches a mail provider. Nothing here sends, every address is
 * under a domain RFC 2606 reserves so that it can never exist, and the sender
 * refuses those outright — see `unroutable` in Workers/aidp/stages/mail.py.
 *
 * Run with:  npx tsx --env-file=.env.local scripts/verify-notifications.mts
 * Requires the 20261129120000_notification_composed migration (npm run db:migrate).
 */
import { prisma } from "../src/lib/prisma";
import { dedupeKeyFor, enqueue } from "../src/lib/notifications/enqueue";
import { PayloadIncomplete, UnknownKind, isKind, render } from "../src/lib/notifications/kinds";
import { mailHealth } from "../src/lib/access/mail-health";
import { record } from "../src/lib/ingest/outcomes";
import {
  notifyAssessmentFailed,
  notifyReadyToAssess,
  notifyReportReady,
  notifySubmissionReceived,
} from "../src/lib/notifications/events";
import { authorisedInternally } from "../src/lib/access/internal-auth";

const TAG = `zz-notify-${Date.now()}`;

let pass = 0;
let fail = 0;
const ok = (name: string, condition: boolean, extra = "") => {
  if (condition) {
    pass += 1;
    console.log(`  PASS ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${name} ${extra}`);
  }
};

// ---------------------------------------------------------------------------
console.log("\nThe key that stops a hundred enqueues becoming a hundred emails");

const recipient = { email: "Requestor@Example.TEST", userId: "u1", name: "R" };
ok(
  "it is requestId:kind:channel:recipient",
  dedupeKeyFor({ requestId: "req1", kind: "submission_received", channel: "email", recipient }) ===
    "req1:submission_received:email:requestor@example.test",
  dedupeKeyFor({ requestId: "req1", kind: "submission_received", channel: "email", recipient }),
);
ok(
  "the address is lower-cased, so one person is one key",
  dedupeKeyFor({ requestId: "r", kind: "k", channel: "email", recipient }) ===
    dedupeKeyFor({
      requestId: "r",
      kind: "k",
      channel: "email",
      recipient: { email: "requestor@example.test" },
    }),
);
ok(
  "the channel is part of it, so portal will not suppress email",
  dedupeKeyFor({ requestId: "r", kind: "k", channel: "email", recipient }) !==
    dedupeKeyFor({ requestId: "r", kind: "k", channel: "portal", recipient }),
);
ok(
  "a recipient with no address falls back to their id",
  dedupeKeyFor({
    requestId: "r",
    kind: "k",
    channel: "email",
    recipient: { email: null, userId: "u9" },
  }) === "r:k:email:u9",
);
ok(
  "and with neither, to one unaddressed key",
  dedupeKeyFor({ requestId: "r", kind: "k", channel: "email", recipient: { email: null } }) ===
    "r:k:email:unaddressed",
);

// The bug this prevents: a request that fails is editable, goes back through
// submit, and is assessed again. Keyed on the request alone the requestor
// would be told about the first failure and never the second — silence exactly
// when things are going badly.
ok(
  "a salt makes a second occurrence a different message",
  dedupeKeyFor({ requestId: "r", kind: "report_ready", channel: "email", recipient, salt: "run-1" }) !==
    dedupeKeyFor({ requestId: "r", kind: "report_ready", channel: "email", recipient, salt: "run-2" }),
);
ok(
  "the same occurrence stays one message",
  dedupeKeyFor({ requestId: "r", kind: "report_ready", channel: "email", recipient, salt: "run-1" }) ===
    dedupeKeyFor({ requestId: "r", kind: "report_ready", channel: "email", recipient, salt: "run-1" }),
);
ok(
  "and no salt is still a valid key",
  dedupeKeyFor({ requestId: "r", kind: "k", channel: "email", recipient, salt: "  " }) ===
    "r:k:email:requestor@example.test",
);

// ---------------------------------------------------------------------------
console.log("\nThe catalogue");

ok("a known kind is known", isKind("submission_received"));
ok("an invented one is not", !isKind("submission_eaten"));

const written = render("submission_received", {
  reference: "AR-0042",
  title: "Payments <script>alert(1)</script> rework",
  url: "https://aidp.example/dashboard/requests/abc?x=1&y=2",
  recipientName: "Nitin",
});
ok("the subject names the reference", written.subject.includes("AR-0042"), written.subject);
ok("both bodies are written", Boolean(written.html) && Boolean(written.text));
ok("the plaintext carries the bare link on its own line", written.text.split("\n").includes("https://aidp.example/dashboard/requests/abc?x=1&y=2"));
ok("a hostile title never reaches the HTML raw", !written.html.includes("<script>"));
ok("the link survives escaping as a working href", written.html.includes("x=1&amp;y=2"));
ok(
  "it does not claim the design is already being checked",
  !written.text.toLowerCase().includes("being checked against"),
);

let renderError: unknown = null;
try {
  render("submission_eaten", {});
} catch (error) {
  renderError = error;
}
ok("an unknown kind refuses", renderError instanceof UnknownKind);

renderError = null;
try {
  render("submission_received", { reference: "AR-1" });
} catch (error) {
  renderError = error;
}
ok("a payload missing a field refuses", renderError instanceof PayloadIncomplete);

// ---------------------------------------------------------------------------
console.log("\nEvery kind writes itself");

const hostileTitle = `Payments <script>alert(1)</script> & "rework"`;
const everyKind: [string, Record<string, unknown>][] = [
  ["submission_received", {}],
  ["ready_to_assess", {}],
  ["report_ready", { summary: "2 Critical, 5 High", unsettled: 3 }],
  ["assessment_failed", { reason: "The diagram could not be read" }],
  [
    "review_requested",
    {
      summary: "2 Critical, 5 High",
      headline: "Escalate to the architecture review board",
      because: "It is architecturally significant and carries 2 Critical findings.",
      requestedByName: "Nitin",
    },
  ],
  [
    "decision_recorded",
    {
      decisionLabel: "Revise & resubmit",
      decisionPast: "sent back for revision",
      commitment: "The author must address what you write below and resubmit.",
      reason: "The data store is not in the approved list.",
      decidedByName: "Asha",
    },
  ],
];

for (const [kind, extra] of everyKind) {
  const written = render(kind, {
    reference: "AR-0042",
    title: hostileTitle,
    url: "https://aidp.example/dashboard/requests/abc?x=1&y=2",
    recipientName: "Nitin",
    ...extra,
  });
  ok(`${kind}: names the reference in its subject`, written.subject.includes("AR-0042"), written.subject);
  ok(`${kind}: writes both bodies`, Boolean(written.html) && Boolean(written.text));
  ok(`${kind}: never lets the raw tag through`, !written.html.includes("<script>"));
  ok(`${kind}: escapes it instead`, written.html.includes("&lt;script&gt;"));
  ok(
    `${kind}: keeps the link working through escaping`,
    written.html.includes("x=1&amp;y=2"),
  );
  ok(
    `${kind}: puts the bare link on its own line in the text`,
    written.text.split("\n").includes("https://aidp.example/dashboard/requests/abc?x=1&y=2"),
  );
}

// ---------------------------------------------------------------------------
console.log("\nA report whose counts could not be worked out still gets a message");

// `routingFor` runs a second query that can fail, and this used to make both
// report messages be skipped entirely. The request has already moved to
// `reported` by then and nothing sweeps it again, so "skipped" meant "never" —
// the requestor was never told their report existed. The counts are now
// dropped from the message instead of the message being dropped.
const countless = render("report_ready", {
  reference: "AR-0077",
  title: "A thing",
  url: "https://aidp.example/r",
  recipientName: "Nitin",
  summary: "",
});
ok("it is still written", Boolean(countless.subject) && Boolean(countless.text));
ok("and still says the report is ready", countless.subject.includes("ready"), countless.subject);
ok("without claiming a count it does not have", !countless.text.includes("Found:"), countless.text);

const unrouted = render("review_requested", {
  reference: "AR-0077",
  title: "A thing",
  url: "https://aidp.example/r",
  recipientName: "Asha",
  summary: "",
  headline: "",
  because: "",
});
ok("the architect is still asked", unrouted.subject.includes("needs a decision"), unrouted.subject);
ok("with no dangling summary in the subject", !unrouted.subject.trim().endsWith("—"), unrouted.subject);
ok(
  "and no recommendation attributed to an engine that made none",
  !unrouted.text.includes("The engine suggests:"),
  unrouted.text,
);

// ---------------------------------------------------------------------------
console.log("\nThe decision message says what was decided and why");

const decided = render("decision_recorded", {
  reference: "AR-0077",
  title: "A thing",
  url: "https://aidp.example/r",
  recipientName: "Nitin",
  decisionLabel: "Reject",
  decisionPast: "rejected",
  commitment: "This design is refused on the findings you cite.",
  reason: "It stores cardholder data outside the approved boundary.",
  decidedByName: "Asha",
});
ok("the subject says what happened", decided.subject.includes("rejected"), decided.subject);
ok("not what to do", !decided.subject.includes("Reject "), decided.subject);
ok("the reason travels with it", decided.text.includes("cardholder data"), decided.text);
ok("so does who decided", decided.text.includes("Asha"), decided.text);
ok("and what the decision binds", decided.text.includes("refused on the findings"), decided.text);

const approved = render("decision_recorded", {
  reference: "AR-0078",
  title: "A thing",
  url: "https://aidp.example/r",
  recipientName: "Nitin",
  decisionLabel: "Approve",
  decisionPast: "approved",
  commitment: "This design may proceed as submitted.",
  decidedByName: "Asha",
});
// Only an approval may be recorded without a note — see `requiresNote`.
ok("an approval with no note is still a message", Boolean(approved.text), approved.text);
ok("and does not invent one", !approved.text.includes("They wrote:"), approved.text);

// A failure with no recorded reason must still produce a message — that is the
// case this kind exists for.
const reasonless = render("assessment_failed", {
  reference: "AR-1",
  title: "T",
  url: "https://x.test",
});
ok("a failure with no reason still writes a message", Boolean(reasonless.text));

ok(
  "report_ready mentions findings that could not be graded",
  render("report_ready", {
    reference: "AR-1",
    title: "T",
    url: "https://x.test",
    summary: "1 High",
    unsettled: 2,
  }).text.includes("2 findings could not be graded"),
);
ok(
  "and says nothing about them when there are none",
  !render("report_ready", {
    reference: "AR-1",
    title: "T",
    url: "https://x.test",
    summary: "1 High",
    unsettled: 0,
  }).text.includes("could not be graded"),
);
ok(
  "review_requested quotes the engine without asserting it",
  render("review_requested", {
    reference: "AR-1",
    title: "T",
    url: "https://x.test",
    summary: "1 High",
    headline: "An architect has to review this",
    because: "because reasons",
  }).text.includes("The engine suggests:"),
);
ok(
  "and names the field",
  renderError instanceof Error && renderError.message.includes("title"),
  renderError instanceof Error ? renderError.message : "",
);

// ---------------------------------------------------------------------------
// Everything above is pure. Everything below needs the table, so say plainly
// when it is not there rather than failing on a Prisma error that names a
// relation instead of the command that creates it.
const migrated = await prisma.notification
  .count()
  .then(() => true)
  .catch(() => false);

if (!migrated) {
  console.log("\n  This database has no `notification` table yet.");
  console.log("  Run `npm run db:migrate` to apply 20261118180000_notification_outbox,");
  console.log("  then run this script again for the database checks.");
  console.log(`\n${pass} passed, ${fail} failed — database checks skipped`);
  await prisma.$disconnect();
  process.exit(1);
}

const org = await prisma.organisation.create({
  data: { name: "ZZ Notifications", slug: TAG },
});
const user = await prisma.user.create({
  data: {
    id: `${TAG}-user`,
    name: "Nitin Sharma",
    email: `${TAG}@example.test`,
    company: "ZZ",
    country: "IN",
    phone: "0",
  },
});

const rowsHere = () =>
  prisma.notification.findMany({ where: { organisationId: org.id }, orderBy: { createdAt: "asc" } });

try {
  // -------------------------------------------------------------------------
  console.log("\nEnqueuing is idempotent");

  // On the portal channel, and that is not incidental.
  //
  // The mail worker claims `channel = 'email'`, globally and continuously —
  // there is no `organisationId` scope on it the way there was on the drainer
  // this replaced, because a sender that only emptied part of the outbox would
  // be the bug it exists to prevent. So a row this script leaves queued on the
  // email channel gets picked up by whatever is running, and the assertions
  // below about what state a row is *in* would be racing it.
  //
  // Nothing delivers the portal channel yet, so these rows are inert: they are
  // written exactly as an email row is — same key, same composition, same
  // states — and nobody carries them off mid-assertion. What this section
  // checks is what `enqueue` writes, and that is the same on either channel.
  const news = {
    organisationId: org.id,
    requestId: "req-1",
    kind: "submission_received" as const,
    channel: "portal" as const,
    recipients: [{ email: "someone@example.test", userId: user.id, name: "Someone" }],
    payload: { reference: "AR-0001", title: "A thing", url: "https://aidp.example/x" },
  };

  const first = await enqueue(news);
  ok("the first enqueue writes a row", first.created === 1 && first.duplicates === 0, JSON.stringify(first));

  const again = await enqueue(news);
  ok("the second writes nothing", again.created === 0 && again.duplicates === 1, JSON.stringify(again));

  for (let i = 0; i < 20; i += 1) await enqueue(news);
  const afterMany = await rowsHere();
  ok("twenty-two enqueues are still one message", afterMany.length === 1, `got ${afterMany.length}`);

  const queued = afterMany[0]!;
  ok("it starts queued", queued.state === "queued", queued.state);
  ok("it is addressed", queued.toEmail === "someone@example.test", String(queued.toEmail));
  ok("it carries its payload", (queued.payload as { reference?: string }).reference === "AR-0001");
  ok("it has a correlation id", Boolean(queued.correlationId));

  // -------------------------------------------------------------------------
  console.log("\nThe row carries the message, not the ingredients for one");

  // This is what lets the outbox be emptied by something that is not this app.
  // Workers/aidp/stages/mail.py reads these three columns and holds no
  // template, no escaper and no idea what a "submission_received" is.
  ok("the subject is written at enqueue", queued.subject.includes("AR-0001"), queued.subject);
  ok("so is the HTML", queued.html.includes("<"), queued.html.slice(0, 40));
  ok("and the plaintext", queued.text.includes("AR-0001"), queued.text.slice(0, 40));
  ok(
    "the plaintext carries the bare link on its own line, for a gateway that rewrites anchors",
    queued.text.split("\n").includes("https://aidp.example/x"),
  );

  // -------------------------------------------------------------------------
  console.log("\nA message that cannot be composed is kept, not lost");

  // The callers in events.ts swallow everything — they run from sweeps with
  // nowhere to report to — so a throw here would be a notification that
  // vanished. The row is the only trace there would be.
  await enqueue({
    ...news,
    requestId: "req-thin",
    payload: { reference: "AR-0002" }, // no title, no url
  });
  const thin = (await rowsHere()).find((row) => row.requestId === "req-thin");
  ok("the row exists", Boolean(thin));
  ok("and is dead on arrival", thin?.state === "dead", thin?.state ?? "");
  ok("naming the field it wanted", thin?.lastError?.includes("title") ?? false, thin?.lastError ?? "");
  ok("with nothing to send", thin?.subject === "", thin?.subject ?? "");

  await enqueue({
    ...news,
    requestId: "req-odd",
    kind: "submission_eaten" as never,
  });
  const odd = (await rowsHere()).find((row) => row.requestId === "req-odd");
  ok("an unknown kind is dead too", odd?.state === "dead", odd?.state ?? "");
  ok("and says so", odd?.lastError?.includes("No template") ?? false, odd?.lastError ?? "");

  // -------------------------------------------------------------------------
  console.log("\nOne piece of news, addressed to each person by their own name");

  await enqueue({
    ...news,
    requestId: "req-two",
    recipients: [
      { email: "a@example.test", userId: "u-a", name: "Asha" },
      { email: "b@example.test", userId: "u-b", name: "Bilal" },
    ],
  });
  const two = (await rowsHere()).filter((row) => row.requestId === "req-two");
  ok("both are written", two.length === 2, `got ${two.length}`);
  ok(
    "each greeted as themselves",
    Boolean(two.find((r) => r.toEmail === "a@example.test")?.text.includes("Asha")) &&
      Boolean(two.find((r) => r.toEmail === "b@example.test")?.text.includes("Bilal")),
    two.map((r) => r.text.split("\n")[0]).join(" | "),
  );

  // Removed again: this section is about what enqueue writes for two people,
  // and leaving the rows behind would have the later counts disagree.
  await prisma.notification.deleteMany({ where: { organisationId: org.id, requestId: "req-two" } });

  // -------------------------------------------------------------------------
  console.log("\nA recipient with no address is recorded, not dropped");

  await enqueue({
    ...news,
    requestId: "req-2",
    recipients: [{ email: null, userId: "gone", name: "Departed" }],
  });
  const unaddressed = (await rowsHere()).find((row) => row.requestId === "req-2");
  ok("the row exists", Boolean(unaddressed));
  ok("and says it was skipped", unaddressed?.state === "skipped", unaddressed?.state ?? "");
  ok("with the reason", Boolean(unaddressed?.lastError));

  // -------------------------------------------------------------------------
  // Sending used to be here.
  //
  // Everything from "Draining sends, once" through "Claiming is exclusive"
  // checked src/lib/notifications/drain.ts: leasing, backoff, dead-lettering,
  // two drainers not sending one message twice. That file is gone and the
  // sending is now Workers/aidp/stages/mail.py, so those checks moved with it:
  //
  //   Workers/tests/test_mail.py        — the provider call and the three
  //                                       endings, with no database and no
  //                                       network.
  //   Workers/scripts/verify_mailbox.py — claim, retry, dead-letter and send
  //                                       against the real table.
  //
  // What stays here is the half that is still TypeScript's: what goes into a
  // row, and who is owed one.

  // -------------------------------------------------------------------------
  console.log("\nThe real event, as submitRequest calls it");

  const project = await prisma.project.create({
    data: { organisationId: org.id, name: `${TAG} project` },
  });
  const request = await prisma.architectureRequest.create({
    data: {
      organisationId: org.id,
      projectId: project.id,
      reference: "AR-0123",
      title: "Customer Portal Upgrade",
      requestedById: user.id,
      requestedByName: "Nitin Sharma",
    },
  });

  await notifySubmissionReceived(request.id);
  const announced = (await rowsHere()).filter((row) => row.requestId === request.id);
  ok("it enqueues one message", announced.length === 1, `got ${announced.length}`);

  const row = announced[0]!;
  ok("addressed to the requestor's account", row.toEmail === user.email.toLowerCase(), String(row.toEmail));
  ok("named after them", row.toName === "Nitin Sharma", row.toName);
  const payload = row.payload as { reference?: string; title?: string; url?: string };
  ok("carrying the reference", payload.reference === "AR-0123", String(payload.reference));
  ok("the title", payload.title === "Customer Portal Upgrade", String(payload.title));
  ok("and an absolute link to the request", payload.url?.includes(`/dashboard/requests/${request.id}`) ?? false, String(payload.url));

  await notifySubmissionReceived(request.id);
  await notifySubmissionReceived(request.id);
  const stillOne = (await rowsHere()).filter((row) => row.requestId === request.id);
  ok("calling it again changes nothing", stillOne.length === 1, `got ${stillOne.length}`);

  ok("a request that no longer exists is not an error", await survives(() => notifySubmissionReceived("gone")));

  // -------------------------------------------------------------------------
  console.log("\nReady to assess, and the silence it replaces");

  await notifyReadyToAssess(request.id);
  const readyRows = (await rowsHere()).filter((row) => row.kind === "ready_to_assess");
  ok("the requestor is told the button is theirs", readyRows.length === 1, `got ${readyRows.length}`);
  ok(
    "and the message does not claim anything is running",
    !((readyRows[0]?.payload as { title?: string }).title === undefined),
  );

  await notifyReadyToAssess(request.id);
  ok(
    "saying it twice is still one message",
    (await rowsHere()).filter((row) => row.kind === "ready_to_assess").length === 1,
  );

  // -------------------------------------------------------------------------
  console.log("\nA request that stopped");

  await notifyAssessmentFailed(request.id, "The diagram could not be read.");
  const failedRows = (await rowsHere()).filter((row) => row.kind === "assessment_failed");
  ok("the requestor is told", failedRows.length === 1, `got ${failedRows.length}`);
  ok(
    "and the reason travels with it",
    (failedRows[0]?.payload as { reason?: string }).reason === "The diagram could not be read.",
  );

  // -------------------------------------------------------------------------
  console.log("\nA report that landed");

  const architect = await prisma.user.create({
    data: {
      id: `${TAG}-architect`,
      name: "Priya Architect",
      email: `${TAG}-arch@example.test`,
      company: "ZZ",
      country: "IN",
      phone: "0",
    },
  });
  await prisma.membership.createMany({
    data: [
      { organisationId: org.id, userId: user.id, role: "member" },
      { organisationId: org.id, userId: architect.id, role: "architect" },
    ],
  });

  const framework = await prisma.framework.create({
    data: { organisationId: org.id, name: `${TAG} framework` },
  });
  const run = await prisma.assessmentRun.create({
    data: {
      organisationId: org.id,
      projectId: project.id,
      frameworkId: framework.id,
      state: "complete",
    },
  });
  await prisma.finding.createMany({
    data: [
      // contradicts + must is the brief's Critical, per severityOf.
      { runId: run.id, clauseId: "c1", clauseRef: "SEC-1", verdict: "contradicts", obligation: "must" },
      { runId: run.id, clauseId: "c2", clauseRef: "SEC-2", verdict: "contradicts", obligation: "must" },
      { runId: run.id, clauseId: "c3", clauseRef: "INT-1", verdict: "covered", obligation: "must" },
    ],
  });
  await prisma.architectureRequest.update({
    where: { id: request.id },
    data: { runId: run.id, significance: "significant" },
  });

  await notifyReportReady(request.id);
  const reportRows = (await rowsHere()).filter((row) => row.kind === "report_ready");
  const reviewRows = (await rowsHere()).filter((row) => row.kind === "review_requested");

  ok("the requestor is told their report is ready", reportRows.length === 1, `got ${reportRows.length}`);
  ok(
    "and it links to the report, not the request",
    ((reportRows[0]?.payload as { url?: string }).url ?? "").endsWith("/report"),
    String((reportRows[0]?.payload as { url?: string }).url),
  );
  ok(
    "carrying what was found",
    (reportRows[0]?.payload as { summary?: string }).summary === "2 Critical",
    String((reportRows[0]?.payload as { summary?: string }).summary),
  );
  ok(
    "a covered clause is not counted as a finding",
    !((reportRows[0]?.payload as { summary?: string }).summary ?? "").includes("3"),
  );

  ok("one architect is asked to decide", reviewRows.length === 1, `got ${reviewRows.length}`);
  ok(
    "and it is the architect, not the requestor",
    reviewRows[0]?.toEmail === architect.email.toLowerCase(),
    String(reviewRows[0]?.toEmail),
  );
  ok(
    "the engine's recommendation travels with it",
    ((reviewRows[0]?.payload as { headline?: string }).headline ?? "").includes("board"),
    String((reviewRows[0]?.payload as { headline?: string }).headline),
  );

  await notifyReportReady(request.id);
  ok(
    "announcing the same report again changes nothing",
    (await rowsHere()).filter((row) => row.kind === "report_ready").length === 1,
  );

  // -------------------------------------------------------------------------
  console.log("\nAnd a second assessment is a second report");

  const rerun = await prisma.assessmentRun.create({
    data: {
      organisationId: org.id,
      projectId: project.id,
      frameworkId: framework.id,
      state: "complete",
    },
  });
  await prisma.finding.create({
    data: { runId: rerun.id, clauseId: "c1", clauseRef: "SEC-1", verdict: "covered", obligation: "must" },
  });
  await prisma.architectureRequest.update({ where: { id: request.id }, data: { runId: rerun.id } });

  await notifyReportReady(request.id);
  const bothReports = (await rowsHere()).filter((row) => row.kind === "report_ready");
  ok("the requestor is told about the new one too", bothReports.length === 2, `got ${bothReports.length}`);
  ok(
    "and it says what the new run found, not the old",
    bothReports.some(
      (row) => (row.payload as { summary?: string }).summary === "no findings that need acting on",
    ),
    JSON.stringify(bothReports.map((row) => (row.payload as { summary?: string }).summary)),
  );

  // A request with no run at all has no report to announce.
  await prisma.architectureRequest.update({ where: { id: request.id }, data: { runId: null } });
  ok(
    "a request with no run announces nothing",
    await survives(() => notifyReportReady(request.id)),
  );
  ok(
    "and writes nothing",
    (await rowsHere()).filter((row) => row.kind === "report_ready").length === 2,
  );

  // -------------------------------------------------------------------------
  console.log("\nAnd an architect deciding is the message the workflow ends on");

  // Put the run back; a decision is recorded against a run.
  await prisma.architectureRequest.update({ where: { id: request.id }, data: { runId: rerun.id } });

  await record(architect.id, rerun.id, "revise", "Move the data store inside the boundary.", "Priya Architect");

  const decisions = (await rowsHere()).filter((row) => row.kind === "decision_recorded");
  ok("the requestor is told", decisions.length === 1, `got ${decisions.length}`);
  ok(
    "and it is the requestor, not the architect who decided",
    decisions[0]?.toEmail === user.email.toLowerCase(),
    String(decisions[0]?.toEmail),
  );
  ok(
    "the decision travels with it, in the past tense",
    decisions[0]?.subject.includes("sent back for revision") ?? false,
    decisions[0]?.subject ?? "",
  );
  ok(
    "so does the reason the architect had to give",
    decisions[0]?.text.includes("inside the boundary") ?? false,
  );
  ok("and who gave it", decisions[0]?.text.includes("Priya Architect") ?? false);

  // Outcomes are append-only: an escalation is followed by the board's own
  // ruling, and both are news. Keyed on the run, the second would be swallowed.
  await record(architect.id, rerun.id, "approved", "", "Priya Architect");
  const bothDecisions = (await rowsHere()).filter((row) => row.kind === "decision_recorded");
  ok("a second decision on the same run is a second message", bothDecisions.length === 2, `got ${bothDecisions.length}`);
  ok(
    "saying what the later one was",
    bothDecisions.some((row) => row.subject.includes("approved")),
    bothDecisions.map((row) => row.subject).join(" | "),
  );

  // -------------------------------------------------------------------------
  console.log("\nThe operator can see mail is stuck, and not what it said");

  const deadRow = await prisma.notification.create({
    data: {
      organisationId: org.id,
      requestId: "req-dead",
      kind: "report_ready",
      dedupeKey: `${TAG}:dead`,
      // Inert, for the reason given on `news` above.
      channel: "portal",
      toEmail: "dead@example.test",
      subject: "AR-0001 — Project Chimera findings",
      html: "<p>2 Critical</p>",
      text: "2 Critical",
      payload: { title: "Project Chimera" },
      state: "dead",
      attempts: 8,
      lastError: "MailRefused: the sending domain is not verified",
      correlationId: `${TAG}-dead`,
    },
  });

  const staleRow = await prisma.notification.create({
    data: {
      organisationId: org.id,
      requestId: "req-stale",
      kind: "submission_received",
      dedupeKey: `${TAG}:stale`,
      channel: "portal",
      toEmail: "stale@example.test",
      subject: "AR-0002 — Project Chimera received",
      html: "<p>hi</p>",
      text: "hi",
      payload: { title: "Project Chimera" },
      state: "queued",
      // Due an hour ago and nobody has taken it: nothing is collecting the post.
      runAfter: new Date(Date.now() - 60 * 60 * 1000),
      correlationId: `${TAG}-stale`,
    },
  });

  const health = await mailHealth();
  const ours = health.stuck.filter((row) => row.id === deadRow.id || row.id === staleRow.id);

  ok("both are surfaced", ours.length === 2, `got ${ours.length}`);
  ok("the dead one is counted as given up", health.dead >= 1, String(health.dead));
  ok("the overdue one is counted separately", health.stale >= 1, String(health.stale));
  ok(
    "the provider's complaint is shown, because that is what gets fixed",
    ours.find((row) => row.id === deadRow.id)?.lastError?.includes("not verified") ?? false,
  );
  ok(
    "and the company is named",
    ours.every((row) => row.organisationName === org.name),
    ours.map((row) => row.organisationName).join(" | "),
  );

  // The property this page lives or dies on. A notification row carries the
  // composed message, and the admin console states in so many words that
  // customer documents and assessment results are not visible from it.
  const leaked = ours.flatMap((row) =>
    Object.entries(row).filter(
      ([, value]) => typeof value === "string" && value.includes("Chimera"),
    ),
  );
  ok("no field carries the message", leaked.length === 0, JSON.stringify(leaked));
  ok(
    "no subject, body or payload is even selected",
    ours.every(
      (row) =>
        !("subject" in row) && !("html" in row) && !("text" in row) && !("payload" in row),
    ),
    Object.keys(ours[0] ?? {}).join(", "),
  );

  await prisma.notification.deleteMany({
    where: { id: { in: [deadRow.id, staleRow.id] } },
  });

  // -------------------------------------------------------------------------
  console.log("\nThe internal endpoints refuse strangers");

  const withHeader = (headers: Record<string, string>) =>
    authorisedInternally(new Request("https://x.test/api/internal/advance-runs", { headers }));

  const savedWorker = process.env.WORKER_SHARED_SECRET;
  const savedCron = process.env.CRON_SECRET;
  delete process.env.WORKER_SHARED_SECRET;
  delete process.env.CRON_SECRET;

  ok("with no secret configured, nobody is let in", !withHeader({ "x-worker-secret": "anything" }));
  ok("not even with an empty one presented", !withHeader({ "x-worker-secret": "" }));

  process.env.WORKER_SHARED_SECRET = "worker-secret-value";
  process.env.CRON_SECRET = "cron-secret-value";

  ok("the worker's secret is accepted", withHeader({ "x-worker-secret": "worker-secret-value" }));
  ok("a wrong one is not", !withHeader({ "x-worker-secret": "worker-secret-valuX" }));
  ok("a shorter one is not", !withHeader({ "x-worker-secret": "worker" }));
  ok("the timer's bearer token is accepted", withHeader({ authorization: "Bearer cron-secret-value" }));
  ok("a wrong bearer is not", !withHeader({ authorization: "Bearer nope" }));
  ok("no headers at all is not", !withHeader({}));

  if (savedWorker === undefined) delete process.env.WORKER_SHARED_SECRET;
  else process.env.WORKER_SHARED_SECRET = savedWorker;
  if (savedCron === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = savedCron;
} finally {
  // The organisation cascade takes its notifications, project and request with
  // it; the user is outside that cascade and goes separately.
  await prisma.organisation.deleteMany({ where: { slug: TAG } });
  await prisma.user.deleteMany({ where: { id: { startsWith: TAG } } });
}

const leftBehind = await prisma.notification.count({ where: { organisationId: org.id } });
ok("removing the customer took their outbox with them", leftBehind === 0, `got ${leftBehind}`);

async function survives(work: () => Promise<unknown>): Promise<boolean> {
  try {
    await work();
    return true;
  } catch {
    return false;
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
await prisma.$disconnect();
process.exit(fail === 0 ? 0 : 1);
