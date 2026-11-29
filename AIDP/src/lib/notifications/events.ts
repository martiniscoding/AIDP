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
 * The requestor, resolved from `requestedById`, and — for a report that needs a
 * decision — everybody in the organisation who is allowed to take one. The
 * brief names an *assigned* architect, which this schema cannot yet produce:
 * `ReviewAssignment` is migrated and no code writes it. Until something does,
 * asking everyone who could decide is the honest approximation, and it is the
 * one place that changes when assignment arrives.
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
      requestedBy: { select: { email: true, name: true } },
    },
  });
  if (!request) return null;

  return {
    id: request.id,
    organisationId: request.organisationId,
    reference: request.reference,
    title: request.title,
    requestedById: request.requestedById,
    requestedByName: request.requestedByName,
    runId: request.runId,
    requestor: {
      // Null when the account has since been deleted. enqueue() records that
      // as `skipped` rather than dropping it.
      email: request.requestedBy?.email ?? null,
      userId: request.requestedById,
      name: request.requestedBy?.name || request.requestedByName,
    },
  };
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
      recipients: [it.requestor],
      payload: {
        reference: it.reference,
        title: it.title,
        url: requestUrl(it.id),
        recipientName: it.requestor.name ?? "",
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
      recipients: [it.requestor],
      payload: {
        reference: it.reference,
        title: it.title,
        url: requestUrl(it.id),
        recipientName: it.requestor.name ?? "",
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
      recipients: [it.requestor],
      payload: {
        reference: it.reference,
        title: it.title,
        summary,
        unsettled: routing?.unsettled ?? 0,
        url: reportUrl(it.id),
        recipientName: it.requestor.name ?? "",
      },
    });

    const reviewers = await deciders(it.organisationId, it.requestedById);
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
      recipients: [it.requestor],
      payload: {
        reference: it.reference,
        title: it.title,
        reason,
        url: requestUrl(it.id),
        recipientName: it.requestor.name ?? "",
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
      recipients: [it.requestor],
      payload: {
        reference: it.reference,
        title: it.title,
        decisionLabel: outcome.decisionLabel,
        decisionPast: outcome.decisionPast,
        commitment: outcome.commitment,
        reason: outcome.note,
        decidedByName: outcome.decidedByName,
        url: reportUrl(it.id),
        recipientName: it.requestor.name ?? "",
      },
    });
  } catch {
    // Deliberately swallowed; see above. The decision is recorded either way,
    // and a governance row must not be lost because a courtesy failed.
  }
}
