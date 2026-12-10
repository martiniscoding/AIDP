/**
 * Does this submission need a compliance assessment at all?
 *
 * The brief's Step 2, as the customer settled it: four questions about the
 * change, plus the cost. If every answer is "no" and the cost is below the
 * organisation's governance threshold, the architecture assessment is passed
 * without running. Anything else runs the full check.
 *
 * Pure, with no database and no model, for the same reason `evaluate.ts` is:
 * this decides whether a piece of work escapes review, the answer lands in a
 * governance audit, and the first thing anyone will ask of a submission that
 * was let through is *why*. So it is a function of its inputs and nothing
 * else, and it shows its working.
 *
 * ## This is not the significance check
 *
 * `classify()` asks which of nine categories a submission falls into, from
 * answers a requestor gave. This asks whether to spend an assessment, from
 * answers a machine read off the designs. They share a vocabulary and nothing
 * else, and they are kept apart on purpose:
 *
 *   * `classify()` keeps the rule **an unanswered question never triggers** —
 *     correct for a report, which must not claim a category fired on an answer
 *     nobody gave.
 *   * This keeps the opposite rule, **an unanswered question runs the
 *     assessment** — correct for a screen, where the cost of being wrong in
 *     one direction is about a dollar and in the other is a change that
 *     skipped review.
 *
 * Both rules are right. Putting them in one function is what would be wrong.
 *
 * ## Why "no" is so hard to earn
 *
 * Only `no` closes the gate, so `no` is the answer that has to be defended.
 * The screening will only write one from a register lookup — the organisation's
 * technology stack naming every product the design uses and recording each as
 * approved — or from a design that described itself fully and did not mention
 * the thing asked about. A model reading prose may answer `yes` and may answer
 * `unknown`; it may never answer `no`. See Workers/aidp/screening.py.
 */

/** The four questions, in the order a reviewer reads them. */
export const GATE_QUESTIONS = [
  "newTechnology",
  "decommission",
  "newStandard",
  "newLicence",
] as const;

export type GateQuestion = (typeof GATE_QUESTIONS)[number];

/**
 * What a screening may answer.
 *
 * Three values, not a boolean, and the third is the one that matters. A design
 * that does not mention retiring anything is not a design that retires
 * nothing; it is a design that did not say. Collapsing that into `false` is
 * how a submission quietly skips a reviewer.
 */
export const ANSWERS = ["yes", "no", "unknown"] as const;

export type Answer = (typeof ANSWERS)[number];

export type ScreenedAnswers = Record<GateQuestion, Answer>;

export const QUESTION_META: Record<
  GateQuestion,
  {
    /** How the question is put, word for word, wherever it is shown. */
    label: string;
    /** What a "yes" would mean, for the audit line. */
    yes: string;
    /** What has to be true before a "no" may be written. */
    earnsNo: string;
  }
> = {
  newTechnology: {
    label: "A new application or technology is introduced",
    yes: "the design names a technology the organisation has not approved for new work",
    earnsNo:
      "every technology the design names is recorded Adopt in the organisation's " +
      "technology stack, and none is unrecognised",
  },
  decommission: {
    label: "An application is decommissioned or replaced",
    yes: "the design states outright that something is being retired, replaced or migrated off",
    earnsNo: "the designs described themselves fully and none of them mentions retiring anything",
  },
  newStandard: {
    label: "A new standard is introduced",
    yes:
      "the design names a technology the stack has never recorded, or states that it " +
      "proposes a pattern the organisation does not yet have",
    earnsNo:
      "every technology the design names is already in the stack, and the designs " +
      "described themselves fully without proposing a new pattern",
  },
  newLicence: {
    label: "A new software licence is required",
    yes: "the design names a product the organisation does not already run",
    earnsNo:
      "every technology the design names is recorded Adopt, so the organisation " +
      "already licenses it",
  },
};

export function readAnswer(value: unknown): Answer {
  return (ANSWERS as readonly string[]).includes(String(value))
    ? (value as Answer)
    : "unknown";
}

/**
 * The four answers out of whatever was stored.
 *
 * A key that is missing, misspelled or holds something that is not an answer
 * reads as `unknown` — never as `no`. A screening row written by an older
 * build, or half-written by one that crashed, therefore runs the assessment.
 */
export function readAnswers(value: unknown): ScreenedAnswers {
  const stored = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return Object.fromEntries(
    GATE_QUESTIONS.map((question) => [question, readAnswer(stored[question])]),
  ) as ScreenedAnswers;
}

/** Every question unanswered: what a screening that never ran amounts to. */
export function unanswered(): ScreenedAnswers {
  return Object.fromEntries(
    GATE_QUESTIONS.map((question) => [question, "unknown" as Answer]),
  ) as ScreenedAnswers;
}

/**
 * The requestor's own answers laid over the screening's.
 *
 * **Only a stated "yes" counts.** The wizard stores these as
 * `Boolean @default(false)`, so a `false` means "no" and "never asked" with
 * the same bit, and there is no way here to tell which. Reading one as `no`
 * would let an untouched draft close the gate on four questions nobody saw.
 *
 * A `true` has no such ambiguity: a person ticked a box. It wins over anything
 * the screening read, including a register lookup, because a requestor who
 * says their change brings in a new technology knows something the stack does
 * not record yet.
 *
 * Which is to say the overlay can only ever make the gate stricter. That is
 * the whole of its safety.
 */
export function withStated(
  screened: ScreenedAnswers,
  stated: Partial<Record<GateQuestion, boolean | null | undefined>>,
): ScreenedAnswers {
  const out = { ...screened };
  for (const question of GATE_QUESTIONS) {
    if (stated[question] === true) out[question] = "yes";
  }
  return out;
}

/** "assess" — run the full compliance check. "pass" — it is not needed. */
export type GateDecision = "assess" | "pass";

/** One thing that made the decision what it is. */
export type GateReason = {
  /** A question, or "cost" for the threshold test. */
  subject: GateQuestion | "cost";
  /** What it said, as a person reads it back. */
  actual: string;
  /** Whether this alone requires the assessment. */
  requiresAssessment: boolean;
  /** The sentence for the audit record. */
  text: string;
};

export type Gate = {
  decision: GateDecision;
  /** Every subject, whether or not it forced the decision — the same "checked
   *  and triggered" record `classify()` keeps, and for the same reason: "it
   *  ran on cost alone" and "it ran on four counts" are different
   *  conversations at a review board. */
  reasons: GateReason[];
  /** The subjects that forced it, for a one-line summary. */
  forcing: GateReason[];
  /** The threshold as it stood, so the record keeps explaining itself after an
   *  administrator has moved it. Null when none is configured. */
  threshold: number | null;
  /** The cost as it stood. Null when nobody gave one. */
  estimatedCost: number | null;
};

export type GateInput = {
  /** The cost the requestor typed. Null when they have not. */
  estimatedCost?: number | null;
  /** The organisation's governance threshold. Null when it is unconfigured,
   *  which is not the same as zero. */
  threshold?: number | null;
};

/**
 * Prisma's `Decimal` arrives as an object, and a form field arrives as a
 * string. Both go through their string form rather than a cast, exactly as
 * `evaluate.ts` does it.
 */
function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "boolean") return null;
  const parsed = Number(typeof value === "object" ? String(value) : value);
  return Number.isFinite(parsed) ? parsed : null;
}

function money(value: number): string {
  return value.toLocaleString("en-GB");
}

/**
 * The whole screen.
 *
 * Every subject is evaluated, not just enough of them to decide, so the record
 * says how many things required the assessment rather than only that something
 * did.
 */
export function gate(answers: ScreenedAnswers, input: GateInput = {}): Gate {
  const threshold = toNumber(input.threshold);
  const estimatedCost = toNumber(input.estimatedCost);

  const reasons: GateReason[] = GATE_QUESTIONS.map((question) => {
    const answer = answers[question];
    const meta = QUESTION_META[question];
    const requiresAssessment = answer !== "no";
    const text =
      answer === "yes"
        ? `${meta.label}: yes — ${meta.yes}.`
        : answer === "no"
          ? `${meta.label}: no — ${meta.earnsNo}.`
          : `${meta.label}: not established. The designs do not settle it, so it is not a no.`;
    return { subject: question, actual: answer, requiresAssessment, text };
  });

  // The cost, under the rule `evaluate.ts` states and this one keeps: a cost
  // nobody gave is not a cost below the threshold. The difference is what
  // follows from it — there, an unanswered question cannot trigger a category;
  // here, it cannot close the gate.
  if (threshold === null) {
    reasons.push({
      subject: "cost",
      actual: estimatedCost === null ? "not answered" : money(estimatedCost),
      requiresAssessment: true,
      text:
        "No cost threshold is configured, so no cost can be shown to be below it. " +
        "Until an administrator sets one, every submission is assessed.",
    });
  } else if (estimatedCost === null) {
    reasons.push({
      subject: "cost",
      actual: "not answered",
      requiresAssessment: true,
      text: `No estimated cost was given, so it cannot be shown to be below ${money(threshold)}.`,
    });
  } else {
    const over = estimatedCost >= threshold;
    reasons.push({
      subject: "cost",
      actual: money(estimatedCost),
      requiresAssessment: over,
      text: over
        ? `The estimated cost of ${money(estimatedCost)} is at or above the threshold of ${money(threshold)}.`
        : `The estimated cost of ${money(estimatedCost)} is below the threshold of ${money(threshold)}.`,
    });
  }

  const forcing = reasons.filter((reason) => reason.requiresAssessment);

  return {
    decision: forcing.length > 0 ? "assess" : "pass",
    reasons,
    forcing,
    threshold,
    estimatedCost,
  };
}

/** The decision in one sentence, for a screen or a notification. */
export function gateSummary(result: Gate): string {
  if (result.decision === "pass") {
    return (
      "Architecture assessment passed without a full check: all four screening " +
      "questions are no and the estimated cost is below the governance threshold."
    );
  }
  const count = result.forcing.length;
  return `A full architecture assessment is required, on ${count} ${
    count === 1 ? "count" : "counts"
  }: ${result.forcing.map((reason) => reason.text).join(" ")}`;
}
