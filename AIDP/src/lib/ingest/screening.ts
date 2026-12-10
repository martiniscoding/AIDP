import { prisma } from "@/lib/prisma";
import type { Access } from "@/lib/access/gate";
import {
  GATE_QUESTIONS,
  gate,
  readAnswers,
  unanswered,
  withStated,
  type Answer,
  type Gate,
  type GateQuestion,
  type ScreenedAnswers,
} from "@/lib/significance/gate";
import { readConditions } from "@/lib/significance/evaluate";

/**
 * What the designs were read to say about the four screening questions, and
 * what follows from it.
 *
 * The worker writes the row — see Workers/aidp/screening.py, which is where
 * the answers are actually worked out. This is the reading end: it fetches
 * one, lays the requestor's own answers over it, finds the organisation's cost
 * threshold, and hands the lot to the pure function in
 * `@/lib/significance/gate`.
 *
 * ## A missing screening is not a passing one
 *
 * Every path here that cannot produce answers produces four `unknown`s, and
 * `gate()` runs the assessment on any one of those. A request filed before
 * this feature existed, one whose worker crashed, one whose organisation has
 * uploaded no technology stack — all of them get the full check. There is no
 * arrangement of missing data that lets a submission through.
 */

/** One answer as a reader meets it, with the words behind it. */
export type ScreeningEvidence = {
  question: GateQuestion;
  answer: Answer;
  /** "stack" — a register lookup. "reading" — a checked quote from a design.
   *  "silence" — a design that described itself and did not mention it.
   *  "none" — nothing could be established. */
  source: "stack" | "reading" | "silence" | "none";
  text: string;
  /** The technologies the answer turned on, when it turned on any. */
  technologies: string[];
  /** Where it was read, for an answer that came from a design. */
  documentId?: string;
  documentTitle?: string;
  section?: string;
  page?: number | null;
  quote?: string;
};

export type ScreeningView = {
  /** "screening" | "ready" | "failed" */
  state: string;
  answers: ScreenedAnswers;
  evidence: ScreeningEvidence[];
  /** Whether the designs described themselves fully enough that their silence
   *  is evidence. */
  described: boolean;
  /** The descriptive fields they never stated — the sentence a requestor is
   *  shown to explain why a full assessment is coming. */
  undescribed: string[];
  /** How many rows the technology stack had. Zero means no register was
   *  behind any of this, which is worth saying on a screen. */
  stackRowCount: number;
  stackDocumentId: string | null;
  readDocumentIds: string[];
  error: string | null;
  screenedAt: Date;
};

const SOURCES = ["stack", "reading", "silence", "none"] as const;

function readSource(value: unknown): ScreeningEvidence["source"] {
  return (SOURCES as readonly string[]).includes(String(value))
    ? (value as ScreeningEvidence["source"])
    : "none";
}

function readEvidence(value: unknown): ScreeningEvidence[] {
  if (!Array.isArray(value)) return [];
  const out: ScreeningEvidence[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const question = String(row["question"] ?? "");
    if (!(GATE_QUESTIONS as readonly string[]).includes(question)) continue;
    const answers = readAnswers({ [question]: row["answer"] });
    out.push({
      question: question as GateQuestion,
      answer: answers[question as GateQuestion],
      source: readSource(row["source"]),
      text: String(row["text"] ?? ""),
      technologies: Array.isArray(row["technologies"])
        ? row["technologies"].map((name) => String(name))
        : [],
      ...(row["documentId"] ? { documentId: String(row["documentId"]) } : {}),
      ...(row["documentTitle"] ? { documentTitle: String(row["documentTitle"]) } : {}),
      ...(row["section"] ? { section: String(row["section"]) } : {}),
      ...(row["page"] === null || row["page"] === undefined
        ? {}
        : { page: Number(row["page"]) }),
      ...(row["quote"] ? { quote: String(row["quote"]) } : {}),
    });
  }
  return out;
}

/** The screening for one request, or null when none has been made. */
export async function screeningForRequest(
  access: Access,
  requestId: string,
): Promise<ScreeningView | null> {
  const row = await prisma.requestScreening.findFirst({
    where: { requestId, organisationId: access.organisation.id },
    select: {
      state: true,
      answers: true,
      evidence: true,
      described: true,
      undescribed: true,
      stackRowCount: true,
      stackDocumentId: true,
      readDocumentIds: true,
      error: true,
      updatedAt: true,
    },
  });
  if (!row) return null;
  return {
    state: row.state,
    answers: readAnswers(row.answers),
    evidence: readEvidence(row.evidence),
    described: row.described,
    undescribed: row.undescribed,
    stackRowCount: row.stackRowCount,
    stackDocumentId: row.stackDocumentId,
    readDocumentIds: row.readDocumentIds,
    error: row.error,
    screenedAt: row.updatedAt,
  };
}

/**
 * The organisation's configured cost threshold, or null when it has none.
 *
 * Read from the criteria table rather than from `criteria.ts`, because the
 * constant there is seed data and this is policy: an administrator who has
 * moved the threshold has moved it here. Null when the category is inactive,
 * missing, or still carries no `at_least` on the cost — and null means every
 * submission is assessed, which is the right behaviour for a governance
 * threshold nobody has set.
 */
export async function costThreshold(access: Access): Promise<number | null> {
  const criterion = await prisma.significanceCriterion.findFirst({
    where: { organisationId: access.organisation.id, category: "cost_impact", active: true },
    select: { conditions: true },
  });
  if (!criterion) return null;
  for (const condition of readConditions(criterion.conditions)) {
    if (condition.field !== "estimatedCost" || condition.operator !== "at_least") continue;
    const value = Number(condition.value);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

export type GateView = {
  result: Gate;
  /** The screening the answers came from, or null when none has been made. */
  screening: ScreeningView | null;
  /** The answers as they stood before the requestor's own were laid over
   *  them — so a screen can show that a person overrode the machine. */
  screened: ScreenedAnswers;
};

/**
 * Whether this request needs a compliance assessment.
 *
 * Combines three things, and the order is deliberate: what the designs were
 * read to say, then what the requestor stated — a stated "yes" wins, a stated
 * "no" is ignored, for the reason `withStated` gives — then the cost against
 * the organisation's threshold.
 */
export async function gateForRequest(
  access: Access,
  requestId: string,
): Promise<GateView | null> {
  const request = await prisma.architectureRequest.findFirst({
    where: { id: requestId, organisationId: access.organisation.id },
    select: {
      estimatedCost: true,
      newTechnologyComponent: true,
      replacesTechnologyComponent: true,
      applicationDecommissioned: true,
      newApplicationStandard: true,
      newLicenceRequired: true,
    },
  });
  if (!request) return null;

  const [screening, threshold] = await Promise.all([
    screeningForRequest(access, requestId),
    costThreshold(access),
  ]);

  const screened = screening ? screening.answers : unanswered();

  // Two columns answer the decommission question — one about a technology
  // component being replaced, one about an application being retired — and
  // either being ticked is a yes.
  const answers = withStated(screened, {
    newTechnology: request.newTechnologyComponent,
    decommission: request.replacesTechnologyComponent || request.applicationDecommissioned,
    newStandard: request.newApplicationStandard,
    newLicence: request.newLicenceRequired,
  });

  return {
    result: gate(answers, {
      estimatedCost: request.estimatedCost === null ? null : Number(request.estimatedCost),
      threshold,
    }),
    screening,
    screened,
  };
}
