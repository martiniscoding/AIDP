/**
 * Open a standards-proposal run on a document that is already indexed, and wait.
 *
 *   npx tsx --env-file=.env.local scripts/propose-run.mts <documentId>
 *
 * The eval harness for `score-proposal.mts`. Judging a change to the proposal
 * needs the same design read three times under one configuration and three
 * times under the next, and the product offers one press per screen — a request
 * refuses a second run outright once `runId` is set, and a document holds one
 * live run at a time. Pressing a button nine times is not a measurement
 * procedure.
 *
 * So this opens the run the way `startAssessment` does, reusing
 * `resolveFramework` and `libraryState` rather than restating what an empty
 * library means — that branch decides whether a run proposes or assesses, and a
 * second copy of it here would drift from the one the product runs.
 *
 * It refuses anything but an empty library. A proposal run against standards
 * that exist is not a thing this script should be able to start by accident:
 * that is an assessment, it costs a model call per clause, and `score-run.mts`
 * is what scores it.
 *
 * One run per invocation, waited on to completion, because a document may hold
 * only one live run. Call it three times for three readings of one
 * configuration.
 */
import { randomUUID } from "node:crypto";

import { prisma } from "../src/lib/prisma";
import { resolveFramework, libraryState } from "../src/lib/ingest/assessment";

const [documentId] = process.argv.slice(2);
if (!documentId) {
  console.error("usage: propose-run.mts <documentId>");
  process.exit(2);
}

/** Long enough for a slow three-read proposal, short enough to notice a worker
 *  that is not running at all. The measured baseline took 120s. */
const TIMEOUT_MS = 15 * 60_000;

try {
  const document = await prisma.document.findUnique({
    where: { id: documentId },
    select: {
      id: true, title: true, organisationId: true, status: true, role: true,
      project: { select: { designRelationship: true } },
      _count: { select: { chunks: true } },
    },
  });
  if (!document) throw new Error(`no document ${documentId}`);
  if (document.status !== "ready" || document._count.chunks === 0) {
    throw new Error(`document is "${document.status}" with ${document._count.chunks} chunks — nothing to read`);
  }

  const framework = await resolveFramework(document.organisationId);
  const library = libraryState(framework);
  if (library !== "empty") {
    throw new Error(
      `this organisation's library is "${library}", not empty — that is an assessment, not a proposal. Use the product, and score it with score-run.mts.`,
    );
  }

  const live = await prisma.assessmentRun.count({
    where: { documentId, state: { in: ["queued", "running"] } },
  });
  if (live) throw new Error(`a run on this document is already live — wait for it`);

  const run = await prisma.assessmentRun.create({
    data: {
      organisationId: document.organisationId,
      documentId,
      frameworkId: framework.id,
      designRelationship: document.project?.designRelationship ?? "components",
      // Nought, as the product writes it. A proposal measures nothing, and a
      // totalClauses that says otherwise is how a run with no findings comes to
      // read as a design that passed.
      totalClauses: 0,
      purpose: "propose_standards",
      mode: "document",
    },
    select: { id: true },
  });
  await prisma.job.create({
    data: {
      organisationId: document.organisationId,
      documentId,
      stage: "analyse",
      correlationId: randomUUID(),
      payload: { runId: run.id },
    },
  });

  console.log(`\n  document  ${document.title}  (${document._count.chunks} chunks)`);
  console.log(`  run       ${run.id}  queued\n`);

  const started = Date.now();
  let state = "queued";
  let reason: string | null = null;
  while (Date.now() - started < TIMEOUT_MS) {
    await new Promise((r) => setTimeout(r, 5_000));
    const now = await prisma.assessmentRun.findUnique({
      where: { id: run.id },
      select: { state: true, failureReason: true },
    });
    if (!now) throw new Error("the run disappeared");
    if (now.state !== state) {
      state = now.state;
      console.log(`  ${Math.round((Date.now() - started) / 1000)}s  ${state}`);
    }
    reason = now.failureReason;
    if (state === "complete" || state === "failed") break;
  }

  if (reason) console.log(`\n  !  ${reason}`);
  console.log(`\n  ${run.id}\n`);
  console.log(`  score it:  npx tsx --env-file=.env.local scripts/score-proposal.mts ${run.id}\n`);
  if (state !== "complete") process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
