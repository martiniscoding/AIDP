/**
 * Does adding a colleague to a project actually get them the mail?
 *
 * The feature is one sentence — "pick the people on this piece of work and the
 * mail about it reaches them too" — and it is worth proving end to end because
 * every part of it is somewhere a mistake is invisible. A list that saves but
 * is never read looks like it works. A list read into the wrong kind sends a
 * member a mail asking them to approve something they may not. And a list that
 * can be written by anybody is a way to redirect another employee's mail.
 *
 * What is worth proving:
 *
 *   * the dropdown offers this company's people and nobody else's,
 *   * the administrator and whoever opened the project may set the list; an
 *     ordinary member may not, and is refused rather than quietly ignored,
 *   * an id from outside the organisation is dropped, because the ids arrive
 *     from a form and a Server Action takes direct POSTs,
 *   * the list is a *set*: saving it twice adds nobody twice, and saving a
 *     shorter one removes people,
 *   * every piece of news about a request in that project reaches everybody on
 *     the list — received, ready, reported, failed, decided,
 *   * `review_requested` does *not*, because it asks for an act only an
 *     architect may perform,
 *   * the requestor who is also on the list gets one message, not two,
 *   * each recipient is greeted by their own name and not the requestor's,
 *   * somebody added after the news happened is not owed it,
 *   * removing the project takes its list with it, and so does removing the
 *     account — this is a mailing list, not an audit record.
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
 * Run with:  npx tsx --env-file=.env.local scripts/verify-collaborators.mts
 * Requires the 20261207120000_project_collaborators migration (npm run db:migrate).
 */
import { prisma } from "../src/lib/prisma";
import type { Access } from "../src/lib/access/gate";
import {
  collaboratorCandidates,
  listCollaborators,
  setCollaborators,
} from "../src/lib/ingest/collaborators";
import {
  notifyAssessmentFailed,
  notifyDecisionRecorded,
  notifyReadyToAssess,
  notifyReportReady,
  notifySubmissionReceived,
} from "../src/lib/notifications/events";

const TAG = `zz-collab-${Date.now()}`;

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

/**
 * The acting `Access` for one of these people, as a page would have built it.
 *
 * The role goes on `organisation`, which is where `canEditProject` reads it
 * from — `Access.role` beside it is the same answer and not the one consulted.
 */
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

const org = await prisma.organisation.create({
  data: { name: "ZZ Collaborators", slug: TAG },
});
// A second customer, to prove the dropdown and the filter are scoped.
const other = await prisma.organisation.create({
  data: { name: "ZZ Elsewhere", slug: `${TAG}-other` },
});

const owner = await person("owner", "Nitin Owner");
const requestor = await person("req", "Asha Requestor");
const architect = await person("arch", "Priya Architect");
const teammate = await person("mate", "Bilal Teammate");
const nameless = await person("anon", "");
const stranger = await person("out", "Someone Else");

await prisma.membership.createMany({
  data: [
    { organisationId: org.id, userId: owner.id, role: "owner" },
    { organisationId: org.id, userId: requestor.id, role: "member" },
    { organisationId: org.id, userId: architect.id, role: "architect" },
    { organisationId: org.id, userId: teammate.id, role: "member" },
    { organisationId: org.id, userId: nameless.id, role: "member" },
    { organisationId: other.id, userId: stranger.id, role: "owner" },
  ],
});

const rowsHere = () =>
  prisma.notification.findMany({
    where: { organisationId: org.id },
    orderBy: { createdAt: "asc" },
  });

try {
  const project = await prisma.project.create({
    data: {
      organisationId: org.id,
      name: `${TAG} project`,
      createdById: requestor.id,
      createdByName: requestor.name,
    },
  });

  // -------------------------------------------------------------------------
  console.log("\nThe dropdown offers this company's people, and only theirs");

  const candidates = await collaboratorCandidates(org.id);
  ok(
    "everybody with an account here is offered",
    candidates.length === 5,
    `got ${candidates.length}`,
  );
  ok(
    "another customer's employee is not",
    !candidates.some((candidate) => candidate.userId === stranger.id),
  );
  ok(
    "the acting person is offered too, so they can take themselves off",
    candidates.some((candidate) => candidate.userId === requestor.id),
  );
  ok(
    "each one carries their standing, so the list reads as people",
    candidates.find((candidate) => candidate.userId === architect.id)?.roleLabel === "Architect",
    candidates.find((candidate) => candidate.userId === architect.id)?.roleLabel ?? "",
  );
  ok(
    "sorted by name, because somebody reads this list",
    candidates.map((candidate) => candidate.name || candidate.email).join("|") ===
      [...candidates].map((c) => c.name || c.email).sort((a, b) => a.localeCompare(b)).join("|"),
    candidates.map((candidate) => candidate.name).join("|"),
  );

  // -------------------------------------------------------------------------
  console.log("\nWho may set the list");

  const asMember = acting(teammate, org.id, "member");
  ok(
    "an ordinary member may not, and is told why",
    await refuses(() => setCollaborators(asMember, project.id, [teammate.id])),
  );
  ok(
    "and nothing was written",
    (await listCollaborators(org.id, project.id)).length === 0,
  );

  const asCreator = acting(requestor, org.id, "member");
  await setCollaborators(asCreator, project.id, [teammate.id]);
  ok(
    "whoever opened it may, even as a member",
    (await listCollaborators(org.id, project.id)).length === 1,
  );

  const asOwner = acting(owner, org.id, "owner");
  await setCollaborators(asOwner, project.id, [teammate.id, architect.id]);
  ok(
    "so may the administrator",
    (await listCollaborators(org.id, project.id)).length === 2,
  );
  ok(
    "a project in another organisation is indistinguishable from one that is gone",
    await refuses(() =>
      setCollaborators(acting(stranger, other.id, "owner"), project.id, [stranger.id]),
    ),
  );

  // -------------------------------------------------------------------------
  console.log("\nThe list is a set, and only of this company's people");

  await setCollaborators(asOwner, project.id, [teammate.id, architect.id]);
  ok(
    "saving the same list again adds nobody twice",
    (await listCollaborators(org.id, project.id)).length === 2,
  );

  await setCollaborators(asOwner, project.id, [teammate.id, teammate.id, teammate.id]);
  const trimmed = await listCollaborators(org.id, project.id);
  ok("a shorter list removes people", trimmed.length === 1, `got ${trimmed.length}`);
  ok("and keeps the right one", trimmed[0]?.userId === teammate.id);
  ok("recording who put them there", trimmed[0]?.addedByName === requestor.name, trimmed[0]?.addedByName ?? "");

  const smuggled = await setCollaborators(asOwner, project.id, [
    teammate.id,
    stranger.id,
    "no-such-user",
  ]);
  ok("an outsider's id is dropped, not obeyed", smuggled.total === 1, `got ${smuggled.total}`);
  ok(
    "so the outsider is not on the list",
    !(await listCollaborators(org.id, project.id)).some((row) => row.userId === stranger.id),
  );

  await setCollaborators(asOwner, project.id, []);
  ok("and the list can be emptied", (await listCollaborators(org.id, project.id)).length === 0);

  // -------------------------------------------------------------------------
  console.log("\nEvery piece of news reaches the project's people");

  // The requestor is on the list as well, which is the duplicate case: one
  // person, one message.
  await setCollaborators(asOwner, project.id, [teammate.id, nameless.id, requestor.id]);

  const request = await prisma.architectureRequest.create({
    data: {
      organisationId: org.id,
      projectId: project.id,
      reference: "AR-0001",
      title: "Payments Rewrite",
      requestedById: requestor.id,
      requestedByName: requestor.name,
    },
  });

  await notifySubmissionReceived(request.id);
  const received = (await rowsHere()).filter((row) => row.kind === "submission_received");
  ok("three people are told, not one", received.length === 3, `got ${received.length}`);
  ok(
    "the requestor among them",
    received.some((row) => row.toEmail === requestor.email.toLowerCase()),
  );
  ok(
    "the colleague on the list",
    received.some((row) => row.toEmail === teammate.email.toLowerCase()),
  );
  ok(
    "the requestor is on the list too and still gets one message",
    received.filter((row) => row.toEmail === requestor.email.toLowerCase()).length === 1,
  );
  ok(
    "each is greeted by their own name",
    received.find((row) => row.toEmail === teammate.email.toLowerCase())?.text.includes("Hello Bilal Teammate") ?? false,
  );
  ok(
    "and an account with no name gets the plain opening, not the requestor's",
    (() => {
      const row = received.find((r) => r.toEmail === nameless.email.toLowerCase());
      return Boolean(row?.text.includes("Hello,")) && !Boolean(row?.text.includes("Asha"));
    })(),
  );
  ok(
    "every one of them is queued to send",
    received.every((row) => row.state === "queued"),
    received.map((row) => row.state).join(","),
  );

  await notifySubmissionReceived(request.id);
  ok(
    "announcing it again sends nobody a second copy",
    (await rowsHere()).filter((row) => row.kind === "submission_received").length === 3,
  );

  await notifyReadyToAssess(request.id);
  ok(
    "ready-to-assess reaches all three",
    (await rowsHere()).filter((row) => row.kind === "ready_to_assess").length === 3,
  );

  await notifyAssessmentFailed(request.id, "The design could not be read.");
  ok(
    "so does a failure, which is the news people most want",
    (await rowsHere()).filter((row) => row.kind === "assessment_failed").length === 3,
  );

  // -------------------------------------------------------------------------
  console.log("\nBut a request to decide goes to the people who may decide");

  const framework = await prisma.framework.create({
    data: { organisationId: org.id, name: `${TAG} framework` },
  });
  const run = await prisma.assessmentRun.create({
    data: { organisationId: org.id, projectId: project.id, frameworkId: framework.id, state: "complete" },
  });
  await prisma.finding.createMany({
    data: [
      { runId: run.id, clauseId: "c1", clauseRef: "SEC-1", verdict: "contradicts", obligation: "must" },
      { runId: run.id, clauseId: "c2", clauseRef: "INT-1", verdict: "covered", obligation: "must" },
    ],
  });
  await prisma.architectureRequest.update({
    where: { id: request.id },
    data: { runId: run.id, significance: "significant" },
  });

  await notifyReportReady(request.id);
  const reported = (await rowsHere()).filter((row) => row.kind === "report_ready");
  const review = (await rowsHere()).filter((row) => row.kind === "review_requested");

  ok("the report reaches the whole project", reported.length === 3, `got ${reported.length}`);
  ok(
    "and it carries what was found",
    (reported[0]?.payload as { summary?: string }).summary === "1 Critical",
    String((reported[0]?.payload as { summary?: string }).summary),
  );
  ok(
    "the decision is asked of the deciders only",
    review.length === 2,
    review.map((row) => row.toEmail).join(","),
  );
  ok(
    "the architect and the administrator",
    review.some((row) => row.toEmail === architect.email.toLowerCase()) &&
      review.some((row) => row.toEmail === owner.email.toLowerCase()),
  );
  ok(
    "a member on the project's list is not asked to approve what they cannot",
    !review.some((row) => row.toEmail === teammate.email.toLowerCase()),
  );

  await notifyDecisionRecorded(run.id, {
    id: `${TAG}-outcome`,
    decisionLabel: "Approve",
    decisionPast: "approved",
    commitment: "",
    note: "The breach was accepted for this release.",
    decidedByName: architect.name,
  });
  ok(
    "and the ruling is told to the whole project",
    (await rowsHere()).filter((row) => row.kind === "decision_recorded").length === 3,
  );

  // -------------------------------------------------------------------------
  console.log("\nSomebody added to live work is caught up, once");

  await setCollaborators(asOwner, project.id, [teammate.id, nameless.id, requestor.id, architect.id]);
  await notifySubmissionReceived(request.id);
  const caught = (await rowsHere()).filter((row) => row.kind === "submission_received");
  ok("the newcomer gets the news the next time it is announced", caught.length === 4, `got ${caught.length}`);
  ok(
    "and the three already told get nothing further",
    caught.filter((row) => row.toEmail === requestor.email.toLowerCase()).length === 1,
  );

  await notifySubmissionReceived(request.id);
  ok(
    "nor does the newcomer, on the announcement after that",
    (await rowsHere()).filter((row) => row.kind === "submission_received").length === 4,
  );

  // -------------------------------------------------------------------------
  console.log("\nIt is a mailing list, so it goes when its people do");

  await prisma.user.delete({ where: { id: teammate.id } });
  ok(
    "deleting the account takes them off the list",
    !(await listCollaborators(org.id, project.id)).some((row) => row.userId === teammate.id),
  );
  const theirs = await prisma.notification.count({
    where: { organisationId: org.id, toEmail: teammate.email.toLowerCase() },
  });
  ok(
    "but what they were already sent stays on record",
    theirs > 0,
    `got ${theirs}`,
  );

  // A project of its own, because deleting one that has been assessed is
  // refused by `assessment_run_one_scope` — a run cannot be left scopeless —
  // and that is a property of the runs, not of this list.
  const spare = await prisma.project.create({
    data: { organisationId: org.id, name: `${TAG} spare`, createdById: owner.id },
  });
  await setCollaborators(asOwner, spare.id, [nameless.id]);
  ok("the spare project has its own list", (await listCollaborators(org.id, spare.id)).length === 1);
  await prisma.project.delete({ where: { id: spare.id } });
  ok(
    "and deleting the project takes the whole list",
    (await prisma.projectCollaborator.count({ where: { projectId: spare.id } })) === 0,
  );
} finally {
  // The organisation cascade takes its projects, requests and notifications
  // with it; the accounts are outside that cascade and go separately.
  await prisma.organisation.deleteMany({ where: { slug: { startsWith: TAG } } });
  await prisma.user.deleteMany({ where: { id: { startsWith: TAG } } });
}

async function refuses(work: () => Promise<unknown>): Promise<boolean> {
  try {
    await work();
    return false;
  } catch {
    return true;
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
await prisma.$disconnect();
process.exit(fail === 0 ? 0 : 1);
