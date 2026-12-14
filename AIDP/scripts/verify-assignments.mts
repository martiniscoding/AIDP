/**
 * Does assigning a review actually route the work?
 *
 * The feature is one sentence — "name the architect who owns this submission,
 * and it reaches them instead of everybody" — and every part of it is somewhere
 * a mistake is invisible. A register that writes but is never read looks like
 * it works. Mail that still goes to all four architects looks like it works to
 * the one who was named. An assignment that is never closed looks like it works
 * until somebody's home page never empties. And a routing control anybody can
 * press is a way to hand your own submission to a colleague of your choosing,
 * which is FR-12 defeated without ever touching the decision.
 *
 * What is worth proving:
 *
 *   * the picker offers this company's architects and nobody else — not
 *     members, not another customer's people, not whoever raised the request,
 *   * only an architect or an administrator may route work; a member is
 *     refused rather than quietly ignored,
 *   * an id from a form is checked: an outsider, an unknown, an ordinary
 *     member and the requestor are each refused by name,
 *   * a draft cannot be routed and a decided request cannot be re-routed,
 *   * reassignment is a register and not an overwrite: the old row survives,
 *     marked, and exactly one row is ever active,
 *   * assigning the same person twice writes nothing, so a double press leaves
 *     no phantom handover on the record,
 *   * the assigned architect is emailed, alone, once per assignment — and the
 *     next one is emailed when the work moves,
 *   * `review_requested` narrows to the assignee, and still reaches every
 *     decider while nobody is assigned,
 *   * the work appears on that architect's home page and on nobody else's,
 *   * recording the decision closes the assignment and takes it off their page.
 *
 * Creates a throwaway organisation and deletes it at the end. No model is
 * called and nothing is paid for.
 *
 * ## It shares an outbox with a live sender
 *
 * The `notification` table is the real one and the mail worker drains it
 * globally. Nothing here is sent: every address is under a domain RFC 2606
 * reserves so it can never exist, and the sender refuses those outright — see
 * `unroutable` in Workers/aidp/stages/mail.py.
 *
 * Run with:  npx tsx --env-file=.env.local scripts/verify-assignments.mts
 * Requires the 20261023120000_architecture_request migration (npm run db:migrate).
 */
import { prisma } from "../src/lib/prisma";
import type { Access } from "../src/lib/access/gate";
import {
  activeAssignment,
  architectCandidates,
  assign,
  assignmentHistory,
  isAssignable,
  myAssignments,
  unassign,
} from "../src/lib/ingest/assignments";
import { record } from "../src/lib/ingest/outcomes";
import { notifyReportReady } from "../src/lib/notifications/events";

const TAG = `zz-assign-${Date.now()}`;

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

const person = (suffix: string, name: string) =>
  prisma.user.create({
    data: {
      id: `${TAG}-${suffix}`,
      name,
      email: `${TAG}-${suffix}@example.test`,
      company: "ZZ",
      country: "IN",
      phone: "0",
    },
  });

/** The acting `Access` for one of these people, as a page would have built it. */
const acting = (
  user: { id: string; name: string; email: string },
  organisationId: string,
  role: "owner" | "architect" | "member",
): Access => ({
  user: { id: user.id, name: user.name, email: user.email, company: "ZZ", isPlatformAdmin: false },
  organisation: { id: organisationId, name: "ZZ", slug: organisationId, role },
  role,
  isOwner: role === "owner",
});

async function refuses(work: () => Promise<unknown>): Promise<boolean> {
  try {
    await work();
    return false;
  } catch {
    return true;
  }
}

const org = await prisma.organisation.create({ data: { name: "ZZ Assignments", slug: TAG } });
const other = await prisma.organisation.create({
  data: { name: "ZZ Elsewhere", slug: `${TAG}-other` },
});

const owner = await person("owner", "Nitin Owner");
const requestor = await person("req", "Asha Requestor");
const priya = await person("priya", "Priya Architect");
const arun = await person("arun", "Arun Architect");
const teammate = await person("mate", "Bilal Teammate");
const stranger = await person("out", "Someone Else");

await prisma.membership.createMany({
  data: [
    { organisationId: org.id, userId: owner.id, role: "owner" },
    { organisationId: org.id, userId: requestor.id, role: "member" },
    { organisationId: org.id, userId: priya.id, role: "architect" },
    { organisationId: org.id, userId: arun.id, role: "architect" },
    { organisationId: org.id, userId: teammate.id, role: "member" },
    { organisationId: other.id, userId: stranger.id, role: "owner" },
  ],
});

const asOwner = acting(owner, org.id, "owner");
const asPriya = acting(priya, org.id, "architect");
const asMember = acting(teammate, org.id, "member");

const rowsHere = () =>
  prisma.notification.findMany({ where: { organisationId: org.id }, orderBy: { createdAt: "asc" } });

try {
  const project = await prisma.project.create({
    data: {
      organisationId: org.id,
      name: `${TAG} project`,
      createdById: requestor.id,
      createdByName: requestor.name,
    },
  });

  const newRequest = (reference: string, state: string, raisedBy = requestor) =>
    prisma.architectureRequest.create({
      data: {
        organisationId: org.id,
        projectId: project.id,
        reference,
        title: `Payments Rewrite ${reference}`,
        state,
        requestedById: raisedBy.id,
        requestedByName: raisedBy.name,
      },
    });

  const main = await newRequest("AR-0001", "reported");

  // ---------------------------------------------------------------------------
  console.log("\nThe picker offers this company's architects, and only theirs");

  const candidates = await architectCandidates(org.id);
  ok(
    "everybody who could decide is offered",
    candidates.length === 3,
    candidates.map((c) => c.name).join(","),
  );
  ok(
    "the administrator among them, because they may decide too",
    candidates.some((c) => c.userId === owner.id),
  );
  ok(
    "an ordinary member is not offered work they would be refused",
    !candidates.some((c) => c.userId === teammate.id),
  );
  ok(
    "another customer's administrator is not offered at all",
    !candidates.some((c) => c.userId === stranger.id),
  );
  ok(
    "each one carries their standing, so the list reads as people",
    candidates.find((c) => c.userId === priya.id)?.roleLabel === "Architect",
  );
  ok(
    "sorted by name, because somebody reads this list",
    candidates.map((c) => c.name).join("|") ===
      [...candidates].map((c) => c.name).sort((a, b) => a.localeCompare(b)).join("|"),
    candidates.map((c) => c.name).join("|"),
  );
  ok(
    "whoever raised it is left out rather than shown and refused",
    !(await architectCandidates(org.id, priya.id)).some((c) => c.userId === priya.id),
  );

  // ---------------------------------------------------------------------------
  console.log("\nWho may route work");

  ok(
    "an ordinary member may not",
    await refuses(() => assign(asMember, main.id, priya.id)),
  );
  ok(
    "and nothing was written",
    (await activeAssignment(org.id, main.id)) === null,
  );
  ok(
    "a request in another customer is indistinguishable from one that is gone",
    await refuses(() => assign(acting(stranger, other.id, "owner"), main.id, priya.id)),
  );

  // ---------------------------------------------------------------------------
  console.log("\nWho may be routed to");

  ok(
    "not an ordinary member, who could never record the decision",
    await refuses(() => assign(asOwner, main.id, teammate.id)),
  );
  ok(
    "not somebody from another company",
    await refuses(() => assign(asOwner, main.id, stranger.id)),
  );
  ok("not an id that is nobody", await refuses(() => assign(asOwner, main.id, "no-such-user")));
  ok("not nobody at all", await refuses(() => assign(asOwner, main.id, "   ")));

  const ownRequest = await newRequest("AR-0002", "reported", priya);
  ok(
    "and never whoever raised it — nobody rules on their own submission",
    await refuses(() => assign(asOwner, ownRequest.id, priya.id)),
  );
  ok(
    "though a colleague may still take it",
    (await assign(asOwner, ownRequest.id, arun.id)).unchanged === false,
  );

  // ---------------------------------------------------------------------------
  console.log("\nWhich states can be routed at all");

  const draft = await newRequest("AR-0003", "draft");
  ok("a draft is nobody's work yet", await refuses(() => assign(asOwner, draft.id, priya.id)));
  ok("and the screen is told not to offer it", !isAssignable("draft"));

  const done = await newRequest("AR-0004", "decided");
  ok("a decided request has nothing left to take", await refuses(() => assign(asOwner, done.id, priya.id)));
  ok("and the screen is told not to offer that either", !isAssignable("decided"));
  ok("a reported one is the case this exists for", isAssignable("reported"));
  ok("so is one that stopped, because it comes back round", isAssignable("failed"));

  // ---------------------------------------------------------------------------
  console.log("\nThe register, which is not a column");

  const first = await assign(asOwner, main.id, priya.id, "She wrote the data standard.");
  ok("the first assignment is not a reassignment", first.reassigned === false);
  ok("and names the person", first.assignedToName === priya.name, first.assignedToName);

  const held = await activeAssignment(org.id, main.id);
  ok("somebody has it now", held?.assignedToId === priya.id);
  ok("recorded against the person who routed it", held?.assignedByName === owner.name, held?.assignedByName ?? "");
  ok("with the reason they gave", held?.note === "She wrote the data standard.", held?.note ?? "");
  ok("and their standing beside the name", held?.roleLabel === "Architect", held?.roleLabel ?? "");

  const again = await assign(asOwner, main.id, priya.id);
  ok("assigning the same person again writes nothing", again.unchanged === true);
  ok(
    "so a double press leaves no phantom handover",
    (await assignmentHistory(org.id, main.id)).length === 1,
  );

  const moved = await assign(asPriya, main.id, arun.id, "Handing over before leave.");
  ok("an architect may route to another architect", moved.unchanged === false);
  ok("and is told it was a reassignment", moved.reassigned === true);

  const history = await assignmentHistory(org.id, main.id);
  ok("the old row survives rather than being overwritten", history.length === 2, `got ${history.length}`);
  ok("newest first", history[0]?.assignedToId === arun.id);
  ok("the one before it is marked, not deleted", history[1]?.state === "reassigned", history[1]?.state ?? "");
  ok("and still says who asked her and why", history[1]?.note === "She wrote the data standard.");
  ok(
    "exactly one row is active",
    (await prisma.reviewAssignment.count({ where: { requestId: main.id, state: "active" } })) === 1,
  );

  // ---------------------------------------------------------------------------
  console.log("\nThe architect who was named is the one who is told");

  const assignedMail = (await rowsHere()).filter((row) => row.kind === "review_assigned");
  ok("one message per assignment, no more", assignedMail.length === 3, `got ${assignedMail.length}`);
  ok(
    "the first went to Priya alone",
    assignedMail.filter((row) => row.toEmail === priya.email.toLowerCase()).length === 1,
  );
  ok(
    "the handover went to Arun, who had no reason to be looking",
    assignedMail.filter((row) => row.toEmail === arun.email.toLowerCase()).length === 2,
  );
  ok(
    "the administrator is not copied on somebody else's assignment",
    !assignedMail.some((row) => row.toEmail === owner.email.toLowerCase()),
  );
  ok(
    "nor is the requestor, whose business it is not",
    !assignedMail.some((row) => row.toEmail === requestor.email.toLowerCase()),
  );
  const handover = assignedMail.find(
    (row) => row.toEmail === arun.email.toLowerCase() && row.requestId === main.id,
  );
  ok("it is addressed to him by name", handover?.text.includes("Hello Arun Architect") ?? false);
  ok("it says who routed it", handover?.text.includes("Priya Architect has asked you") ?? false);
  ok("and why", handover?.text.includes("Handing over before leave.") ?? false);
  ok("it says what the request is waiting on", handover?.text.includes("Reported") ?? false);
  ok(
    "and links to the request itself, because no report exists yet",
    (handover?.text.includes(`/dashboard/requests/${main.id}`) ?? false) &&
      !(handover?.text.includes("/report") ?? false),
  );
  ok("every one of them is queued to send", assignedMail.every((row) => row.state === "queued"));

  // ---------------------------------------------------------------------------
  console.log("\nA report asks the assignee, or everybody while there is none");

  const framework = await prisma.framework.create({
    data: { organisationId: org.id, name: `${TAG} framework` },
  });
  const runFor = (requestId: string) =>
    prisma.assessmentRun
      .create({
        data: {
          organisationId: org.id,
          projectId: project.id,
          frameworkId: framework.id,
          state: "complete",
        },
      })
      .then(async (run) => {
        await prisma.architectureRequest.update({ where: { id: requestId }, data: { runId: run.id } });
        return run;
      });

  const unrouted = await newRequest("AR-0005", "reported");
  await runFor(unrouted.id);
  await notifyReportReady(unrouted.id);
  const askedAll = (await rowsHere()).filter(
    (row) => row.kind === "review_requested" && row.requestId === unrouted.id,
  );
  ok(
    "with nobody assigned, every decider is asked, as before",
    askedAll.length === 3,
    askedAll.map((row) => row.toEmail).join(","),
  );

  const mainRun = await runFor(main.id);
  await notifyReportReady(main.id);
  const askedOne = (await rowsHere()).filter(
    (row) => row.kind === "review_requested" && row.requestId === main.id,
  );
  ok("with somebody assigned, one person is asked", askedOne.length === 1, `got ${askedOne.length}`);
  ok("and it is the architect who has it", askedOne[0]?.toEmail === arun.email.toLowerCase());
  ok(
    "the other architect is not asked for a decision that is not hers",
    !askedOne.some((row) => row.toEmail === priya.email.toLowerCase()),
  );
  ok(
    "the requestor still gets their report",
    (await rowsHere()).some(
      (row) => row.kind === "report_ready" && row.toEmail === requestor.email.toLowerCase(),
    ),
  );

  // ---------------------------------------------------------------------------
  console.log("\nIt turns up on one person's home page");

  const his = await myAssignments(arun.id, org.id);
  ok("the architect who has it sees it", his.some((work) => work.requestId === main.id));
  ok("and it carries the report, now that there is one", his.find((w) => w.requestId === main.id)?.runId === mainRun.id);
  ok("and who routed it", his.find((w) => w.requestId === main.id)?.assignedByName === priya.name);
  ok(
    "the architect it moved away from does not",
    !(await myAssignments(priya.id, org.id)).some((work) => work.requestId === main.id),
  );
  ok(
    "nor does the administrator, who assigned it to somebody else",
    (await myAssignments(owner.id, org.id)).length === 0,
  );
  ok(
    "and it does not leak into another organisation's home page",
    (await myAssignments(arun.id, other.id)).length === 0,
  );

  // ---------------------------------------------------------------------------
  console.log("\nRecording the decision closes it");

  await record(arun.id, mainRun.id, "approved", "", arun.name);
  const closed = await prisma.reviewAssignment.findFirst({
    where: { requestId: main.id, assignedToId: arun.id, state: "completed" },
  });
  ok("the assignment is marked completed, not deleted", closed !== null);
  ok(
    "nothing is left active on it",
    (await activeAssignment(org.id, main.id)) === null,
  );
  ok(
    "and it comes off his home page",
    !(await myAssignments(arun.id, org.id)).some((work) => work.requestId === main.id),
  );
  ok(
    "while the register still says he decided it",
    (await assignmentHistory(org.id, main.id)).some(
      (row) => row.assignedToId === arun.id && row.state === "completed",
    ),
  );
  // The panel derives "this review is finished" from exactly this: nothing
  // active, and the newest row in the register completed. Asserted here rather
  // than only on the screen, because the screen is reading a shape this file
  // owns — if closing an assignment ever stopped leaving `completed` at the
  // top, the panel would quietly go back to saying nobody was ever named.
  const afterDecision = await assignmentHistory(org.id, main.id);
  ok(
    "and the newest row is the completed one, which is what the panel reads",
    afterDecision[0]?.state === "completed",
    afterDecision[0]?.state,
  );

  // ---------------------------------------------------------------------------
  console.log("\nIt can be taken off somebody without naming anybody else");

  const spare = await newRequest("AR-0006", "reported");
  await assign(asOwner, spare.id, priya.id);
  const dropped = await unassign(asOwner, spare.id);
  ok("it says who had it", dropped.wasAssignedToName === priya.name, dropped.wasAssignedToName);
  // AR-0006 is `reported`, so `review_requested` has already been and gone.
  // The screen must not promise that every architect will be asked when the
  // report lands; it already landed, and it reached one person who no longer
  // has the work.
  ok("and that the report has already gone out", dropped.reportLanded === true);
  ok("nobody has it now", (await activeAssignment(org.id, spare.id)) === null);
  ok(
    "but the record of who did survives",
    (await assignmentHistory(org.id, spare.id)).length === 1,
  );
  ok(
    "a member cannot take work off an architect",
    await refuses(() => unassign(asMember, spare.id)),
  );
  ok(
    "and unassigning what nobody has is refused rather than silently fine",
    await refuses(() => unassign(asOwner, spare.id)),
  );

  // The other side of the same answer: unassigning before the report lands
  // really does hand the request back to every architect, because
  // notifyReportReady has not run yet and will fall through to `deciders`.
  const early = await newRequest("AR-0007", "submitted");
  await assign(asOwner, early.id, priya.id);
  const droppedEarly = await unassign(asOwner, early.id);
  ok(
    "while unassigning before the report says the opposite",
    droppedEarly.reportLanded === false,
  );

  // ---------------------------------------------------------------------------
  console.log("\nIt is routing, not an audit record of the person");

  await assign(asOwner, spare.id, arun.id);
  await prisma.user.delete({ where: { id: arun.id } });
  const orphan = await activeAssignment(org.id, spare.id);
  ok("deleting the account leaves the row standing", orphan !== null);
  ok("with the name it was written with", orphan?.assignedToName === "Arun Architect", orphan?.assignedToName ?? "");
  ok("and nobody attached to it", orphan?.assignedToId === null);

  await prisma.architectureRequest.delete({ where: { id: spare.id } });
  ok(
    "and deleting the request takes its register with it",
    (await prisma.reviewAssignment.count({ where: { requestId: spare.id } })) === 0,
  );
} finally {
  // The organisation cascade takes its projects, requests and notifications
  // with it; the accounts are outside that cascade and go separately.
  await prisma.organisation.deleteMany({ where: { slug: { startsWith: TAG } } });
  await prisma.user.deleteMany({ where: { id: { startsWith: TAG } } });
}

console.log(`\n${pass} passed, ${fail} failed`);
await prisma.$disconnect();
process.exit(fail === 0 ? 0 : 1);
