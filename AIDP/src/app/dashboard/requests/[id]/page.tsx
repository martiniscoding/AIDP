import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, CircleAlert, FileText, Gauge, ShieldAlert, ShieldCheck } from "lucide-react";
import { requireWorkspace } from "@/lib/access/gate";
import {
  CHECKING,
  DRAFT,
  FAILED,
  READY,
  STATE_LABEL,
  advanceChecking,
  advanceSubmitted,
  canEditRequest,
  diagramOf,
  getRequestDraft,
  unanswered,
  whatIsMissing,
} from "@/lib/ingest/requests";
import {
  activeAssignment,
  architectCandidates,
  assignmentHistory,
  isAssignable,
} from "@/lib/ingest/assignments";
import { canDecideSubmissions } from "@/lib/access/roles";
import { readingFor } from "@/lib/ingest/reading";
import { assessableDesigns } from "@/lib/ingest/projects";
import { resultsFor } from "@/lib/significance/record";
import { PageHeader } from "@/components/ui/PageHeader";
import { Pill, type PillTone } from "@/components/ui/Pill";
import { Stepper, requestStep } from "@/components/ui/Stepper";
import { IntakeWizard, type Draft } from "./IntakeWizard";
import { RequestDesigns } from "./RequestDesigns";
import { StartAssessing } from "./StartAssessing";
import { AssignmentPanel } from "./Assignment";

export const dynamic = "force-dynamic";

/**
 * What each state means to the person who filed it, rather than to the queue.
 *
 * The one-word label is not here: it is `STATE_LABEL` in requests.ts, because
 * an assignment email names the same states and two vocabularies for one thing
 * is how a screen and an inbox end up disagreeing. The sentence stays, because
 * it is written for somebody already looking at this page.
 */
const STATE_BLURB: Record<string, string> = {
  draft: "Not submitted yet. Nobody else is waiting on it.",
  submitted: "Its documents are being read. It can be assessed once they are in.",
  ready: "Everything in it has been read. Start the assessment when it is complete.",
  checking: "Being checked against your standards.",
  reported: "The review is done and the report is ready.",
  decided: "An outcome has been recorded.",
  failed: "It could not be carried further.",
};

/** Where each state sits on the one scale the whole product uses. */
const STATE_TONE: Record<string, PillTone> = {
  draft: "neutral",
  submitted: "info",
  ready: "info",
  checking: "info",
  reported: "ok",
  decided: "ok",
  failed: "warn",
};

/** A date input needs YYYY-MM-DD and nothing else. */
function asDateInput(value: Date | null): string {
  return value ? value.toISOString().slice(0, 10) : "";
}

export default async function RequestPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const access = await requireWorkspace();

  // A request in another customer is indistinguishable from one that does not
  // exist, for the same reason a document is — saying "forbidden" would confirm
  // it is real.
  const first = await getRequestDraft(access.organisation.id, id);
  if (!first) notFound();

  // The other place somebody waits for a report, and so the other place a ping
  // that never arrived has to be recoverable from. Scoped to this one document,
  // and skipped unless this request is actually waiting on one — see the note
  // on the list page for why a page does this at all.
  const stuck = first.state === "submitted" && first.documentId && !first.runId;
  // The same recovery at the far end: this is the screen somebody reloads
  // while they wait for a report, and the worker never writes this column.
  const landed = first.state === CHECKING && Boolean(first.runId);

  if (stuck) await advanceSubmitted({ documentId: first.documentId! });
  else if (landed) await advanceChecking({ requestId: first.id });

  const request =
    stuck || landed ? ((await getRequestDraft(access.organisation.id, id)) ?? first) : first;

  const editable = request.state === DRAFT || request.state === FAILED;
  const mayEdit = canEditRequest(access, request);

  const state = {
    label: STATE_LABEL[request.state] ?? request.state,
    blurb: STATE_BLURB[request.state] ?? "",
  };

  // What the requestor attached, which is every assessed document in the
  // project this request owns — except the one the request rendered for itself.
  // That one is not a design somebody chose to upload, it is the answers turned
  // into a document, and it already has its own link ("What was submitted").
  // Listing it as a design would invite somebody to wonder who added it.
  const attached = await assessableDesigns(access.organisation.id, request.projectId);
  const designs = attached
    .filter((design) => design.id !== request.documentId)
    .map((design) => ({
      id: design.id,
      title: design.title,
      status: design.status,
      chunks: design._count.chunks,
    }));

  // The server's own answer, not a copy of it. The wizard shows what this says
  // and the submit action enforces it; a second opinion in the browser would
  // eventually disagree with the one that matters.
  //
  // Read after the designs, because the diagram only counts while its file is
  // still one of them — see `diagramOf`. The submit action resolves it the same
  // way, so the screen and the refusal cannot disagree.
  const diagramId = diagramOf(request, designs.map((design) => design.id));
  const renderable = {
    ...request,
    estimatedCost: request.estimatedCost === null ? null : String(request.estimatedCost),
  };
  const missing = whatIsMissing({ ...renderable, diagramDocumentId: diagramId });

  // What the submission will go in without. With a diagram attached these stop
  // being the same list as `missing`, and the gap is worth printing: three of
  // the nine significance categories read Group C, and an unanswered question
  // never triggers one. See `unanswered`.
  const blank = diagramId ? unanswered(renderable) : [];

  // What the attached designs were read to say, if anybody has asked. Only
  // while the request can still take answers — a reading offered on a submitted
  // request would propose changes to the thing that was assessed.
  const reading = editable
    ? await readingFor(access.organisation.id, request.id, designs.map((design) => design.id))
    : null;

  // The brief's Step 2, which runs on submission. Null means it has not run —
  // a draft, or a check that could not be completed — and reads as "not yet"
  // rather than as "not significant", which are very different answers.
  const significance = request.significance;
  const criteria = significance ? await resultsFor(request.id) : [];
  const triggered = criteria.filter((result) => result.triggered);

  // Who is reviewing this, and everyone it has already sat with. Skipped on a
  // draft: nobody else is waiting on one, and the register would be empty on
  // every draft in the workspace. The candidate list leaves out whoever raised
  // it — `record()` would refuse their decision, so offering them is offering
  // a dead end.
  const routable = request.state !== DRAFT;
  const mayAssign = canDecideSubmissions(access.organisation.role);
  const [assignment, history, architects] = routable
    ? await Promise.all([
        activeAssignment(access.organisation.id, request.id),
        assignmentHistory(access.organisation.id, request.id),
        mayAssign
          ? architectCandidates(access.organisation.id, request.requestedById)
          : Promise.resolve([]),
      ])
    : [null, [], []];

  const draft: Draft = {
    id: request.id,
    reference: request.reference,
    title: request.title,
    summary: request.summary,
    team: request.team,
    plannedStart: asDateInput(request.plannedStart),
    problemStatement: request.problemStatement,
    solutionOverview: request.solutionOverview,
    technologies: request.technologies,
    newTechnologyComponent: request.newTechnologyComponent,
    newTechnologyComponentName: request.newTechnologyComponentName,
    replacesTechnologyComponent: request.replacesTechnologyComponent,
    replacedTechnologyComponentName: request.replacedTechnologyComponentName,
    integrationPoints: request.integrationPoints,
    authMechanism: request.authMechanism,
    dataStores: request.dataStores,
    dataClassification: request.dataClassification,
    newOrDuplicatedStorage: request.newOrDuplicatedStorage,
    hostingEnvironment: request.hostingEnvironment,
    estimatedCost: request.estimatedCost === null ? "" : String(request.estimatedCost),
    newLicenceRequired: request.newLicenceRequired,
    newLicenceVendor: request.newLicenceVendor,
    linesOfBusiness: request.linesOfBusiness,
    newBusinessCapability: request.newBusinessCapability,
    regulatoryImpact: request.regulatoryImpact,
    regulatoryImpactDetail: request.regulatoryImpactDetail,
    securityDomainChange: request.securityDomainChange,
    securityDomainChangeDetail: request.securityDomainChangeDetail,
    applicationDecommissioned: request.applicationDecommissioned,
    applicationDecommissionedName: request.applicationDecommissionedName,
    applicationCriticality: request.applicationCriticality,
    newApplicationStandard: request.newApplicationStandard,
    dataGovernanceEscalation: request.dataGovernanceEscalation,
    standardsChangeProposed: request.standardsChangeProposed,
    standardsChangeDetail: request.standardsChangeDetail,
  };

  return (
    <>
      <Link
        href="/dashboard/requests"
        className="mb-4 inline-flex items-center gap-1.5 text-[13px] text-ink/60 hover:text-ink"
      >
        <ArrowLeft size={14} aria-hidden="true" />
        Architecture requests
      </Link>

      <PageHeader
        eyebrow={request.reference}
        title={request.title || "Untitled request"}
        lede={state.blurb}
        action={
          <Pill
            tone={STATE_TONE[request.state] ?? "neutral"}
            icon={<Gauge size={12} aria-hidden="true" />}
          >
            {state.label}
          </Pill>
        }
      />

      {/* The five steps of the brief, and which one this request is on. It is
          repeated on the report screen for the same reason it is here: a
          person looking at one of them has no other way to see what already
          happened, or what is still owed. */}
      <Stepper
        current={requestStep(request.state)}
        note={
          request.state === "submitted"
            ? "The criteria check and the standards review run together — neither waits on the other."
            : undefined
        }
      />

      {request.state === FAILED && request.failureReason && (
        <div className="mb-5 flex gap-2 rounded-xl border border-warn-line bg-warn-tint px-4 py-3">
          <CircleAlert size={15} className="mt-0.5 shrink-0 text-warn" aria-hidden="true" />
          <div>
            <p className="text-[13px] font-medium text-ink">This request stopped</p>
            <p className="mt-0.5 text-[12.5px] text-ink/75">{request.failureReason}</p>
            {mayEdit && (
              <p className="mt-1 text-[12.5px] text-ink/60">
                Correct it below and submit it again.
              </p>
            )}
          </div>
        </div>
      )}

      {significance && (
        <div
          className={`mb-5 rounded-xl border px-4 py-3 ${
            significance === "significant"
              ? "border-warn-line bg-warn-tint"
              : "border-ok-line bg-ok-tint"
          }`}
        >
          <div className="flex gap-2">
            {significance === "significant" ? (
              <ShieldAlert size={15} className="mt-0.5 shrink-0 text-warn" aria-hidden="true" />
            ) : (
              <ShieldCheck size={15} className="mt-0.5 shrink-0 text-ok" aria-hidden="true" />
            )}
            <div className="min-w-0">
              <p className="text-[13px] font-medium text-ink">
                {significance === "significant"
                  ? "Architecturally significant"
                  : "Not architecturally significant"}
              </p>
              <p className="mt-0.5 text-[12.5px] text-ink/75">
                {significance === "significant"
                  ? `${triggered.length} of ${criteria.length} categories triggered. This needs a person before it proceeds.`
                  : `None of the ${criteria.length} categories checked were triggered. It can proceed on its findings alone.`}
              </p>

              {triggered.length > 0 && (
                <ul className="mt-2 space-y-1">
                  {triggered.map((result) => {
                    // The working, as the check recorded it. "Cost Impact
                    // triggered because 7,500,000 is at least 5,000,000" is a
                    // line a review board can act on; "Cost Impact: triggered"
                    // is one they have to come back and ask about.
                    const why = (result.triggeredBy as { text?: string; actual?: string }[]) ?? [];
                    return (
                      <li key={result.id} className="text-[12.5px] text-ink/80">
                        <span className="font-medium">{result.categoryLabel}</span>
                        {why.length > 0 && (
                          <span className="text-ink/65">
                            {" — "}
                            {why
                              .map((entry) =>
                                entry.actual ? `${entry.text} The request says ${entry.actual}.` : entry.text,
                              )
                              .join(" ")}
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}

      {routable && (
        <AssignmentPanel
          requestId={request.id}
          assignment={assignment}
          history={history}
          candidates={architects}
          mayAssign={mayAssign}
          assignable={isAssignable(request.state)}
        />
      )}

      {editable ? (
        <>
          {!mayEdit && (
            <p className="mb-3 text-[12.5px] text-ink/60">
              Raised by {request.requestedByName || "somebody else"}. Only they, or an
              administrator, can change it.
            </p>
          )}
          {missing.length > 0 && (
            <div className="mb-4 rounded-xl border border-line bg-canvas-sunk px-4 py-3">
              <p className="text-[12.5px] font-medium text-ink">
                Still needed before this can be submitted
              </p>
              <p className="mt-0.5 text-[12.5px] text-ink/70">
                {missing.join(", ")}.
              </p>
            </div>
          )}

          {/* The diagram relaxes the Group C rule, as the brief says it should.
              What it must not do is relax it quietly: a blank answer is not a
              "no", and three of the nine significance categories read these
              fields. So the submission is allowed and the shortfall is stated,
              on the screen of the person who can still close it. */}
          {missing.length === 0 && blank.length > 0 && (
            <div className="mb-4 rounded-xl border border-warn-line bg-warn-tint px-4 py-3">
              <p className="flex items-start gap-1.5 text-[12.5px] font-medium text-ink">
                <CircleAlert size={13} aria-hidden="true" className="mt-0.5 shrink-0 text-warn" />
                This can be submitted on its diagram, with {blank.length}{" "}
                {blank.length === 1 ? "question" : "questions"} unanswered
              </p>
              <p className="mt-1 text-[12.5px] text-ink/75">
                No answer was given for {blank.map(({ label }) => label).join(", ")}. The
                significance check treats an unanswered question as unanswered rather than
                as “no”, so the categories reading these will have had less to go on.
              </p>
              <p className="mt-1 text-[12.5px] text-ink/60">
                “Read my designs”, on the Architecture step, answers most of them from the
                documents you have already attached.
              </p>
            </div>
          )}
          <IntakeWizard
            draft={draft}
            designs={designs}
            diagramId={diagramId}
            reading={reading}
            missing={missing.length}
            canEdit={mayEdit}
          />
        </>
      ) : (
        <div className="rounded-xl border border-line bg-card px-4 py-4">
          <p className="text-[13px] text-ink/80">
            This request has been submitted, so its answers are now the thing that was
            assessed. A changed design is a new request.
          </p>
          {/* Read-only once it is in. This is the screen somebody presses
              "Start assessing" on, and that button refuses while any of these
              is still being read — so the list of what is still being read has
              to be on the same screen as the refusal. */}
          {designs.length > 0 && (
            <div className="mt-4 border-t border-line pt-4">
              <RequestDesigns
              requestId={request.id}
              designs={designs}
              diagramId={request.diagramDocumentId}
              canEdit={false}
            />
            </div>
          )}

          {/* Only in "ready", and only to somebody who may press it. Every
              other state either has nothing to assess yet or has been assessed
              already, and `startAssessment` refuses each of them by name — this
              decides what to *offer*, never what is allowed. */}
          {request.state === READY && mayEdit && (
            <div className="mt-3">
              <StartAssessing id={request.id} />
            </div>
          )}

          {request.state === READY && !mayEdit && (
            <p className="mt-3 text-[12.5px] text-ink/60">
              Raised by {request.requestedByName || "somebody else"}. Only they, or an
              administrator, can start its assessment.
            </p>
          )}

          <div className="mt-3 flex flex-wrap gap-2">
            {request.runId && (
              <Link
                href={`/dashboard/requests/${request.id}/report`}
                className="inline-flex items-center gap-1.5 rounded-full bg-royal px-4 py-1.5 text-[13px] font-medium text-white"
              >
                <FileText size={14} aria-hidden="true" />
                Open the report
              </Link>
            )}
            {request.documentId && (
              <Link
                href={`/dashboard/documents/${request.documentId}`}
                className="inline-flex items-center gap-1.5 rounded-full border border-line px-4 py-1.5 text-[13px] text-ink/80 hover:text-ink"
              >
                What was submitted
              </Link>
            )}
          </div>
          {request.state === CHECKING && (
            <p className="mt-3 text-[12.5px] text-ink/55">
              The report fills in as each standard is checked.
            </p>
          )}
        </div>
      )}
    </>
  );
}
