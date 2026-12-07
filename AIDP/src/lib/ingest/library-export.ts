import { prisma } from "@/lib/prisma";
import { requireMembership } from "@/lib/ingest/org";
import { registerBlock } from "@/lib/ingest/standards";
import { readClauseStatus, CLAUSE_STATUS_META } from "@/lib/ingest/standards-vocabulary";

/**
 * The reference library as rows, for the file somebody takes away.
 *
 * The library is the one thing in this product a customer cannot read anywhere
 * else: the registers they uploaded were workbooks, but what assessments
 * actually measure against is the clause rows the parser made of them, with
 * whatever status an administrator has since put on each. A reviewer who wants
 * to check that — or to mark up a revision, or to hand the set to an auditor —
 * has had to read it a screen at a time.
 *
 * So this reads the clauses exactly as the library screen reads them, and
 * nothing is recomputed: `registerBlock` and `readClauseStatus` are the same
 * functions the screen uses, so the file and the page cannot disagree about a
 * clause's category or whether it is still required.
 *
 * Superseded clauses are left out for the reason `libraryForDocument` leaves
 * them out — a sharpened clause is no longer judged and its replacement is in
 * the list already, so a column of retired duplicates would only mislead.
 */

/** One standards document, as the export's first sheet lists it. */
export type ExportDocument = {
  title: string;
  docCode: string;
  version: string;
  effectiveDate: string;
  sensitivity: string;
  status: string;
  pageCount: number | null;
  clauses: number;
  suspended: number;
  addedAt: Date;
};

/** One clause, as the export's second sheet lists it. */
export type ExportClause = {
  standard: string;
  ref: string;
  category: string;
  title: string;
  statement: string;
  rationale: string;
  requirements: string[];
  guidance: string[];
  status: string;
  owner: string;
  registerStatus: string;
  pages: string;
  origin: string;
  /** Who rewrote this version, when, and why — see `reviseClause`. */
  revision: { at: Date | null; by: string; reason: string } | null;
  lastChange: { at: Date; by: string; reason: string } | null;
};

export type LibraryExport = {
  organisation: string;
  /** The single standard asked for, when one was. Names the file. */
  only: string | null;
  documents: ExportDocument[];
  clauses: ExportClause[];
};

export class NoSuchStandard extends Error {}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The revision block `reviseClause` writes on the version it creates. */
function revisionOf(sourceRefs: unknown): { at: Date | null; by: string; reason: string } | null {
  if (!sourceRefs || typeof sourceRefs !== "object") return null;
  const block = (sourceRefs as { revision?: unknown }).revision;
  if (!block || typeof block !== "object") return null;
  const entry = block as Record<string, unknown>;
  const at = typeof entry.at === "string" ? new Date(entry.at) : null;
  return {
    at: at && !Number.isNaN(at.getTime()) ? at : null,
    by: text(entry.byName),
    reason: text(entry.reason),
  };
}

function pages(start: number | null, end: number | null): string {
  if (start == null) return "";
  if (end == null || end === start) return String(start);
  return `${start}–${end}`;
}

/**
 * Every reference standard in the organisation, or one of them.
 *
 * `documentId` is checked against the organisation rather than trusted: a route
 * handler takes a direct GET, so the id in the query string is the caller's
 * word for which document they want and nothing more. A design is refused the
 * same way a missing document is — it has no clauses, and the library is not
 * where designs are read.
 */
export async function libraryExport(
  userId: string,
  organisationId: string,
  documentId?: string | null,
): Promise<LibraryExport> {
  await requireMembership(userId, organisationId);

  const organisation = await prisma.organisation.findUnique({
    where: { id: organisationId },
    select: { name: true },
  });

  const documents = await prisma.document.findMany({
    where: {
      organisationId,
      role: { not: "assessed" },
      ...(documentId ? { id: documentId } : {}),
    },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      title: true,
      docCode: true,
      version: true,
      effectiveDate: true,
      sensitivity: true,
      status: true,
      pageCount: true,
      createdAt: true,
    },
  });
  if (documentId && documents.length === 0) throw new NoSuchStandard();

  const rows = documents.length
    ? await prisma.clause.findMany({
        where: {
          supersededById: null,
          section: { documentId: { in: documents.map((doc) => doc.id) } },
        },
        select: {
          id: true,
          title: true,
          statement: true,
          rationale: true,
          requirements: true,
          guidance: true,
          status: true,
          origin: true,
          ordinal: true,
          pageStart: true,
          pageEnd: true,
          sourceRefs: true,
          section: {
            select: {
              documentId: true,
              numberText: true,
              headingPath: true,
              ordinal: true,
            },
          },
        },
        orderBy: [{ section: { ordinal: "asc" } }, { ordinal: "asc" }],
      })
    : [];

  // One query for the whole file rather than one per clause, newest first, so
  // the first row seen for an id is the most recent move of it.
  const changes = rows.length
    ? await prisma.clauseStatusChange.findMany({
        where: { clauseId: { in: rows.map((row) => row.id) } },
        select: { clauseId: true, createdAt: true, byName: true, reason: true },
        orderBy: { createdAt: "desc" },
      })
    : [];
  const latest = new Map<string, { at: Date; by: string; reason: string }>();
  for (const change of changes) {
    if (latest.has(change.clauseId)) continue;
    latest.set(change.clauseId, {
      at: change.createdAt,
      by: change.byName,
      reason: change.reason,
    });
  }

  const titleOf = new Map(documents.map((doc) => [doc.id, doc.title]));
  const counts = new Map<string, { clauses: number; suspended: number }>();

  const clauses: ExportClause[] = rows.map((row) => {
    const status = readClauseStatus(row.status);
    const tally = counts.get(row.section.documentId) ?? { clauses: 0, suspended: 0 };
    tally.clauses += 1;
    if (status === "suspended") tally.suspended += 1;
    counts.set(row.section.documentId, tally);

    const register = registerBlock(row.sourceRefs);
    return {
      standard: titleOf.get(row.section.documentId) ?? "",
      // From the section, not the clause: the section number is what a finding
      // cites and what a decision anchors to.
      ref: row.section.numberText || row.section.headingPath || "",
      category: text(register?.category),
      title: row.title ?? "",
      statement: row.statement,
      rationale: row.rationale,
      requirements: row.requirements,
      guidance: row.guidance,
      status: CLAUSE_STATUS_META[status].label,
      owner: text(register?.owner),
      // The register's own Status column, which is not Clause.status and must
      // not be printed as though it were.
      registerStatus: text(register?.status),
      pages: pages(row.pageStart, row.pageEnd),
      origin: row.origin,
      // Carried so the file says which of these rules a person rewrote and on
      // what grounds. The wording it replaced is not in the file: the
      // superseded clause is out of the library by then, and a column of
      // former wordings would read as rules still in force.
      revision: revisionOf(row.sourceRefs),
      lastChange: latest.get(row.id) ?? null,
    };
  });

  return {
    organisation: organisation?.name ?? "",
    only: documentId ? (documents[0]?.title ?? null) : null,
    documents: documents.map((doc) => ({
      title: doc.title,
      docCode: doc.docCode ?? "",
      version: doc.version ?? "",
      effectiveDate: doc.effectiveDate ?? "",
      sensitivity: doc.sensitivity ?? "",
      status: doc.status,
      pageCount: doc.pageCount,
      clauses: counts.get(doc.id)?.clauses ?? 0,
      suspended: counts.get(doc.id)?.suspended ?? 0,
      addedAt: doc.createdAt,
    })),
    clauses,
  };
}
