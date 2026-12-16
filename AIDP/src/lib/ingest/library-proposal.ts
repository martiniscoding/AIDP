import { prisma } from "@/lib/prisma";
import { requireMembership } from "./org";
import { readCoverage, type StandardSuggestion } from "./coverage";
import {
  DISCIPLINES,
  DISCIPLINE_BLURB,
  DISCIPLINE_PREFIX,
  UNFILED,
  type Discipline,
} from "./library-vocabulary";
import type {
  ProposalExport,
  ProposalSheet,
  ProposedStandard,
} from "./library-proposal-file";

// Re-exported so a server caller has one import for the whole area. A client
// component, and the offline round-trip check, take them from the file module
// directly — this one reaches Prisma.
export type { ProposalExport, ProposalSheet, ProposedStandard };
export { proposalFileName, proposalWorkbook } from "./library-proposal-file";

/**
 * A proposed standards library, as the rows somebody takes away and fills in.
 *
 * ## Why the file is the deliverable, and not the screen
 *
 * A run whose purpose is `propose_standards` writes its answer into
 * `assessment_run.coverage` — a JSON blob that the next run over the same
 * designs replaces whole. The marks a reviewer puts on it live in their own
 * browser, because there is no row to carry them (see review-marks.ts, which
 * says so plainly). So a customer who reads the proposal on screen, agrees with
 * it, and comes back next week has nothing.
 *
 * The file is what survives that, and it survives it by leaving the product
 * entirely. The columns below are the ones
 * `Workers/aidp/parsing/registers.py` reads, in a workbook with one sheet per
 * discipline — which is the shape the customer's own six registers already
 * have. They fill in the Requirements column, upload it as a *Reference
 * standard*, and the ordinary ingest path turns one row into one standard with
 * nothing inferred. The loop closes through the door the product already
 * trusts most.
 *
 * ## What is deliberately left blank
 *
 * **Requirements.** `registers.py` is explicit that it will not invent these:
 * "we do not invent requirements here — a one-sentence statement would become
 * one requirement identical to itself, which reads in the report as though the
 * parser found something it did not". A statement-only clause is a real clause
 * and is judged, just less sharply. Writing the testable obligations is the
 * customer's work, and the read-me sheet says so rather than leaving them to
 * discover it from a thin report months later.
 *
 * **Status.** Blank is what all six of the customer's own registers carry, and
 * `registers.py` reads blank as "not yet triaged" rather than "not
 * applicable" — so an empty cell here means the same thing it means in the
 * files they already have. Filling it with a guess would be this product
 * deciding which of their rules are mandatory.
 *
 * **Owner.** Nobody here knows who in their organisation owns identity, or
 * data, or the landing zone. A name invented for a register is worse than a
 * blank, because a blank gets filled in and a wrong name gets believed.
 */

/** The run is not this customer's, does not exist, or proposed nothing. */
export class NoSuchProposal extends Error {
  constructor(message = "no proposal on that run") {
    super(message);
    this.name = "NoSuchProposal";
  }
}

/**
 * Where a standard's `why` and the gaps behind it turn into a Notes cell.
 *
 * The sections are named by what the design calls them, never by ordinal: the
 * person opening this workbook has the design in front of them and sees its own
 * headings. Section numbers are an artefact of how the model was shown the
 * document and mean nothing outside this process.
 */
function notesFor(
  suggestion: StandardSuggestion,
  headings: Map<string, string>,
): string {
  const where = suggestion.sections
    .map((section) => headings.get(`${suggestion.documentId ?? ""}#${section}`))
    .filter((heading): heading is string => Boolean(heading));
  const design = suggestion.documentTitle ? ` in ${suggestion.documentTitle}` : "";
  return where.length > 0
    ? `Proposed from ${where.join("; ")}${design}.`
    : `Proposed from the submitted design${design}.`;
}

/**
 * The proposal on one run, shaped for a workbook.
 *
 * Membership is checked rather than assumed, as every reader in this module
 * does: a run id is a cuid somebody could paste, and one customer's design is
 * never another's to read.
 */
export async function proposalExport(
  userId: string,
  organisationId: string,
  runId: string,
): Promise<ProposalExport> {
  const organisation = await requireMembership(userId, organisationId);

  const run = await prisma.assessmentRun.findFirst({
    where: { id: runId, organisationId },
    select: {
      coverage: true,
      completedAt: true,
      startedAt: true,
      purpose: true,
      designIds: true,
      documentId: true,
    },
  });
  // A run in another customer is indistinguishable from one that does not
  // exist, and is answered the same way.
  if (!run) throw new NoSuchProposal();
  if (run.purpose !== "propose_standards") {
    throw new NoSuchProposal("that run is an assessment, not a proposal");
  }

  const coverage = readCoverage(run.coverage);
  if (!coverage || coverage.state !== "complete" || coverage.suggestions.length === 0) {
    throw new NoSuchProposal("that proposal has no standards in it yet");
  }

  // The design headings each gap sits under, so the Notes column can name the
  // part of the document rather than a section ordinal.
  const headings = new Map<string, string>();
  for (const gap of coverage.gaps) {
    headings.set(
      `${gap.documentId ?? ""}#${gap.section}`,
      gap.headingPath || gap.title || `page ${gap.pageStart ?? "?"}`,
    );
  }

  const designIds = run.designIds.length > 0
    ? run.designIds
    : run.documentId
      ? [run.documentId]
      : [];
  const designs = designIds.length
    ? (
        await prisma.document.findMany({
          where: { id: { in: designIds }, organisationId },
          select: { title: true },
          orderBy: { title: "asc" },
        })
      ).map((doc) => doc.title)
    : [];

  // Grouped in the canonical order, never by how many each holds: the six are a
  // running order a reader learns once, and sheets that move between exports
  // are ones nobody can navigate twice.
  const order: (Discipline | typeof UNFILED)[] = [...DISCIPLINES, UNFILED];
  const sheets: ProposalSheet[] = [];
  for (const discipline of order) {
    const held = coverage.suggestions.filter((entry) =>
      discipline === UNFILED ? entry.discipline === "" : entry.discipline === discipline,
    );
    if (held.length === 0) continue;
    const prefix = discipline === UNFILED ? "STD" : DISCIPLINE_PREFIX[discipline];
    sheets.push({
      discipline,
      blurb:
        discipline === UNFILED
          ? "Standards the proposal did not file under one of the six disciplines. They are " +
            "kept here rather than guessed at — move each one to the sheet it belongs on."
          : DISCIPLINE_BLURB[discipline],
      standards: held.map((suggestion, index) => ({
        ref: `${prefix}-${String(index + 1).padStart(3, "0")}`,
        name: suggestion.title,
        category: discipline === UNFILED ? "" : discipline,
        statement: suggestion.covers,
        rationale: suggestion.why,
        notes: notesFor(suggestion, headings),
      })),
    });
  }

  if (sheets.length === 0) throw new NoSuchProposal("that proposal has no standards in it yet");

  return {
    organisation: organisation.name,
    designs,
    at: run.completedAt ?? run.startedAt,
    model: coverage.model,
    sheets,
    setAside: coverage.setAside,
  };
}
