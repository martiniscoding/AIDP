import { prisma } from "../prisma";
import { canDecideSubmissions } from "../access/roles";
import { describeCounts, routingFor } from "../ingest/routing";
import { enqueue, type Recipient } from "./enqueue";
import { reportUrl, requestUrl } from "./links";

/**
 * The news the platform announces, one function per event.
 *
 * This is the layer between "something happened" and "these people are owed a
 * message about it". The domain code calls an event by name; working out who
 * that reaches, and what they need to be told, belongs here — so a change to
 * the recipients of a notification is a change in this file and nowhere else.
 *
 * ## Nothing here may throw
 *
 * Every one of these is called from a path that was doing something more
 * important, and three of them are called from sweeps that run with no session
 * and no error channel — `advanceSubmitted` and `advanceChecking` are reached
 * from a worker ping and from page renders, and neither has anywhere to report
 * an exception to. `checkCriteria` in src/lib/ingest/requests.ts takes the same
 * stance and states the reason: losing the work because a side errand failed is
 * the worse trade by a distance.
 *
 * ## Recipients, today
 *
 * The requestor, resolved from `requestedById`; everybody on the project's own
 * list of people to keep informed; and — for a report that needs a decision —
 * the assigned architect, or everybody who could decide while nobody is
 * assigned.
 *
 * That fallback is the honest approximation this file used to make for every
 * report, because nothing wrote `ReviewAssignment`. Something does now —
 * src/lib/ingest/assignments.ts — so `assignee()` below is consulted first and
 * `deciders()` is what remains for an unrouted submission. Asking four
 * architects for one decision is right when nobody has been named and wrong
 * the moment somebody has: an assignment that did not change who was asked
 * would not be an assignment.
 *
 * ## Why collaborators get five of the six kinds and not all six
 *
 * `review_requested` is the exception, and deliberately. The other five are
 * news — received, ready, reported, failed, decided — and a project's team is
 * owed all of it. That one is a request for an act only an architect or an
 * administrator may perform, and sending it to a member would ask them to
 * approve something they will find they cannot. A collaborator who *is* an
 * architect still gets it, through `deciders`, which is their membership
 * talking rather than the project's list. See ProjectCollaborator: that list
 * confers no authority, and the mail should not imply any.
 *
 * ## No `recipientName` on any payload here
 *
 * Every piece of news now goes to several people, and `enqueue()` writes each
 * recipient their own greeting from their own `Recipient` — the note there says
 * so. A name on the payload would be the *requestor's*, and it is the fallback
 * enqueue reaches for when a recipient has none: a collaborator whose account
 * has no name filled in would be greeted as the person who filed the request.
 * `review_requested` has worked this way since it was written.
 */

/** What every message about a request needs to know. */
type Subject = {
  id: string;
  organisationId: string;
  reference: string;
  title: string;
  requestedById: string | null;
  requestedByName: string;
  /** The run in force. Null before the first assessment; afterwards it is what
   *  tells one cycle from the next — see `dedupeKeyFor`. */
  runId: string | null;
  requestor: Recipient;
  /**
   * The requestor, plus everybody on the project's list. Already deduplicated,
   * and already stripped of anyone with no address — see `audience`. This is
   * what the requestor-facing kinds are sent to.
   */
  audience: Recipient[];
};

async function subject(requestId: string): Promise<Subject | null> {
  const request = await prisma.architectureRequest.findUnique({
    where: { id: requestId },
    select: {
      id: true,
      organisationId: true,
      reference: true,
      title: true,
      requestedById: true,
      requestedByName: true,
      runId: true,
      projectId: true,
      requestedBy: { select: { email: true, name: true } },
    },
  });
  if (!request) return null;

  const requestor: Recipient = {
    // Null when the account has since been deleted. enqueue() records that
    // as `skipped` rather than dropping it.
    email: request.requestedBy?.email ?? null,
    userId: request.requestedById,
    name: request.requestedBy?.name || request.requestedByName,
  };

  return {
    id: request.id,
    organisationId: request.organisationId,
    reference: request.reference,
    title: request.title,
    requestedById: request.requestedById,
    requestedByName: request.requestedByName,
    runId: request.runId,
    requestor,
    audience: audience(requestor, await projectRecipients(request.projectId)),
  };
}

/**
 * The colleagues a project is kept informed of.
 *
 * A project's list is a cc list and nothing more — it grants no access, which
 * is the note on ProjectCollaborator. What it buys is the thing a submission
 * could not express before: the three other people delivering this piece of
 * work, who used to hear nothing unless one of them happened to have filed it.
 *
 * Resolved here, at the moment the news happens, rather than at send: the list
 * is what it was when the thing occurred, which is the same stance
 * Notification.toEmail takes about the address itself. Somebody added to a
 * project tomorrow is not owed yesterday's mail.
 *
 * Returns an empty list on any failure, like everything else in this file —
 * nothing here may throw.
 *
 * ## Somebody added to live work is caught up, once
 *
 * `dedupeKey` is per recipient, so a colleague added to a project halfway
 * through gets whatever is announced next and nothing that has stopped being
 * announced. In practice that is the news that is still true: `ready_to_assess`
 * and `report_ready` are re-announced by the sweeps for as long as the request
 * sits in that state, and the rest fire once from the act that caused them. So
 * a newcomer hears about work that is waiting and is not sent a month of
 * history. They cannot be sent any of it twice — that is the index's job, and
 * scripts/verify-collaborators.mts holds the case.
 */
async function projectRecipients(projectId: string | null): Promise<Recipient[]> {
  if (!projectId) return [];
  try {
    const rows = await prisma.projectCollaborator.findMany({
      where: { projectId },
      select: { userId: true, user: { select: { email: true, name: true } } },
    });
    return rows.map((row) => ({
      email: row.user?.email ?? null,
      userId: row.userId,
      name: row.user?.name ?? "",
    }));
  } catch {
    return [];
  }
}

/**
 * One list of people, each of them once.
 *
 * Deduplicated by address, because that is what a duplicate means to a reader:
 * the requestor who is also on the project's list is one person and is owed one
 * mail. `dedupeKey` would catch it at the database — the key is keyed on the
 * address — but it would catch it as a conflict inside a single `createMany`,
 * which is a worse place to discover something this file already knows.
 *
 * An unaddressed recipient is dropped rather than kept. enqueue() records a
 * missing address as `skipped`, which is the right record for somebody who was
 * *owed* the message — the requestor whose account has gone. A collaborator
 * row cannot be in that state at all: it cascades with the account, so an
 * address missing here is a race, not a fact worth a row.
 */
function audience(requestor: Recipient, extra: Recipient[]): Recipient[] {
  const out: Recipient[] = [requestor];
  const seen = new Set(
    requestor.email ? [requestor.email.trim().toLowerCase()] : [],
  );
  for (const person of extra) {
    const key = person.email?.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(person);
  }
  return out;
}

/**
 * Everybody in this organisation who may record a decision, minus whoever
 * filed the request.
 *
 * The exclusion matters in a small customer, where the owner is often also the
 * person submitting: they have already had the report-ready message, and a
 * second mail asking them to review their own submission reads as a bug. It is
 * also what FR-12 says in miniature — a requestor cannot approve their own
 * submission, so there is no reason to ask them to.
 */
async function deciders(organisationId: string, exclude: string | null): Promise<Recipient[]> {
  const members = await prisma.membership.findMany({
    where: { organisationId },
    select: { role: true, userId: true, user: { select: { email: true, name: true } } },
  });

  return members
    .filter((member) => canDecideSubmissions(member.role))
    .filter((member) => member.userId !== exclude)
    .map((member) => ({
      email: member.user?.email ?? null,
      userId: member.userId,
      name: member.user?.name ?? "",
    }));
}

/**
 * The one architect this submission has been routed to, if it has been.
 *
 * Read here rather than imported from src/lib/ingest/assignments.ts, which is
 * the module that writes the table: that module announces an assignment
 * through this file, and a file that imported it back would close the loop.
 * `projectRecipients` and `deciders` read their tables the same way, for the
 * same reason — working out who a piece of news reaches is this file's job, and
 * it does it in SQL.
 *
 * Null on any failure, like everything else here. An unrouted submission and
 * one whose lookup went wrong both fall back to asking every decider, which is
 * the behaviour that existed before assignment did — the failure mode is extra
 * mail, never silence.
 *
 * `"active"` is spelled out rather than imported for the same reason: it is the
 * one string this file borrows from that module, and a constant is not worth an
 * import cycle. If the register ever grows a fourth state, the test that fails
 * is `scripts/verify-assignments.mts`.
 */
async function assignee(requestId: string): Promise<Recipient | null> {
  try {
    const row = await prisma.reviewAssignment.findFirst({
      where: { requestId, state: "active" },
      orderBy: { createdAt: "desc" },
      select: {
        assignedToId: true,
        assignedToName: true,
        assignedTo: { select: { email: true, name: true } },
      },
    });
    if (!row?.assignedToId) return null;
    return {
      email: row.assignedTo?.email ?? null,
      userId: row.assignedToId,
      name: row.assignedTo?.name || row.assignedToName,
    };
  } catch {
    return null;
  }
}

/**
 * A submission has been accepted and has its document.
 *
 * Safe to call more than once for the same request, and it is: `submitRequest`
 * reaches this through two different paths, and a resubmission reaches it
 * again. The dedupe key absorbs all of that — see enqueue.ts.
 */
export async function notifySubmissionReceived(requestId: string): Promise<void> {
  try {
    const it = await subject(requestId);
    if (!it) return;

    await enqueue({
      organisationId: it.organisationId,
      requestId: it.id,
      kind: "submission_received",
      recipients: it.audience,
      payload: {
        reference: it.reference,
        title: it.title,
        url: requestUrl(it.id),
      },
    });
  } catch {
    // Deliberately swallowed; see above.
  }
}

/**
 * The documents are indexed and the request is waiting for somebody to press
 * "Start assessing".
 *
 * Called from `advanceSubmitted`, which is reached from the embed worker's
 * ping and from two page renders — so this runs with no session, repeatedly,
 * and leans entirely on the dedupe key for not sending the message twice.
 */
export async function notifyReadyToAssess(requestId: string): Promise<void> {
  try {
    const it = await subject(requestId);
    if (!it) return;

    await enqueue({
      organisationId: it.organisationId,
      requestId: it.id,
      kind: "ready_to_assess",
      // A request that failed can be edited and sent again, and becomes ready
      // a second time. By then `runId` holds the run that failed, which is
      // what tells the second arrival from the first.
      dedupeSalt: it.runId ?? "first",
      recipients: it.audience,
      payload: {
        reference: it.reference,
        title: it.title,
        url: requestUrl(it.id),
      },
    });
  } catch {
    // Deliberately swallowed; see above.
  }
}

/**
 * The report has landed.
 *
 * Two messages, not one: the requestor is told their report is ready, and
 * everybody who can decide is told one is waiting for them. They are separate
 * kinds because they say different things — the requestor gets no routing
 * recommendation, since what happens next is the architect's call and not the
 * platform's to announce first.
 *
 * The counts come from `routingFor`, which reads the findings directly because
 * there is no session here to scope them to. If that cannot be worked out the
 * messages are skipped rather than sent empty: a report-ready mail that could
 * not say what was found is worth less than the screen the reader would open
 * anyway, and it would be the version kept in the audit trail.
 */
export async function notifyReportReady(requestId: string): Promise<void> {
  try {
    const it = await subject(requestId);
    if (!it) return;

    // No run means there is no report to announce. That is the one honest
    // reason to stay silent here, and it is read off the request's own row
    // rather than inferred from `routingFor` answering nothing.
    //
    // `routingFor` returns null both for "this request has no run" and for
    // "the database blinked on the way to a courtesy message", and treating
    // those alike is what used to lose this message permanently: the request
    // has already moved to `reported` by the time this runs, and
    // `advanceChecking` only ever looks at `checking`, so nothing comes back
    // for it. One dropped connection and the requestor is never told their
    // report exists.
    if (!it.runId) return;

    const routing = await routingFor(requestId);

    // Empty when the counts could not be worked out. Both templates drop the
    // line rather than refusing to render: a report-ready mail that cannot say
    // what was found is worth far more than no mail at all, because the reader
    // only opens the screen when something tells them to.
    const summary = routing ? describeCounts(routing.counts) : "";

    await enqueue({
      organisationId: it.organisationId,
      requestId: it.id,
      kind: "report_ready",
      // One message per run. Reassessing produces a new report, and the
      // requestor is owed it.
      dedupeSalt: it.runId,
      recipients: it.audience,
      payload: {
        reference: it.reference,
        title: it.title,
        summary,
        unsettled: routing?.unsettled ?? 0,
        url: reportUrl(it.id),
      },
    });

    // The one person who has been asked, or everybody who could be. A named
    // architect is not excluded for having raised the request — `assign`
    // refuses that pairing outright, so it cannot be here — whereas `deciders`
    // still drops the requestor, who is reading the report-ready mail above.
    const named = await assignee(it.id);
    const reviewers = named ? [named] : await deciders(it.organisationId, it.requestedById);
    if (reviewers.length > 0) {
      await enqueue({
        organisationId: it.organisationId,
        requestId: it.id,
        kind: "review_requested",
        dedupeSalt: it.runId,
        recipients: reviewers,
        payload: {
          reference: it.reference,
          title: it.title,
          requestedByName: it.requestedByName,
          summary,
          headline: routing?.headline ?? "",
          because: routing?.because ?? "",
          url: reportUrl(it.id),
        },
      });
    }

  } catch {
    // Deliberately swallowed; see above.
  }
}

/**
 * The request stopped instead of finishing.
 *
 * Called from `stop()`, which is the single chokepoint every failure path in
 * requests.ts goes through — a missing document, a parse that failed, a run
 * that died, a run that is no longer on record. One hook therefore covers all
 * four, and the reason each one recorded is what the message carries.
 */
export async function notifyAssessmentFailed(requestId: string, reason: string): Promise<void> {
  try {
    const it = await subject(requestId);
    if (!it) return;

    await enqueue({
      organisationId: it.organisationId,
      requestId: it.id,
      kind: "assessment_failed",
      // Failures before an assessment has opened have no run to key on; those
      // are the two `advanceSubmitted` raises, and they end the same cycle.
      dedupeSalt: it.runId ?? "pre-assessment",
      recipients: it.audience,
      payload: {
        reference: it.reference,
        title: it.title,
        reason,
        url: requestUrl(it.id),
      },
    });
  } catch {
    // Deliberately swallowed; see above.
  }
}

/**
 * An architect has ruled.
 *
 * The end of the workflow, and the message `report_ready` has been promising
 * in its closing line — "you will be told what they decide and why" — while
 * `record()` in src/lib/ingest/outcomes.ts wrote the governance row and
 * announced nothing. A requestor's last word from the platform was that a
 * report existed; whether anybody had acted on it was theirs to go and check.
 *
 * ## Only the requestor
 *
 * Not the architect who decided — they have just decided — and not the other
 * deciders, who were asked once and are not owed a running commentary on a
 * submission a colleague has resolved. The one case for telling them is a
 * board being convened by an escalation, and there is no board model here to
 * tell; that message belongs with `ReviewAssignment` and the ARB, when either
 * exists.
 *
 * ## Keyed on the outcome, not the run
 *
 * Outcomes are append-only: an escalation is followed by the board's own
 * ruling, and both are decisions somebody is owed. Keying on the run would
 * announce the first and swallow every one after it — which is exactly the
 * failure `dedupeSalt` exists to prevent, and worst on the path where the news
 * matters most.
 */
export async function notifyDecisionRecorded(
  runId: string,
  outcome: {
    id: string;
    decisionLabel: string;
    decisionPast: string;
    commitment: string;
    note: string;
    decidedByName: string;
  },
): Promise<void> {
  try {
    // A run started from the projects screen belongs to no request, and an
    // outcome recorded against one is a decision about a document rather than
    // about a submission. There is nobody to tell.
    const request = await prisma.architectureRequest.findFirst({
      where: { runId },
      select: { id: true },
    });
    if (!request) return;

    const it = await subject(request.id);
    if (!it) return;

    await enqueue({
      organisationId: it.organisationId,
      requestId: it.id,
      kind: "decision_recorded",
      dedupeSalt: outcome.id,
      recipients: it.audience,
      payload: {
        reference: it.reference,
        title: it.title,
        decisionLabel: outcome.decisionLabel,
        decisionPast: outcome.decisionPast,
        commitment: outcome.commitment,
        reason: outcome.note,
        decidedByName: outcome.decidedByName,
        url: reportUrl(it.id),
      },
    });
  } catch {
    // Deliberately swallowed; see above. The decision is recorded either way,
    // and a governance row must not be lost because a courtesy failed.
  }
}

/**
 * Somebody has been handed a review.
 *
 * ## Only the architect it was handed to
 *
 * Not the requestor, who has already been told their submission is in and will
 * be told what was decided — who is reading it is the reviewer's business and
 * changes nothing the author can act on. Not the other architects, who were
 * either never asked or have just stopped being asked, and a mail about a piece
 * of work leaving them is a worse thing to receive than nothing at all. And not
 * the project's list, for the reason the note at the top of this file gives for
 * `review_requested`: this asks for an act only an architect may perform.
 *
 * ## Keyed on the assignment, not the request
 *
 * A review moves. Keyed on the request, the first architect would be told and
 * every later one would be silently skipped — which is precisely the person who
 * most needs telling, since they had no reason to be looking. Every row in the
 * register sends exactly one message.
 *
 * ## The state label is passed in
 *
 * Rather than read here, because src/lib/ingest/requests.ts owns the vocabulary
 * of request states and already imports this file to announce them. The same
 * arrangement `notifyDecisionRecorded` has with outcomes.ts, and for the same
 * reason: the caller knows the words, this file knows the people.
 */
export async function notifyReviewAssigned(
  requestId: string,
  assignment: { id: string; stateLabel: string },
): Promise<void> {
  try {
    const row = await prisma.reviewAssignment.findUnique({
      where: { id: assignment.id },
      select: {
        assignedToId: true,
        assignedToName: true,
        assignedByName: true,
        note: true,
        assignedTo: { select: { email: true, name: true } },
      },
    });
    if (!row?.assignedToId) return;

    const it = await subject(requestId);
    if (!it) return;

    await enqueue({
      organisationId: it.organisationId,
      requestId: it.id,
      kind: "review_assigned",
      dedupeSalt: assignment.id,
      recipients: [
        {
          email: row.assignedTo?.email ?? null,
          userId: row.assignedToId,
          name: row.assignedTo?.name || row.assignedToName,
        },
      ],
      payload: {
        reference: it.reference,
        title: it.title,
        requestedByName: it.requestedByName,
        assignedByName: row.assignedByName,
        note: row.note,
        stateLabel: assignment.stateLabel,
        // The report once there is one, the request before that: assignment
        // can run ahead of the assessment, and a link to a report that does
        // not exist is a link to an error page.
        url: it.runId ? reportUrl(it.id) : requestUrl(it.id),
      },
    });
  } catch {
    // Deliberately swallowed; see the note at the top of this file. The
    // assignment is committed, and an architect who is told nothing still has
    // the work on their home page.
  }
}
