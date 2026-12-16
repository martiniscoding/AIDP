import type { Metadata } from "next";
import Link from "next/link";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { ArrowLeft, FileStack } from "lucide-react";
import { auth } from "@/lib/auth";
import { readCoverage } from "@/lib/ingest/coverage";
import { readRootCauses } from "@/lib/ingest/root-causes";
import { readAdvice } from "@/lib/ingest/advice";
import { readLifecycle } from "@/lib/ingest/lifecycle";
import { buildRisk } from "@/lib/ingest/risk";
import { RiskPanel } from "../../../requests/[id]/report/RiskPanel";
import { listFindings, verdictCounts } from "@/lib/ingest/assessment";
import { historiesForRun } from "@/lib/ingest/finding-edits";
import { effectiveFinding } from "@/lib/ingest/verdicts";
import {
  emptyCounts,
  readEvidence,
  readObligation,
  withoutExtractIds,
  type VerdictCounts,
} from "@/lib/ingest/verdicts";
import {
  orderEvidence,
  tablesForEvidence,
  tablesForStatements,
  tablesForGaps,
  withTables,
} from "@/lib/ingest/evidence-tables";
import { readAppliedDecisions } from "@/lib/ingest/decision-effects";
import { countActive, promotedFrom } from "@/lib/ingest/decisions";
import { draftView, draftsForRun, requirementsForClauses } from "@/lib/ingest/standards";
import { historyForRun } from "@/lib/ingest/outcomes";
import { requireWorkspace } from "@/lib/access/gate";
import { canDecideSubmissions } from "@/lib/access/roles";
import { assessableDesigns, getProject, latestProjectRun } from "@/lib/ingest/projects";
import { Assessment, type FindingView, type RunView } from "../../../documents/[id]/Assessment";
import { Decide, type OutcomeView } from "../../../documents/[id]/Decide";
import { PageHeader } from "@/components/ui/PageHeader";

export const dynamic = "force-dynamic";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const access = await requireWorkspace();
  const project = await getProject(access.organisation.id, (await params).id);
  return { title: project ? `${project.name} — assessment` : "Assessment" };
}

/**
 * The project, assessed as one piece of work.
 *
 * A solution is described across several documents, and judged one at a time
 * the answers in the second were reported as gaps in the first. This is the
 * same report a design gets, over every design in the project at once: one
 * verdict per clause, and every quote naming the design it came from.
 */
export default async function ProjectAssessmentPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) redirect("/sign-in");

  const access = await requireWorkspace();
  const { id } = await params;

  const project = await getProject(access.organisation.id, id);
  if (!project) notFound();

  const run = await latestProjectRun(access.organisation.id, id);
  const designs = await assessableDesigns(access.organisation.id, id);
  const ready = designs.filter((design) => design.status === "ready");

  // A clause the designs say nothing about is not reported as a finding; the
  // reverse question — the parts no clause governs — is run.coverage.
  const findings = run
    ? (await listFindings(session.user.id, run.id)).filter((f) => f.verdict !== "absent")
    : [];
  const counts: VerdictCounts = run ? await verdictCounts(run.id) : emptyCounts();
  const histories = run ? await historiesForRun(run.id) : {};
  const promoted = await promotedFrom(
    access.organisation.id,
    findings.map((f) => f.id),
  );
  const drafts = run ? await draftsForRun(run.id) : new Map();

  // A coverage gap quotes the design to prove the gap is real. Where the design
  // put that proof in a table, the quote is assembled from the section's lines
  // and arrives as one run-on paragraph. Recognised rather than followed: a gap
  // carries its heading path, not the table's id — see `quoteIsTable`.
  const coverageTables = await tablesForGaps(
    ready.map((design) => design.id),
    readCoverage(run?.coverage ?? null)?.gaps ?? [],
  );

  const runView: RunView = run
    ? {
        id: run.id,
        state: run.state,
        purpose: run.purpose,
        totalClauses: run.totalClauses,
        completedClauses: run.completedClauses,
        frameworkName: run.framework.name,
        designCount: ready.length,
        frameworkVersion: run.framework.version,
        model: run.model,
        failureReason: run.failureReason,
        mode: run.mode,
        note: run.note,
        orphaned: run.orphaned,
        job: run.job,
        rootCauses: readRootCauses(run.rootCauses),
        coverage: readCoverage(run.coverage),
        coverageTables,
        advice: readAdvice(run.advice),
        lifecycle: readLifecycle(run.lifecycle),
      }
    : null;

  // A fifth of the evidence text in these reports is table cells printed as a
  // run-on line. The link back to the table is exact — a table chunk carries its
  // TableBlock id — so this reads it once for the whole page and the findings
  // show the table instead. Nothing is re-run: reports written months ago get
  // their tables back on the next load.
  const evidenceTables = await tablesForEvidence(
    findings.flatMap((f) => readEvidence(f.evidence).map((e) => e.chunkId)),
  );

  // The requirements behind each judged clause, which the finding itself does
  // not carry. One keyed query for the page. See requirementsForClauses.
  const clauseRequirements = await requirementsForClauses(findings.map((f) => f.clauseId));

  // And the grid a clause was written as, where it was written as one.
  const clauseTables = await tablesForStatements(
    findings.map((f) => ({ id: f.clauseId, statement: f.clauseStatement, ref: f.clauseRef })),
  );

  const findingViews: FindingView[] = findings.map((f) => {
    // Cleaned once: the reader sees this text, and so does the evidence
    // ordering that works out which designs it names.
    const rationale = withoutExtractIds(f.rationale);
    return {
      id: f.id,
      documentTitle: f.document?.title ?? null,
      clauseRef: f.clauseRef,
      clauseTitle: f.clauseTitle,
      clauseStatement: f.clauseStatement,
      clauseRequirements: clauseRequirements.get(f.clauseId) ?? [],
      clauseTable: clauseTables.get(f.clauseId) ?? null,
      verdict: f.verdict,
      confidence: f.confidence,
      rationale,
      obligation: readObligation(f.obligation),
      obligationSource: f.obligationSource,
      // How the readings of this clause voted. See `agreementOf`.
      readings: f.readings,
      agreed: f.agreed,
      dissent: f.dissent,
      evidence: orderEvidence(
        withTables(readEvidence(f.evidence), evidenceTables),
        rationale,
      ),
      reviewerState: f.reviewerState,
      reviewerVerdict: f.reviewerVerdict,
      reviewerNote: f.reviewerNote,
      reviewerObligation: f.reviewerObligation,
      reviewerSeverity: f.reviewerSeverity,
      reviewerRationale: f.reviewerRationale,
      editedByName: f.editedByName,
      history: histories[f.id] ?? [],
      appliedDecisions: readAppliedDecisions(f.appliedDecisions),
      promotedDecisionId: promoted.get(f.id)?.id ?? null,
      promotedScope: promoted.get(f.id)?.scope ?? null,
      draft: draftView(drafts.get(f.id)),
    };
  });

  // The organisation's rulings plus this project's own, which is what a run
  // from this page is actually judged with.
  const decisionsInForce = await countActive(access.organisation.id, project.id);
  const outcomes: OutcomeView[] =
    run && run.state === "complete"
      ? (await historyForRun(run.id)).map((o) => ({
          id: o.id,
          decision: o.decision,
          note: o.note,
          decidedByName: o.decidedByName,
          createdAt: o.createdAt.toISOString(),
          snapshot: o.snapshot,
        }))
      : [];
  const unreviewed = findings.filter((f) => f.reviewerState === "pending").length;
  // Counted on what each finding says now — a breach a reviewer has overturned
  // is not an open one, and the header saying otherwise would contradict the
  // register directly beneath it.
  const openFindings = findings.filter(
    (f) => effectiveFinding(f).verdict === "contradicts",
  ).length;

  return (
    <>
      <Link
        href={`/dashboard/projects/${project.id}`}
        className="mb-5 inline-flex items-center gap-1.5 text-[12.5px] text-ink/58 transition-colors hover:text-ink"
      >
        <ArrowLeft size={13} />
        {project.name}
      </Link>

      <div className="mb-7">
        <PageHeader
          className="mb-4"
          title={project.name}
          lede="Every design in this project, measured against the standards together."
        />

        {ready.length > 0 && (
          <ul className="mt-3.5 flex flex-wrap gap-2">
            {ready.map((design) => (
              <li key={design.id}>
                <Link
                  href={`/dashboard/documents/${design.id}`}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-card px-2.5 py-1.5 text-[12px] text-ink/78 transition-colors hover:border-royal/40 hover:text-ink"
                >
                  <FileStack size={12} className="text-ink/45" />
                  {design.title}
                </Link>
              </li>
            ))}
          </ul>
        )}

        {/* Said here as well as in the run's own note: somebody opening the
            report before the run finishes has no note to read yet. */}
        {designs.length > ready.length && (
          <p className="mt-3 text-[12px] text-warn">
            {designs.length - ready.length} design
            {designs.length - ready.length === 1 ? " is" : "s are"} still being processed and will
            not be included until you assess the project again.
          </p>
        )}
      </div>

      {/* Risk, along the five dimensions the brief names.
         *
         * Shown here as well as on an architecture request's report, because
         * none of it depends on there having been an intake form: it is built
         * from the findings, the suggestions and the support dates this run
         * already produced. A design uploaded straight into a project gets the
         * same view of where it is weak — it simply has no significance
         * classification beside it, which the report page says plainly rather
         * than leaving blank.
         */}
      {run && run.state === "complete" && (
        <div className="mb-5">
          <RiskPanel
            risk={buildRisk(
              findings.map((f) => ({
                clauseRef: f.clauseRef,
                verdict: f.verdict,
                obligation: f.obligation,
                reviewerVerdict: f.reviewerVerdict,
                reviewerObligation: f.reviewerObligation,
                reviewerSeverity: f.reviewerSeverity,
              })),
              readAdvice(run.advice),
              readLifecycle(run.lifecycle),
            )}
          />
        </div>
      )}

      <Assessment
        scope={{ kind: "project", projectId: project.id }}
        project={{ id: project.id, name: project.name }}
        run={runView}
        counts={counts}
        findings={findingViews}
        decisionsInForce={decisionsInForce}
      />

      {/* After the findings: the decision is the conclusion drawn from them, and
          offering it above the evidence invites one taken without reading any. */}
      {run && run.state === "complete" && (
        <Decide
          runId={run.id}
          history={outcomes}
          unreviewed={unreviewed}
          open={openFindings}
          mayDecide={canDecideSubmissions(access.organisation.role)}
        />
      )}
    </>
  );
}
