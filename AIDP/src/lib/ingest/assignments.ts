import { prisma } from "@/lib/prisma";
import type { Access } from "@/lib/access/gate";
import { ROLE_LABEL, canDecideSubmissions, toRole } from "@/lib/access/roles";
import { notifyReviewAssigned } from "@/lib/notifications/events";
import {
  CHECKING,
  DECIDED,
  FAILED,
  READY,
  REPORTED,
  STATE_LABEL,
  SUBMITTED,
} from "./requests";

/**
 * Who is actually reviewing this submission.
 *
 * ## What this is for
 *
 * The brief routes a finished report to "an assigned architect", and until now
 * nothing could produce one. `review_requested` therefore went to *every*
 * architect in the organisation, and the home page's "waiting on you" panel
 * counted every unreviewed finding in the workspace — so in a customer with
 * four architects, four people each saw the same pile and none of them owned
 * any of it. That is the gap this closes: one named person per submission, on
 * their own home page, with the mail addressed to them.
 *
 * ## It is a register, not a column
 *
 * Reassigning does not overwrite a row. The active one is marked `reassigned`
 * and a new one is written beside it, so "this sat with Priya for two days and
 * then Arun took it" is a question the database can answer — which is the
 * whole point of recording who decided anything. `SubmissionOutcome`,
 * `FindingEdit` and `ClauseStatusChange` all take the same shape, and this is
 * the routing half of the same story.
 *
 * At most one row per request is `active`. Nothing in the schema enforces that
 * — a partial unique index would need a migration, and the invariant is held
 * here, in one transaction, by the only code that writes the table.
 *
 * ## Who may route work
 *
 * `canDecideSubmissions`: an architect or the administrator. Deliberately the
 * same answer as "who may record the outcome", because routing a review *is* a
 * governance act — an employee who could hand their own submission to a chosen
 * colleague has found a way around FR-12 without ever touching the decision.
 * Architects may route to each other, which is the triage Nitin asked for.
 *
 * Checked here rather than in the Server Action, for the reason every module in
 * this directory states: an action is a POST endpoint, and a check in front of
 * a button is not a check.
 *
 * ## Who may be routed to
 *
 * Somebody who could actually finish the job: a member of this organisation who
 * may decide submissions. Assigning a report to an ordinary member would put
 * work on their home page that they would be refused when they tried to do it.
 *
 * And never the person who raised the request. `record()` refuses a decision on
 * your own submission, so such an assignment could never be completed; it is
 * better refused when it is made than discovered at the end. That check is the
 * cheap half of the rule — `ownSubmission` in outcomes.ts is the real one and
 * still runs, because a design can be uploaded by somebody who did not file the
 * request that carries it.
 */

export class AssignmentRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssignmentRefused";
  }
}

/** Theirs now. */
export const ACTIVE = "active";
/** They decided it. Written when the outcome lands, not by a person. */
export const COMPLETED = "completed";
/** Somebody else has it. */
export const REASSIGNED = "reassigned";

/**
 * The states in which naming an architect means something.
 *
 * A draft is nobody's work yet — its own screen says "Nobody else is waiting on
 * it" — and routing one would put a half-filled form on a colleague's home
 * page. A decided request has had its outcome recorded and there is nothing
 * left to take.
 *
 * Everything between is assignable, including `failed`: a request that stopped
 * is editable again and will come back round, and the architect who was already
 * looking at it should not have to be found a second time.
 */
const ASSIGNABLE = new Set<string>([SUBMITTED, READY, CHECKING, REPORTED, FAILED]);

/**
 * May a review be routed while the request is in this state?
 *
 * Exported so the screen can decide what to *offer*, never what is allowed —
 * `assign` refuses the same states by name, and is the only thing that counts.
 */
export function isAssignable(state: string): boolean {
  return ASSIGNABLE.has(state);
}

export type Assignment = {
  id: string;
  /** Null once the account is deleted; the name beside it survives. */
  assignedToId: string | null;
  assignedToName: string;
  /** Empty when the account is gone. */
  assignedToEmail: string;
  /** Their standing in the organisation, so a list of ids reads as people. */
  roleLabel: string;
  assignedById: string | null;
  /** Empty when the platform routed it rather than a person. */
  assignedByName: string;
  state: string;
  note: string;
  at: Date;
};

/** Somebody who could be given a review. */
export type ArchitectCandidate = {
  userId: string;
  name: string;
  email: string;
  roleLabel: string;
};

/** One piece of work sitting with one person, for their own home page. */
export type AssignedWork = {
  assignmentId: string;
  requestId: string;
  reference: string;
  title: string;
  /** The request's state, so a row says whether it can be acted on yet. */
  state: string;
  requestedByName: string;
  assignedByName: string;
  note: string;
  assignedAt: Date;
  /** The run in force, when there is a report to read. */
  runId: string | null;
};

const SELECT = {
  id: true,
  assignedToId: true,
  assignedToName: true,
  assignedById: true,
  assignedByName: true,
  state: true,
  note: true,
  createdAt: true,
  assignedTo: { select: { email: true, name: true } },
} as const;

type Row = {
  id: string;
  assignedToId: string | null;
  assignedToName: string;
  assignedById: string | null;
  assignedByName: string;
  state: string;
  note: string;
  createdAt: Date;
  assignedTo: { email: string; name: string } | null;
};

function toView(row: Row, roleLabel: string): Assignment {
  return {
    id: row.id,
    assignedToId: row.assignedToId,
    // The live name when the account is still there, the snapshot when it is
    // not. The same order `events.ts` reads a requestor in, and for the same
    // reason: a person who has since changed their name should read as
    // themselves, and a person who has gone should still read as somebody.
    assignedToName: row.assignedTo?.name || row.assignedToName,
    assignedToEmail: row.assignedTo?.email ?? "",
    roleLabel,
    assignedById: row.assignedById,
    assignedByName: row.assignedByName,
    state: row.state,
    note: row.note,
    at: row.createdAt,
  };
}

/**
 * Everybody in this organisation who could take a review.
 *
 * Read from `Membership` and filtered by `canDecideSubmissions`, which is the
 * same predicate `deciders()` in events.ts uses to address the mail and
 * `record()` uses to allow the decision. One rule, three readers — a picker
 * that offered anyone else would be offering people the other two will refuse.
 *
 * `exclude` is whoever raised the request. They are left out rather than shown
 * and refused: a name in a list is an invitation, and this one leads nowhere.
 */
export async function architectCandidates(
  organisationId: string,
  exclude: string | null = null,
): Promise<ArchitectCandidate[]> {
  const members = await prisma.membership.findMany({
    where: { organisationId },
    select: { userId: true, role: true, user: { select: { name: true, email: true } } },
  });

  return members
    .filter((member) => canDecideSubmissions(member.role))
    .filter((member) => member.userId !== exclude)
    .map((member) => ({
      userId: member.userId,
      name: member.user.name,
      email: member.user.email,
      roleLabel: ROLE_LABEL[toRole(member.role)],
    }))
    .sort((a, b) =>
      (a.name || a.email).localeCompare(b.name || b.email, undefined, { sensitivity: "base" }),
    );
}

/** Who has it now, or nobody. */
export async function activeAssignment(
  organisationId: string,
  requestId: string,
): Promise<Assignment | null> {
  const row = await prisma.reviewAssignment.findFirst({
    where: { requestId, state: ACTIVE, request: { organisationId } },
    orderBy: { createdAt: "desc" },
    select: SELECT,
  });
  if (!row) return null;
  const roles = await memberRoles(organisationId, [row.assignedToId].filter(Boolean) as string[]);
  return toView(row, roles.get(row.assignedToId ?? "") ?? "");
}

/**
 * Everyone it has sat with, newest first.
 *
 * The audit answer: who was asked, by whom, when, and why — which is the
 * question "who made the decision" is only half of.
 */
export async function assignmentHistory(
  organisationId: string,
  requestId: string,
): Promise<Assignment[]> {
  const rows = await prisma.reviewAssignment.findMany({
    where: { requestId, request: { organisationId } },
    orderBy: { createdAt: "desc" },
    select: SELECT,
  });
  const roles = await memberRoles(
    organisationId,
    rows.map((row) => row.assignedToId).filter(Boolean) as string[],
  );
  return rows.map((row) => toView(row, roles.get(row.assignedToId ?? "") ?? ""));
}

/** Each of these people's role in the organisation, labelled. */
async function memberRoles(
  organisationId: string,
  userIds: string[],
): Promise<Map<string, string>> {
  if (userIds.length === 0) return new Map();
  const members = await prisma.membership.findMany({
    where: { organisationId, userId: { in: [...new Set(userIds)] } },
    select: { userId: true, role: true },
  });
  return new Map(members.map((member) => [member.userId, ROLE_LABEL[toRole(member.role)]]));
}

export type AssignResult = {
  assignedToName: string;
  /** True when somebody else had it and now does not. */
  reassigned: boolean;
  /** True when it was already theirs, so nothing was written. */
  unchanged: boolean;
};

/**
 * Give this review to one architect.
 *
 * Idempotent when the answer does not change: assigning it to the person who
 * already has it writes nothing and reports `unchanged`. Without that, a
 * double-pressed button would leave a reassignment in the register that no
 * reader could tell from a real one.
 */
export async function assign(
  access: Access,
  requestId: string,
  assignedToId: string,
  note = "",
): Promise<AssignResult> {
  if (!canDecideSubmissions(access.organisation.role)) {
    throw new AssignmentRefused(
      "Only an architect, or an administrator, can decide who reviews a submission.",
    );
  }

  const request = await prisma.architectureRequest.findFirst({
    // A request in another customer is indistinguishable from one that does not
    // exist, which is the stance every door in this codebase takes.
    where: { id: requestId, organisationId: access.organisation.id },
    select: { id: true, reference: true, state: true, requestedById: true },
  });
  if (!request) throw new AssignmentRefused("That request no longer exists.");

  if (!ASSIGNABLE.has(request.state)) {
    throw new AssignmentRefused(
      request.state === DECIDED
        ? `${request.reference} has already been decided. There is nothing left to assign.`
        : `${request.reference} has not been submitted yet, so there is no review to assign.`,
    );
  }

  const wanted = assignedToId.trim();
  if (!wanted) throw new AssignmentRefused("Choose an architect.");

  if (request.requestedById && wanted === request.requestedById) {
    throw new AssignmentRefused(
      "They raised this request, so the decision on it would not be theirs to record. " +
        "Nobody rules on their own submission.",
    );
  }

  // The id arrives from a form, which means it arrives from anywhere. Verified
  // against this organisation's own members before it is written down.
  const membership = await prisma.membership.findFirst({
    where: { organisationId: access.organisation.id, userId: wanted },
    select: { role: true, user: { select: { name: true, email: true } } },
  });
  if (!membership) {
    throw new AssignmentRefused("That person does not have an account in this workspace.");
  }
  if (!canDecideSubmissions(membership.role)) {
    throw new AssignmentRefused(
      `${membership.user.name || membership.user.email} is not an architect, so they could not ` +
        "record the decision. Make them one first, on the People screen.",
    );
  }

  const assignedToName = membership.user.name || membership.user.email;

  const created = await prisma.$transaction(async (tx) => {
    const current = await tx.reviewAssignment.findMany({
      where: { requestId: request.id, state: ACTIVE },
      select: { id: true, assignedToId: true },
    });

    if (current.length === 1 && current[0]!.assignedToId === wanted) return null;

    const taken = current.length > 0;
    if (taken) {
      await tx.reviewAssignment.updateMany({
        where: { id: { in: current.map((row) => row.id) } },
        data: { state: REASSIGNED },
      });
    }

    const row = await tx.reviewAssignment.create({
      data: {
        requestId: request.id,
        assignedToId: wanted,
        assignedToName,
        assignedById: access.user.id,
        assignedByName: access.user.name || access.user.email,
        state: ACTIVE,
        note: note.trim(),
      },
      select: { id: true },
    });
    return { id: row.id, taken };
  });

  if (!created) return { assignedToName, reassigned: false, unchanged: true };

  // A side errand that cannot be allowed to undo the routing. The row is
  // committed; an architect who is told nothing is a smaller failure than an
  // assignment that rolled back because a mail could not be composed.
  try {
    await notifyReviewAssigned(request.id, {
      id: created.id,
      stateLabel: STATE_LABEL[request.state] ?? request.state,
    });
  } catch {
    // Deliberately swallowed. events.ts swallows too; this is the second net.
  }

  return { assignedToName, reassigned: created.taken, unchanged: false };
}

/**
 * Take it off whoever has it, without naming anybody else.
 *
 * The register keeps the row — marked `reassigned`, because that is what
 * happened to it — so "nobody has this now" is a state you can arrive at
 * without losing the record of who did.
 *
 * Reports `reportLanded` because unassigning means two different things either
 * side of the report, and the screen should say which one it did.
 */
export async function unassign(
  access: Access,
  requestId: string,
): Promise<{ wasAssignedToName: string; reportLanded: boolean }> {
  if (!canDecideSubmissions(access.organisation.role)) {
    throw new AssignmentRefused(
      "Only an architect, or an administrator, can decide who reviews a submission.",
    );
  }

  const request = await prisma.architectureRequest.findFirst({
    where: { id: requestId, organisationId: access.organisation.id },
    select: { id: true, state: true },
  });
  if (!request) throw new AssignmentRefused("That request no longer exists.");

  const current = await prisma.reviewAssignment.findMany({
    where: { requestId: request.id, state: ACTIVE },
    select: { id: true, assignedToName: true },
  });
  if (current.length === 0) {
    throw new AssignmentRefused("Nobody is assigned to this request.");
  }

  await prisma.reviewAssignment.updateMany({
    where: { id: { in: current.map((row) => row.id) } },
    data: { state: REASSIGNED },
  });

  return {
    wasAssignedToName: current[0]!.assignedToName,
    // Whether anybody else can still be reached by the ordinary route.
    // `review_requested` is enqueued once, inside `notifyReportReady`, salted
    // with the run — and nothing fires that event a second time. So taking a
    // review off somebody before the report lands returns it to every
    // architect, and taking it off afterwards asks nobody at all. The caller
    // says which of those happened rather than promising the first.
    reportLanded: request.state === REPORTED,
  };
}

/**
 * The assignment is finished, because the decision has been recorded.
 *
 * Called from `record()` in outcomes.ts, which is the only thing that can write
 * an outcome. Keyed on the run rather than the request because that is what an
 * outcome carries; the request is found through `ArchitectureRequest.runId`.
 *
 * Never throws. A decision that has been taken is a governance record, and
 * losing it because a routing row could not be tidied would be the worse trade
 * by a distance — the same stance every notification in events.ts takes. An
 * assignment left `active` after its decision is cosmetic: `myAssignments`
 * drops a request that has been decided anyway.
 *
 * Returns how many rows it closed, which is what the verification script reads.
 */
export async function completeForRun(runId: string): Promise<number> {
  try {
    const request = await prisma.architectureRequest.findFirst({
      where: { runId },
      select: { id: true },
    });
    if (!request) return 0;
    const { count } = await prisma.reviewAssignment.updateMany({
      where: { requestId: request.id, state: ACTIVE },
      data: { state: COMPLETED },
    });
    return count;
  } catch {
    return 0;
  }
}

/**
 * What is sitting with one person, for the band on their home page.
 *
 * Scoped to the organisation as well as the user, because a person can belong
 * to more than one and a home page shows the one they are working in. The
 * `@@index([assignedToId, state])` on the model is this query.
 *
 * A decided request is left out. Its assignment should already have been closed
 * by `completeForRun`, and if that did not happen, nagging somebody about
 * finished work is the wrong way to find out.
 */
export async function myAssignments(
  userId: string,
  organisationId: string,
): Promise<AssignedWork[]> {
  const rows = await prisma.reviewAssignment.findMany({
    where: {
      assignedToId: userId,
      state: ACTIVE,
      request: { organisationId, state: { not: DECIDED } },
    },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      assignedByName: true,
      note: true,
      createdAt: true,
      request: {
        select: {
          id: true,
          reference: true,
          title: true,
          state: true,
          requestedByName: true,
          runId: true,
        },
      },
    },
  });

  return rows.map((row) => ({
    assignmentId: row.id,
    requestId: row.request.id,
    reference: row.request.reference,
    title: row.request.title,
    state: row.request.state,
    requestedByName: row.request.requestedByName,
    assignedByName: row.assignedByName,
    note: row.note,
    assignedAt: row.createdAt,
    runId: row.request.runId,
  }));
}
