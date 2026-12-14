import { PRODUCT_NAME } from "@/lib/branding";
import type { Composed } from "../mailer";
import { button, facts, greeting, note, para, shell, urlFallback } from "./shell";

/**
 * "This one is yours."
 *
 * The message `review_requested` could not send while nothing wrote
 * `ReviewAssignment`. That one goes out when a report lands and says "a report
 * needs a decision"; this one goes out when a person names somebody and says
 * "it needs *your* decision" — which is a different thing to be told, and the
 * one the brief meant by routing a report to an assigned architect.
 *
 * ## Why it is sent on every assignment and not only the first
 *
 * Reassignment is the case that matters. Work moves when somebody goes on
 * leave or a domain expert is needed, and the person it moves *to* has no
 * reason to be looking. `dedupeSalt` is the assignment's own id, so each row in
 * the register sends exactly one message and a reassignment back to somebody
 * who held it last month still reaches them.
 *
 * The architect it moves *away* from is told nothing. That is deliberate and
 * narrow: they have not been asked for anything, and the register records what
 * happened for anybody who looks. If a customer wants the handover announced,
 * it is a second kind rather than a second recipient on this one — a message
 * whose opening line is "this is yours" must not arrive for somebody it is no
 * longer true of.
 *
 * ## It links to the report when there is one
 *
 * Assignment can happen before the assessment has finished — routing work ahead
 * is half the point — so the link is the report once a run exists and the
 * request itself before that. `url` is resolved by the caller, which is the
 * only place that knows.
 */

export type ReviewAssignedInput = {
  /** What this customer calls the product, captured when the message was
   *  written. See the note in review-requested.ts. */
  brand?: string;
  /** The architect being asked. */
  recipientName: string;
  reference: string;
  title: string;
  /** Who filed it. */
  requestedByName: string;
  /** Who routed it to them. Empty if the platform did. */
  assignedByName: string;
  /** Why it came to them, when whoever routed it said. */
  note: string;
  /** What the request is waiting on, in a reader's words — "Reported", say. */
  stateLabel: string;
  /** The report when there is one, the request otherwise. */
  url: string;
};

export function reviewAssignedMail(input: ReviewAssignedInput): Composed {
  const brand = input.brand?.trim() || PRODUCT_NAME;
  const reference = input.reference.trim() || "A request";
  const title = input.title.trim() || "Untitled request";
  const from = input.requestedByName.trim() || "someone in your organisation";
  const by = input.assignedByName.trim();
  const why = input.note.trim();
  const stateLabel = input.stateLabel.trim();
  const subject = `${reference} has been assigned to you`;
  const hello = greeting(input.recipientName);

  const opening = by
    ? `${by} has asked you to review ${reference}.`
    : `${reference} has been assigned to you for review.`;

  const text = [
    hello,
    "",
    opening,
    "",
    `  Reference: ${reference}`,
    `  Title:     ${title}`,
    `  Raised by: ${from}`,
    ...(stateLabel ? [`  Status:    ${stateLabel}`] : []),
    ...(by ? [`  Assigned by: ${by}`] : []),
    "",
    ...(why ? [`They said: ${why}`, ""] : []),
    "Open it here:",
    "",
    input.url,
    "",
    "It is on your home page until you record a decision on it.",
    "",
    `— ${brand}`,
  ].join("\n");

  const html = shell({
    brand,
    preheader: `${reference} from ${from} is now yours to review.`,
    title: subject,
    heading: "A review has been assigned to you",
    body: [
      para(hello),
      para(opening),
      facts([
        ["Reference", reference],
        ["Title", title],
        ["Raised by", from],
        ...(stateLabel ? ([["Status", stateLabel]] as [string, string][]) : []),
        ...(by ? ([["Assigned by", by]] as [string, string][]) : []),
      ]),
      ...(why ? [note(`They said: ${why}`)] : []),
      button(input.url, "Open the request"),
      urlFallback(input.url),
    ].join("\n"),
    footer: "It stays on your home page until you record a decision on it.",
  });

  return { subject, html, text };
}
