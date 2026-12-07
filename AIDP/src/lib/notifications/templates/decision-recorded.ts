import { PRODUCT_NAME } from "@/lib/branding";
import type { Composed } from "../mailer";
import { button, facts, greeting, note, para, shell, urlFallback } from "./shell";

/**
 * "An architect has decided."
 *
 * The message the platform had been promising and not sending. `report_ready`
 * ends with "An architect records the decision from here. You will be told what
 * they decide and why" — and nothing told them. `record()` in
 * src/lib/ingest/outcomes.ts wrote the governance row and announced nothing, so
 * the requestor's last word from the platform was that a report existed.
 *
 * That is the worst place for a governance tool to go quiet. The whole workflow
 * ends in this decision; a requestor who has to keep opening the report to find
 * out whether anybody has ruled on it is doing the chasing the product exists
 * to remove, and an approval nobody was told about delays the work it approved.
 *
 * ## It carries the reason, not just the verdict
 *
 * Three of the four outcomes cannot be recorded without a note — see
 * `requiresNote` in outcomes-vocabulary.ts — precisely because a refusal the
 * author cannot answer is useless. Having insisted on that reason, the message
 * that delivers the refusal is the one place it most needs to appear. An
 * approval may genuinely have no note, and then it has none here.
 *
 * ## It does not soften anything
 *
 * "Rejected" is said plainly, and `commitment` states what the decision binds
 * the reader to — that a rejection is not an invitation to resubmit, that a
 * revision is expected back. Those words are the ones the architect was shown
 * when they chose, so the author reads the same sentence the decider committed
 * to rather than a gentler paraphrase of it.
 */

export type DecisionRecordedInput = {
  /**
   * What this customer calls the product, captured when the message was
   * written. Absent on a row queued before branding existed, which reads as
   * ours — see `brand` below.
   */
  brand?: string;
  recipientName: string;
  reference: string;
  title: string;
  /** `OUTCOME_META[decision].label` — "Approve", "Escalate to ARB". */
  decisionLabel: string;
  /** `OUTCOME_META[decision].past` — "approved", "sent back for revision". */
  decisionPast: string;
  /** `OUTCOME_META[decision].commitment` — what the decision binds. */
  commitment: string;
  /** The architect's stated reason. Empty on an approval that gave none. */
  reason: string;
  /** Who decided. */
  decidedByName: string;
  /** The report, where the decision and its history are shown. */
  url: string;
};

export function decisionRecordedMail(input: DecisionRecordedInput): Composed {
  const brand = input.brand?.trim() || PRODUCT_NAME;
  const reference = input.reference.trim() || "Your request";
  const title = input.title.trim() || "Untitled request";
  const past = input.decisionPast.trim() || "decided";
  const decidedBy = input.decidedByName.trim() || "an architect";
  const reason = input.reason.trim();
  const subject = `${reference} has been ${past}`;
  const hello = greeting(input.recipientName);

  const text = [
    hello,
    "",
    `${reference} has been ${past}.`,
    "",
    `  Reference: ${reference}`,
    `  Title:     ${title}`,
    `  Decision:  ${input.decisionLabel}`,
    `  Decided by: ${decidedBy}`,
    "",
    ...(reason ? ["They wrote:", "", `  ${reason}`, ""] : []),
    input.commitment,
    "",
    "The full report, this decision and anything decided before it are here:",
    "",
    // Bare, on its own line: see the note on Mail.text in ../mailer.ts.
    input.url,
    "",
    `— ${brand}`,
  ].join("\n");

  const html = shell({
    brand,
    preheader: reason
      ? `${reference} has been ${past}: ${reason}`
      : `${reference} has been ${past} by ${decidedBy}.`,
    title: subject,
    heading: "A decision has been recorded",
    body: [
      para(hello),
      para(`${reference} has been ${past}.`),
      facts([
        ["Reference", reference],
        ["Title", title],
        ["Decision", input.decisionLabel],
        ["Decided by", decidedBy],
      ]),
      ...(reason ? [para("They wrote:"), note(reason)] : []),
      para(input.commitment),
      button(input.url, "Read the report"),
      urlFallback(input.url),
    ].join("\n"),
    footer:
      "This decision and anything decided before it are kept on the report. Decisions are never edited; a new one is added beside the old.",
  });

  return { subject, html, text };
}
