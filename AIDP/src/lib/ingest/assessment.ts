import { prisma } from "@/lib/prisma";
import { requireMembership } from "./org";
import { describeJob, JOB_SELECT } from "./pipeline";
import {
  effectiveFinding,
  emptyCounts,
  VERDICTS,
  type Verdict,
  type VerdictCounts,
} from "./verdicts";

// Re-exported so server callers have one import for the whole area; client
// components must import from ./verdicts directly, since this file reaches
// Prisma.
export { VERDICTS, VERDICT_META, readEvidence } from "./verdicts";
export type { Verdict, VerdictCounts, EvidenceItem } from "./verdicts";

/**
 * Frameworks, runs and findings.
 *
 * A framework is the set of reference documents an assessment measures against.
 * Runs pin the version they used, because a finding that says "breaches §3.2"
 * stops meaning anything once §3.2 has been rewritten — and these documents are
 * going to be rewritten, since three of the four the client sent are unfilled
 * templates.
 */

export type FrameworkSummary = {
  id: string;
  name: string;
  version: number;
  documentCount: number;
  clauseCount: number;
  /**
   * Live clauses in this framework an administrator has suspended.
   *
   * Carried because `clauseCount === 0` has two meanings and they need
   * different answers: a library nobody has filled in yet, and a library whose
   * every rule has been set aside. Only the first is a customer who needs
   * standards proposed to them — telling somebody who has a library and
   * switched it off that they have none would be the engine arguing with the
   * customer about their own standards. See `libraryState`.
   */
  suspendedCount: number;
  /**
   * Standards in the library this framework does NOT measure against, and why.
   *
   * Carried so a screen can say so. A framework silently skipping half the
   * library is the difference between "the engine is broken" and "two of your
   * standards have not finished parsing", and only one of those is actionable.
   */
  excluded: { id: string; title: string; reason: "processing" | "failed" | "no-clauses" }[];
};

/**
 * The framework to assess against, creating or versioning it as needed.
 *
 * A new version is cut whenever the set of indexed reference documents changes,
 * rather than mutating the existing one. That keeps every past run
 * interpretable: its findings still refer to the framework as it stood when it
 * ran.
 */
export async function resolveFramework(organisationId: string): Promise<FrameworkSummary> {
  const ready = await prisma.document.findMany({
    where: { organisationId, role: "reference", status: "ready" },
    select: { id: true, title: true },
    orderBy: { title: "asc" },
  });

  /**
   * The standards in the library that this framework will NOT measure against,
   * and why.
   *
   * A framework is built from reference documents that reached `ready`.
   * Everything else — still parsing, failed, or parsed into no clauses at all —
   * was dropped here silently, and nothing downstream could tell. So somebody
   * who had uploaded four standards and watched one of them fail was assessed
   * against the other three, or against one, and the only clue was a clause
   * count that looked too low. That is indistinguishable from the engine being
   * broken, which is exactly how it was read.
   *
   * Reported rather than fixed: a standard that failed to parse genuinely
   * cannot be assessed against, and blocking the run over it would be worse
   * than running what is ready and saying what is not.
   */
  const excluded = await prisma.document.findMany({
    where: {
      organisationId,
      role: "reference",
      OR: [
        { status: { not: "ready" } },
        // Ready, but contributes nothing: the parse found no rules in it, so
        // the document looks healthy in the library and measures nothing.
        // Clauses hang off sections, so this asks whether any section of it
        // holds one.
        { sections: { none: { clauses: { some: {} } } } },
      ],
    },
    select: { id: true, title: true, status: true },
    orderBy: { title: "asc" },
  });

  // Not a superseded one. A version whose standards have been removed from the
  // library cannot be assessed against again, and its membership rows no longer
  // describe what it covered — see `supersedeFrameworksFor`.
  const latest = await prisma.framework.findFirst({
    where: { organisationId, isBaseline: false, supersededAt: null },
    orderBy: { version: "desc" },
    include: { documents: { select: { documentId: true } } },
  });

  const wanted = ready.map((d) => d.id).sort();
  const current = (latest?.documents ?? []).map((d) => d.documentId).sort();
  const unchanged =
    latest && wanted.length === current.length && wanted.every((id, i) => id === current[i]);

  // Counted over every version ever cut, superseded ones included: they keep
  // their number, the unique constraint still holds them, and a retired v1
  // must not be followed by a second v1.
  const highest = unchanged
    ? null
    : await prisma.framework.findFirst({
        where: { organisationId, isBaseline: false },
        orderBy: { version: "desc" },
        select: { version: true },
      });

  const framework =
    unchanged && latest
      ? latest
      : await prisma.framework.create({
          data: {
            organisationId,
            name: "Standards",
            version: (highest?.version ?? 0) + 1,
            documents: {
              create: ready.map((doc, index) => ({ documentId: doc.id, sortOrder: index })),
            },
          },
          include: { documents: { select: { documentId: true } } },
        });

  const [clauseCount, suspendedCount] = await Promise.all([
    countClauses(framework.id),
    countSuspendedClauses(framework.id),
  ]);
  const readyIds = new Set(ready.map((d) => d.id));
  return {
    id: framework.id,
    name: framework.name,
    version: framework.version,
    documentCount: framework.documents.length,
    clauseCount,
    suspendedCount,
    excluded: excluded.map((doc) => ({
      id: doc.id,
      title: doc.title,
      // A document that is ready and still in this list is one the parse found
      // no rules in — the case that looks healthiest and measures least.
      reason:
        doc.status === "failed"
          ? ("failed" as const)
          : readyIds.has(doc.id)
            ? ("no-clauses" as const)
            : ("processing" as const),
    })),
  };
}

/**
 * Retire every framework version that counted this document as one of its own.
 *
 * Called when a reference document is removed from the library. The membership
 * rows cascade away with it, so a version that covered five standards would
 * silently come to describe four and still carry the same id — the runs pinned
 * to it say they measured against five. Marking it superseded leaves it
 * readable and stops it being reused, and the next assessment cuts a fresh
 * version from what is actually in the library.
 *
 * Returns how many versions were retired, which is zero for a document no
 * assessment ever measured against.
 */
export async function supersedeFrameworksFor(documentId: string): Promise<number> {
  const members = await prisma.frameworkDocument.findMany({
    where: { documentId },
    select: { frameworkId: true },
  });
  if (members.length === 0) return 0;
  const done = await prisma.framework.updateMany({
    where: { id: { in: members.map((m) => m.frameworkId) }, supersededAt: null },
    data: { supersededAt: new Date() },
  });
  return done.count;
}

/**
 * What a run is measuring against, in one phrase.
 *
 * Shared by the design and project paths so they cannot word it differently,
 * and written to make a thin framework obvious rather than grammatical. The
 * screen that prompted this read "Assessing 2 designs against 1 clauses from
 * Standards v3" — a plural that gave the sentence away as generated, and a
 * number nobody could act on because nothing said how many standards those
 * clauses came from. A reviewer seeing "1 clause from 3 standards" knows
 * immediately that something is wrong with the standards, which is the whole
 * job of the line.
 */
export function describeScope(framework: FrameworkSummary): string {
  const clauses = `${framework.clauseCount} clause${framework.clauseCount === 1 ? "" : "s"}`;
  const from =
    framework.documentCount === 1
      ? "1 standard"
      : `${framework.documentCount} standards`;
  const scope = `${clauses} from ${from} (${framework.name} v${framework.version})`;

  // What is missing, named. A reader who uploaded four standards and is being
  // measured against one needs to know which three are not in it, and that the
  // reason is in their library rather than in the engine.
  if (framework.excluded.length === 0) return scope;
  const titles = framework.excluded
    .slice(0, 3)
    .map((doc) => {
      const why =
        doc.reason === "failed"
          ? "failed to parse"
          : doc.reason === "no-clauses"
            ? "no rules found in it"
            : "still processing";
      return `${doc.title} (${why})`;
    })
    .join(", ");
  const more = framework.excluded.length > 3 ? `, and ${framework.excluded.length - 3} more` : "";
  return `${scope}. Not measured against: ${titles}${more}.`;
}

/**
 * The clauses this framework will actually be judged against.
 *
 * Both filters mirror `_framework_clauses` in Workers/aidp/stages/analyse.py,
 * and they have to: this one number decides whether the assess button is
 * offered, what total the progress bar counts up to, and how many findings a
 * project run expects. Where it disagrees with the worker, the worker wins and
 * the customer is told something untrue on the way there.
 */
export async function countClauses(frameworkId: string): Promise<number> {
  return prisma.clause.count({
    where: {
      // The live version only, to match what the worker will actually judge —
      // see `_framework_clauses`. Counting superseded clauses here would put a
      // `totalClauses` on the run that the progress bar could never reach.
      supersededById: null,
      // And only what is still in force. `Clause.status` says it outright — a
      // suspended clause "is not judged, does not reach a report and does not
      // count toward a run's clause total" — and this count was the one place
      // that did not honour it.
      //
      // Two failures came out of that. An organisation that had suspended every
      // clause passed the empty-library gate, had a run created and queued, and
      // the worker then failed it with "The framework contains no clauses.
      // Ingest a reference document first." — untrue, since the document is
      // there and its rules are merely switched off — which also dropped the
      // request into "failed" rather than leaving it in "ready". Short of that,
      // every run with any clause suspended aimed its progress bar at a total
      // it could never reach, which is the bug the comment above this one
      // describes being fixed for superseded clauses.
      //
      // Written as a negation rather than `status: "active"` for the reason
      // `readClauseStatus` gives: only an explicit suspension takes a clause out
      // of scope, so an unexpected value is still judged. Matching on "active"
      // would silently stop measuring against every clause whose status held
      // anything else, and that is the direction that loses a breach.
      NOT: { status: "suspended" },
      section: {
        document: { frameworks: { some: { frameworkId } } },
      },
    },
  });
}

/**
 * The live clauses in this framework that have been suspended.
 *
 * The other half of the count above, and asked for one purpose only: telling
 * the two empty libraries apart. Matched on the exact value rather than through
 * `readClauseStatus`, because this is the count that has to be *sure* a
 * suspension is what it is looking at — an unrecognised status is judged, so it
 * is not suspended, and reporting it here would misread a typo as a decision.
 */
export async function countSuspendedClauses(frameworkId: string): Promise<number> {
  return prisma.clause.count({
    where: {
      supersededById: null,
      status: "suspended",
      section: {
        document: { frameworks: { some: { frameworkId } } },
      },
    },
  });
}

/**
 * Whether this framework can be assessed against, and if not, which kind of
 * nothing it holds.
 *
 * Three places ask the question — a design's assess button, a project's, and a
 * request's — and all three asked it as `clauseCount === 0` with the same
 * sentence written out beside them. One sentence standing for two different
 * situations, copied three times, is how the wrong one gets fixed in two places
 * and left in the third.
 *
 *   "ready"         — there is something in force to measure against.
 *   "empty"         — no standard has been indexed at all. The customer has no
 *                     library, which is a different problem from a failed
 *                     assessment and gets a different answer; see the proposal
 *                     path in Workers/aidp/stages/analyse.py.
 *   "all-suspended" — the library is there and every clause in it has been set
 *                     aside. Nothing to measure against, but nothing to propose
 *                     either: the customer has already said what they require.
 */
export type LibraryState = "ready" | "empty" | "all-suspended";

export function libraryState(framework: FrameworkSummary): LibraryState {
  if (framework.clauseCount > 0) return "ready";
  return framework.suspendedCount > 0 ? "all-suspended" : "empty";
}

/** Said wherever an assessment is refused for a library that is switched off. */
export const ALL_SUSPENDED_MESSAGE =
  "Every clause in your standards library is suspended, so there is nothing in force to " +
  "measure against. Reinstate at least one from the library, or remove the standard.";

/** Said wherever an assessment is refused for a library nobody has filled in. */
export const EMPTY_LIBRARY_MESSAGE =
  "There are no reference standards indexed yet, so there is nothing to measure against.";

/**
 * Where to find a run's analyse job.
 *
 * A design run's jobs are its document's. A project run's have no document at
 * all — they are about every design in the project — and are identified by the
 * run id on their payload. Scoping one by `documentId: null` would match every
 * project's jobs in the workspace at once, which is why this is a function and
 * not a spread-in object.
 */
export function runJobWhere(run: { id: string; documentId: string | null }) {
  return run.documentId
    ? { documentId: run.documentId, stage: "analyse" }
    : { stage: "analyse", payload: { path: ["runId"], equals: run.id } };
}

export async function latestRun(userId: string, documentId: string) {
  const document = await prisma.document.findUnique({
    where: { id: documentId },
    select: { organisationId: true },
  });
  if (!document) return null;
  await requireMembership(userId, document.organisationId);

  const run = await prisma.assessmentRun.findFirst({
    where: { documentId },
    orderBy: { startedAt: "desc" },
    include: {
      framework: { select: { name: true, version: true } },
      _count: { select: { findings: true } },
    },
  });
  if (!run) return null;

  const live = run.state === "queued" || run.state === "running";
  // The job says what the run row cannot: whether a worker has picked it up,
  // what it is doing before the first clause, and whether it is waiting to retry
  // or was dropped by a worker that died. A run's job is created with it, and
  // "Compare both" carries the next run on the same job, so a live run's job is
  // the document's newest analyse job.
  const row = live
    ? await prisma.job.findFirst({
        where: { documentId, stage: "analyse" },
        orderBy: { createdAt: "desc" },
        select: JOB_SELECT,
      })
    : null;

  // A run that says it is waiting, with no job for a worker to take, is not
  // waiting for anything. Its job was removed — re-processing a document used to
  // clear every job, analyse included — and nothing will ever start it, while
  // the page disabled every way of starting another.
  const orphaned = live && !(row && (row.state === "queued" || row.state === "leased"));
  return { ...run, orphaned, job: row && !orphaned ? describeJob(row) : null };
}

/**
 * The run's scorecard, counted on what each finding says *now*.
 *
 * Not a `groupBy` on the verdict column any more, and the reason is the whole
 * point of the editor: a reviewer who corrects `contradicts` to `covered` is
 * telling the report the design does not breach that clause, and a strip that
 * kept counting the engine's answer would go on saying it does. The column
 * cannot answer this on its own, because the correction lives beside it.
 *
 * So the rows come back and `effectiveFinding` resolves each one. A run is a
 * hundred-odd findings of two short columns; the grouping was never the
 * expensive part of drawing this screen.
 */
export async function verdictCounts(runId: string): Promise<VerdictCounts> {
  const rows = await prisma.finding.findMany({
    where: { runId },
    select: { verdict: true, reviewerVerdict: true },
  });
  const counts = emptyCounts();
  for (const row of rows) {
    // Counted only where the verdict is one this build has a column for, which
    // is what the `groupBy` this replaced did. A verdict from a newer engine
    // has nowhere to go in a fixed-shape tally, and inventing a home for it
    // would put it under a heading it does not belong to.
    const { verdict } = effectiveFinding(row);
    if ((VERDICTS as readonly string[]).includes(verdict)) counts[verdict as Verdict] += 1;
  }
  return counts;
}

/**
 * Findings for a run, worst first.
 *
 * Ordered by verdict severity rather than by clause number: someone opening
 * this wants the contradictions and gaps, not §1.1 Purpose. Within a verdict,
 * the model's own confidence breaks the tie.
 */
export async function listFindings(userId: string, runId: string) {
  const run = await prisma.assessmentRun.findUnique({
    where: { id: runId },
    select: { organisationId: true },
  });
  if (!run) return [];
  await requireMembership(userId, run.organisationId);

  const findings = await prisma.finding.findMany({
    where: { runId },
    include: { document: { select: { title: true } } },
  });
  const rank = new Map(VERDICTS.map((v, i) => [v as string, i]));
  return findings.sort(
    (a, b) =>
      (rank.get(a.verdict) ?? 99) - (rank.get(b.verdict) ?? 99) ||
      b.confidence - a.confidence,
  );
}

