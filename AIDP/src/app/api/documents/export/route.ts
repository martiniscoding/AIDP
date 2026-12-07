import ExcelJS from "exceljs";
import { NextResponse } from "next/server";
import { NoAccess, requireAccess } from "@/lib/access/gate";
import { libraryExport, NoSuchStandard } from "@/lib/ingest/library-export";

/**
 * The reference library as a file.
 *
 * A workbook rather than a PDF, for the same reason the review report is one:
 * what people do with a list of rules is sort it, filter it and mark it up, and
 * `exceljs` is already here. Two sheets — the standards on the shelf, and every
 * clause they contribute — because those are the two questions the library
 * screen answers and a file that answered only the second would lose which
 * document a rule came from the moment somebody sorted by category.
 *
 * `?document=<id>` exports one standard. Without it the whole library comes
 * out. The id is checked against the caller's organisation in `libraryExport`,
 * not trusted.
 *
 * Access is checked here in full: a route handler takes a direct GET and the
 * dashboard layout's guard does not run in front of one. A member may export —
 * the library is what their designs are judged against, and reading it is not
 * an administrator's privilege; only curating it is.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** A filename a person would recognise in their downloads. */
function fileName(organisation: string, only: string | null): string {
  const clean = (value: string) =>
    value.replace(/[^\w\s-]/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
  const subject = only ? clean(only) : `${clean(organisation)} reference standards`.trim();
  const day = new Date().toISOString().slice(0, 10);
  return `${subject || "reference standards"} ${day}.xlsx`;
}

function header(sheet: ExcelJS.Worksheet, columns: [string, number][]): void {
  sheet.columns = columns.map(([name, width]) => ({ header: name, key: name, width }));
  sheet.getRow(1).font = { bold: true };
  sheet.views = [{ state: "frozen", ySplit: 1 }];
}

function day(value: Date | null): string {
  return value ? value.toISOString().slice(0, 10) : "";
}

export async function GET(request: Request) {
  let access;
  try {
    access = await requireAccess();
  } catch (error) {
    if (error instanceof NoAccess) {
      return NextResponse.json({ error: error.denial.message }, { status: 403 });
    }
    throw error;
  }

  const documentId = new URL(request.url).searchParams.get("document");

  let library;
  try {
    library = await libraryExport(access.user.id, access.organisation.id, documentId);
  } catch (error) {
    // A standard in another customer is indistinguishable from one that does
    // not exist, and is answered the same way.
    if (error instanceof NoSuchStandard) {
      return NextResponse.json({ error: "not found" }, { status: 404 });
    }
    throw error;
  }

  const workbook = new ExcelJS.Workbook();
  workbook.created = new Date();

  // --- What is on the shelf ------------------------------------------------
  const shelf = workbook.addWorksheet("Standards");
  header(shelf, [
    ["Standard", 46], ["Code", 16], ["Version", 12], ["Effective", 14],
    ["Clauses", 10], ["Suspended", 12], ["Pages", 8], ["Sensitivity", 16],
    ["Ingest", 12], ["Added", 12],
  ]);
  for (const doc of library.documents) {
    shelf.addRow({
      Standard: doc.title,
      Code: doc.docCode,
      Version: doc.version,
      Effective: doc.effectiveDate,
      Clauses: doc.clauses,
      // Counted off the same rows the clause sheet prints, so the two sheets
      // cannot disagree about how much of a standard is still in force.
      Suspended: doc.suspended,
      Pages: doc.pageCount ?? "",
      Sensitivity: doc.sensitivity,
      Ingest: doc.status,
      Added: day(doc.addedAt),
    });
  }

  // --- Every rule they contribute ------------------------------------------
  const sheet = workbook.addWorksheet("Clauses");
  header(sheet, [
    ["Standard", 34], ["Clause", 16], ["Category", 24], ["Title", 40],
    ["Statement", 90], ["Rationale", 70], ["Requirements", 90], ["Guidance", 70],
    ["Status", 12], ["Owner", 22], ["Register status", 16], ["Pages", 8],
    ["Read by", 12], ["Status changed", 14], ["Status changed by", 22],
    ["Status reason", 70], ["Edited", 12], ["Edited by", 22], ["Edit reason", 70],
  ]);
  for (const clause of library.clauses) {
    sheet.addRow({
      Standard: clause.standard,
      Clause: clause.ref,
      Category: clause.category,
      Title: clause.title,
      Statement: clause.statement,
      Rationale: clause.rationale,
      // Numbered and on their own lines: requirements are what a design is
      // actually judged against, and a comma-joined paragraph of them cannot
      // be read as the list of obligations it is.
      Requirements: clause.requirements
        .map((text, index) => `${index + 1}. ${text}`)
        .join("\n"),
      Guidance: clause.guidance.join("\n"),
      Status: clause.status,
      Owner: clause.owner,
      "Register status": clause.registerStatus,
      Pages: clause.pages,
      "Read by": clause.origin,
      // A suspended clause without who set it aside and why is the one thing
      // the library screen refuses to show, so the file does not either.
      "Status changed": day(clause.lastChange?.at ?? null),
      "Status changed by": clause.lastChange?.by ?? "",
      // Named apart from the edit reason below: one says why a rule stopped
      // being required, the other why its words changed. A single "Reason"
      // column would conflate the two.
      "Status reason": clause.lastChange?.reason ?? "",
      // Which of these rules somebody rewrote, and on what grounds.
      Edited: day(clause.revision?.at ?? null),
      "Edited by": clause.revision?.by ?? "",
      "Edit reason": clause.revision?.reason ?? "",
    });
  }
  sheet.getColumn("Requirements").alignment = { wrapText: true, vertical: "top" };
  sheet.getColumn("Guidance").alignment = { wrapText: true, vertical: "top" };
  sheet.getColumn("Statement").alignment = { wrapText: true, vertical: "top" };

  const body = await workbook.xlsx.writeBuffer();
  return new NextResponse(body as ArrayBuffer, {
    headers: {
      "content-type":
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "content-disposition": `attachment; filename="${fileName(library.organisation, library.only)}"`,
      // The library changes as soon as somebody suspends a clause; a cached
      // copy would be a different library under the same name.
      "cache-control": "no-store",
    },
  });
}
