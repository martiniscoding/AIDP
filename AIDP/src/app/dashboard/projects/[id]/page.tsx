import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AlertTriangle, ArrowLeft, ArrowRight, FileSearch } from "lucide-react";
import { cn } from "@/lib/cn";
import { requireWorkspace } from "@/lib/access/gate";
import { verdictCounts } from "@/lib/ingest/assessment";
import { emptyCounts, type VerdictCounts } from "@/lib/ingest/verdicts";
import {
  assessableDesigns,
  canEditProject,
  getProject,
  latestProjectRun,
  projectDesigns,
} from "@/lib/ingest/projects";
import { collaboratorCandidates, listCollaborators } from "@/lib/ingest/collaborators";
import { UploadZone } from "../../documents/UploadZone";
import { PipelineBadge } from "../../documents/PipelineStatus";
import { PipelineWatcher } from "../../documents/PipelineWatcher";
import { AssessProject, type ProjectRunSummary } from "./AssessProject";
import { Collaborators } from "./Collaborators";
import { DesignResult } from "./DesignResult";
import { ProjectSettings } from "./ProjectSettings";
import { PageHeader } from "@/components/ui/PageHeader";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const access = await requireWorkspace();
  const project = await getProject(access.organisation.id, (await params).id);
  return { title: project ? project.name : "Project" };
}

/**
 * One piece of work.
 *
 * The designs inside it, and what each assessment found. A project in another
 * organisation is indistinguishable from one that does not exist — saying
 * "forbidden" would confirm it is real.
 */
export default async function ProjectPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const access = await requireWorkspace();
  const { id } = await params;

  const project = await getProject(access.organisation.id, id);
  if (!project) notFound();

  const designs = await projectDesigns(access.organisation.id, id);
  const archived = project.status !== "active";
  const mayEdit = canEditProject(access, project);

  // Who else is told about this work. The candidate list is everybody with an
  // account here, and it is fetched for a reader who cannot change it too: the
  // panel is theirs or not, but the names already on the list are shown either
  // way — see the note on Collaborators.
  const [collaborators, candidates] = await Promise.all([
    listCollaborators(access.organisation.id, id),
    collaboratorCandidates(access.organisation.id),
  ]);

  // The project's own assessment, which is separate from its designs' runs.
  const projectRun = await latestProjectRun(access.organisation.id, id);
  const inScope = await assessableDesigns(access.organisation.id, id);
  const readyDesigns = inScope.filter(
    (design) => design.status === "ready" && design._count.chunks > 0,
  );
  const projectCounts = projectRun ? await verdictCounts(projectRun.id) : emptyCounts();
  const projectRunView: ProjectRunSummary | null = projectRun
    ? {
        designRelationship: projectRun.designRelationship ?? "components",
        state: projectRun.state,
        purpose: projectRun.purpose,
        totalClauses: projectRun.totalClauses,
        completedClauses: projectRun.completedClauses,
        orphaned: projectRun.orphaned,
        // As the report counts them: a clause the designs are silent on is not
        // shown there, so it is not counted here either.
        reported: reported(projectCounts),
        open: projectCounts.contradicts,
        failureReason: projectRun.failureReason,
        startedAt: projectRun.startedAt,
        completedAt: projectRun.completedAt,
      }
    : null;
  // Keep the page current while a design is being read or assessed; without
  // it a fresh upload sat at its first status until someone reloaded.
  const inFlight =
    designs.some(
      (design) =>
        (design.pipeline !== null && design.pipeline.state !== "failed") ||
        (!design.runs[0]?.orphaned &&
          (design.runs[0]?.state === "queued" || design.runs[0]?.state === "running")),
    ) ||
    (projectRun !== null &&
      !projectRun.orphaned &&
      (projectRun.state === "queued" || projectRun.state === "running"));

  return (
    <>
      <PipelineWatcher active={inFlight} />

      <Link
        href="/dashboard"
        className="mb-5 inline-flex items-center gap-1.5 text-[12.5px] text-ink/58 transition-colors hover:text-ink"
      >
        <ArrowLeft size={13} />
        All projects
      </Link>

      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2.5">
            {project.name}
            {archived && (
              <span className="rounded-full border border-line bg-canvas-sunk px-2 py-0.5 text-[11px] font-sans font-medium text-ink/58">
                Archived
              </span>
            )}
          </span>
        }
        lede={project.description || undefined}
        meta={
          <>
            Opened by {project.createdByName || "someone since departed"} on{" "}
            {project.createdAt.toLocaleDateString(undefined, {
              day: "numeric",
              month: "long",
              year: "numeric",
            })}
          </>
        }
      />

      {mayEdit && <ProjectSettings project={project} />}

      <Collaborators
        projectId={project.id}
        collaborators={collaborators}
        candidates={candidates}
        mayEdit={mayEdit}
      />

      {/* Before the designs: the project is the unit of work, and its own
          assessment is the one a reviewer wants. A design's run stays
          underneath its design, for when one file is what changed. */}
      <AssessProject
        projectId={project.id}
        designs={readyDesigns.length}
        unready={inScope.length - readyDesigns.length}
        archived={archived}
        relationship={project.designRelationship}
        run={projectRunView}
      />

      <section className="mt-7">
        <h2 className="mb-3.5 font-display text-[17px] font-semibold tracking-[-0.01em] text-ink">
          Designs
          <span className="ml-2 text-[13px] font-normal text-ink/50">{designs.length}</span>
        </h2>

        {designs.length === 0 ? (
          <p className="mb-4 rounded-xl border border-line bg-card px-3.5 py-6 text-center text-[12.5px] text-ink/58">
            Nothing submitted yet. Add a design and assess it against your standards.
          </p>
        ) : (
          <ul className="mb-4 space-y-3">
            {designs.map((design) => (
              <li key={design.id}>
                <Design design={design} />
              </li>
            ))}
          </ul>
        )}

        {archived ? (
          <p className="rounded-lg border border-dashed border-line px-3.5 py-4 text-center text-[12px] text-ink/50">
            This project is archived. Reopen it to add designs.
          </p>
        ) : (
          <UploadZone role="assessed" label="Add a design to this project" projectId={project.id} />
        )}
      </section>
    </>
  );
}

function Design({
  design,
}: {
  design: Awaited<ReturnType<typeof projectDesigns>>[number];
}) {
  const latest = design.runs[0];
  const running =
    !latest?.orphaned && (latest?.state === "running" || latest?.state === "queued");

  // The card is an article rather than one link: the result beneath the design
  // has folds of its own, and interactive content cannot sit inside a link.
  return (
    <article className="overflow-hidden rounded-xl border border-line bg-card transition-colors hover:border-line-strong">
    <Link
      href={`/dashboard/documents/${design.id}`}
      className="group block p-4 transition-colors hover:bg-canvas-sunk/40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-royal-mid"
    >
      <div className="flex flex-wrap items-start gap-3">
        <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-canvas-sunk text-ink/58">
          <FileSearch size={14} strokeWidth={1.9} />
        </span>

        <div className="min-w-0 flex-1">
          <p className="text-[14px] font-medium text-ink/92">{design.title}</p>
          <p className="mt-0.5 text-[12px] text-ink/58">
            {design.status === "ready"
              ? `${design.chunks} chunks indexed`
              : design.status === "failed"
                ? "Processing failed"
                : "Processing"}
            {design.uploadedByName ? ` · ${design.uploadedByName}` : ""}
          </p>
          {design.pipeline && design.pipeline.state !== "failed" && (
            <p className="mt-1.5 flex text-[12px]">
              <PipelineBadge view={design.pipeline} />
            </p>
          )}
          {design.failureReason && (
            <p className="mt-1 text-[11.5px] text-warn">
              {design.pipeline?.failure?.summary ?? design.failureReason}
            </p>
          )}
        </div>

        <div className="text-right text-[11.5px]">
          {latest ? (
            latest.orphaned ? (
              <span className="text-warn">Assessment never started — start it again</span>
            ) : running ? (
              <span className="text-ink/64">
                {latest.state === "queued"
                  ? "Waiting for a worker"
                  : `Assessing ${latest.completedClauses}/${latest.totalClauses}`}
              </span>
            ) : (
              <>
                <span className="text-ink/64">{latest.findings} findings</span>
                {latest.open > 0 && (
                  <span
                    className={cn(
                      "ml-2 inline-flex items-center gap-1 rounded-full border px-2 py-0.5",
                      "border-warn-line bg-warn-tint text-warn",
                    )}
                  >
                    <AlertTriangle size={10} />
                    {latest.open}
                  </span>
                )}
              </>
            )
          ) : (
            <span className="text-ink/50">Not assessed yet</span>
          )}
          <ArrowRight
            size={14}
            className="ml-auto mt-1.5 text-ink/40 transition-transform duration-300 group-hover:translate-x-0.5"
          />
        </div>
      </div>
    </Link>
    {design.result && (
      <DesignResult result={design.result} documentId={design.id} title={design.title} />
    )}
    </article>
  );
}

/** Findings a reviewer is asked to read: everything but the clauses nothing answers. */
function reported(counts: VerdictCounts): number {
  return counts.covered + counts.partial + counts.contradicts + counts.needs_review;
}
