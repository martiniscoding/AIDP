import { prisma } from "@/lib/prisma";

/**
 * Whether the platform's mail is actually leaving, for the operator console.
 *
 * ## The gap this closes
 *
 * The outbox knows perfectly well when a message has failed: the row says
 * `dead`, carries the provider's complaint and stops being claimed. Nothing
 * read it. The mail worker logs the failure into a container's stdout and the
 * row sits there, so the first sign of broken mail was a customer saying they
 * never heard anything — which is exactly the silence the outbox was built to
 * end, reappearing one level up.
 *
 * ## What it may not show
 *
 * The notification row now carries the composed message — `subject`, `html`,
 * `text` — and those are the customer's: a request reference, a design's title,
 * what the assessment found, an architect's stated reason for a rejection. The
 * admin console promises in so many words that customer documents and
 * assessment results are not visible from it, and `listOrganisations` keeps
 * that line by selecting `_count` from `document` and nothing else.
 *
 * So this selects what is true of the *delivery* and never of the message. No
 * subject, no body, no payload. An operator can see that a message of a given
 * kind to a given address has failed five times with "unverified sending
 * domain", which is everything needed to fix it, and cannot see what it said.
 *
 * `lastError` is the one field worth a second look, and it is included: a
 * provider's complaint is about the envelope, and the two the app writes itself
 * name a missing *field* rather than quote a value — `A "report_ready"
 * notification is missing its "title"`. If a future error ever carried content,
 * this is the line that has to change.
 */

/** A message that needs a person. */
export type StuckMessage = {
  id: string;
  organisationId: string;
  organisationName: string;
  kind: string;
  state: string;
  /** Who it was for. Addresses are already within this console's boundary —
   *  `listOrganisations` shows owners' emails. */
  toEmail: string | null;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  createdAt: Date;
  /** When it next becomes due. Past, for anything the sender has given up on. */
  runAfter: Date;
};

export type MailHealth = {
  /** Sent, ever. The denominator that makes the rest mean something. */
  sent: number;
  /** Waiting to go out, including anything backing off. */
  queued: number;
  /** Given up on. Needs a person. */
  dead: number;
  /** Correctly not sent — no address for the recipient. */
  skipped: number;
  /**
   * Queued, due, and older than `STALE_MINUTES`.
   *
   * The number that actually says "the mail worker is not running". A healthy
   * outbox empties within seconds, so a message that has been due for a quarter
   * of an hour is not a slow provider — it is nothing collecting the post.
   */
  stale: number;
  /** The dead ones, and the stale ones, newest first. */
  stuck: StuckMessage[];
};

/**
 * Due for this long with nobody taking it means nobody is taking anything.
 *
 * Generous next to the worker's poll interval of a few seconds, because the
 * point is to be unambiguous rather than early: a number that goes amber during
 * an ordinary redeploy teaches an operator to ignore it.
 */
export const STALE_MINUTES = 15;

/** How many to list. An operator needs the shape of the problem, not a log. */
const LIMIT = 50;

export async function mailHealth(): Promise<MailHealth> {
  const staleBefore = new Date(Date.now() - STALE_MINUTES * 60 * 1000);

  const [byState, staleCount, rows] = await Promise.all([
    prisma.notification.groupBy({ by: ["state"], _count: true }),
    prisma.notification.count({
      where: { state: "queued", runAfter: { lt: staleBefore } },
    }),
    prisma.notification.findMany({
      where: {
        OR: [{ state: "dead" }, { state: "queued", runAfter: { lt: staleBefore } }],
      },
      orderBy: { createdAt: "desc" },
      take: LIMIT,
      // Everything about the delivery. Nothing about the message — see above.
      select: {
        id: true,
        organisationId: true,
        kind: true,
        state: true,
        toEmail: true,
        attempts: true,
        maxAttempts: true,
        lastError: true,
        createdAt: true,
        runAfter: true,
        organisation: { select: { name: true } },
      },
    }),
  ]);

  const count = (state: string) =>
    byState.find((row) => row.state === state)?._count ?? 0;

  return {
    sent: count("sent"),
    queued: count("queued") + count("leased"),
    dead: count("dead"),
    skipped: count("skipped"),
    stale: staleCount,
    stuck: rows.map((row) => ({
      id: row.id,
      organisationId: row.organisationId,
      organisationName: row.organisation.name,
      kind: row.kind,
      state: row.state,
      toEmail: row.toEmail,
      attempts: row.attempts,
      maxAttempts: row.maxAttempts,
      lastError: row.lastError,
      createdAt: row.createdAt,
      runAfter: row.runAfter,
    })),
  };
}
