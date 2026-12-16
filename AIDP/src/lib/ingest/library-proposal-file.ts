/**
 * A proposed standards library as the file somebody takes away — no database,
 * no server-only imports.
 *
 * Split from library-proposal.ts for the reason given at the top of
 * verdicts.ts, and for one more that matters here. That module reaches Prisma,
 * which reaches `node:module`, so nothing can import it without a
 * `DATABASE_URL` — and the one thing this product most needs to be able to
 * check offline is whether the workbook it hands out parses as a register when
 * the customer uploads it back. `scripts/verify-proposal-register.mts` proves
 * that with no database, no model and no network, which it can only do because
 * the bytes are built here.
 *
 * See library-proposal.ts for what is deliberately left blank in these columns,
 * and why.
 */
import ExcelJS from "exceljs";
import { UNFILED, type Discipline } from "./library-vocabulary";

/** One proposed standard, as a row of a register. */
export type ProposedStandard = {
  /** EA-001, SEC-004 — generated, and numbered within its own sheet. */
  ref: string;
  name: string;
  category: string;
  /** The standard's own sentence: what must be true. */
  statement: string;
  /** Why this design shows the organisation needs it. */
  rationale: string;
  /** Which parts of which design prompted it, for the Notes column. */
  notes: string;
};

export type ProposalSheet = {
  discipline: Discipline | typeof UNFILED;
  blurb: string;
  standards: ProposedStandard[];
};

export type ProposalExport = {
  organisation: string;
  /** The designs the proposal was read from, for the read-me sheet. */
  designs: string[];
  /** When the run that produced it finished. */
  at: Date | null;
  model: string | null;
  sheets: ProposalSheet[];
  /** Gaps the checks refused, summed. Stated, never hidden. */
  setAside: number;
};

/**
 * The proposal as the bytes of a workbook.
 *
 * Here rather than in the route because the round trip is the whole point of
 * this file, and the only way to prove a round trip is to parse the artefact
 * the product actually hands out. `scripts/verify-proposal-register.mts` calls
 * this and feeds what comes back to the worker's own register parser; a copy of
 * the column list living in the route would mean the thing tested and the thing
 * shipped could drift apart without either one failing.
 */
export async function proposalWorkbook(proposal: ProposalExport): Promise<ArrayBuffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.created = new Date();

  // --- Read me -------------------------------------------------------------
  //
  // First sheet, and not decoration. Two of these columns are deliberately
  // empty, and a customer who does not know that will upload the file as it
  // stands and be assessed against statements with no testable obligations
  // under them — then wonder why the findings are thin. Saying it here is the
  // difference between a blank that gets filled in and a blank that gets
  // believed.
  const readme = workbook.addWorksheet("Read me");
  header(readme, [["", 22], ["", 110]]);
  readme.getRow(1).values = ["", ""];
  const disciplines = proposal.sheets
    .map((sheet) => `${sheet.discipline} (${sheet.standards.length})`)
    .join(", ");
  const says: [string, string][] = [
    ["What this is", "A proposed standards library, read from your design. It is a starting point, not a verdict: nothing in this file says anything about whether that design is any good."],
    ["Why you got it", "Your organisation has no standards indexed, so there was nothing to assess the design against. These are the standards the design shows you would need."],
    ["Read from", proposal.designs.join("; ") || "the submitted design"],
    ["Proposed on", proposal.at ? proposal.at.toISOString().slice(0, 10) : ""],
    ["Model", proposal.model ?? ""],
    ["Disciplines", disciplines],
    ["", ""],
    ["How to use it", "Work through each sheet. Keep what fits, delete what does not, and rewrite the Statement in your own words — these are suggestions, and the wording is the part you own."],
    ["Fill in Requirements", "Left blank on purpose. A standard with only a statement is still assessed, but assessed loosely. The Requirements column is where the testable obligations go — three or four per standard, each one something a design can be checked against. Nobody here can write those for you without inventing them."],
    ["Leave Status blank", "Blank means 'not yet triaged', which is what your own registers carry. Fill it with Mandatory or Recommended once you have decided — that decision is yours to make, not this tool's."],
    ["Owner is yours too", "Nobody here knows who in your organisation owns identity, or data, or the landing zone. A name invented for a register is worse than a blank."],
    ["", ""],
    ["Then upload it", "Upload this file as a Reference standard. One row becomes one standard, with nothing inferred — which is why the columns are shaped the way they are. Once it is in, assess the design again and you will get a real report."],
    ["Keep the first row", "The header row is how the columns are recognised. Rename a column and that column stops arriving; add rows above it and none of them do."],
    ["Three rows minimum", "A sheet with fewer than three standards is not recognised as a register at all. If you cut this down, keep at least three."],
    ["If you want six files", "Your own registers are one workbook per discipline. This is one sheet because only the first grid in a workbook is read, so six sheets here would mean five silently never arriving. Split it into six files yourself if you prefer that structure — sort by Category and save each block as its own file."],
    ["Set aside", proposal.setAside > 0
      ? `${proposal.setAside} proposed items were refused by the checks before this file was written — a quote that was not in the design word for word, or wording too vague to act on. They are not in here.`
      : "Nothing was refused by the checks."],
  ];
  for (const [label, value] of says) {
    const row = readme.addRow([label, value]);
    row.getCell(1).font = { bold: true };
    row.getCell(2).alignment = { wrapText: true, vertical: "top" };
  }

  // --- Every proposed standard, in the register's own columns --------------
  //
  // One sheet, header on row 1, nothing above or below the rows. See the note
  // at the top of this file for why it is not six.
  const tab = workbook.addWorksheet("Proposed standards");
  header(tab, [
    ["Standard ID", 14],
    ["Standard Name", 44],
    ["Category", 26],
    ["Statement", 90],
    ["Rationale", 70],
    ["Requirements", 90],
    ["Status", 14],
    ["Owner", 22],
    ["Notes", 60],
  ]);
  for (const sheet of proposal.sheets) {
    for (const standard of sheet.standards) {
      tab.addRow({
        "Standard ID": standard.ref,
        "Standard Name": standard.name,
        // The discipline, carried where a register already carries its subject
        // area. This is what keeps the six visible through a single sheet.
        Category: standard.category || (sheet.discipline === UNFILED ? UNFILED : ""),
        Statement: standard.statement,
        Rationale: standard.rationale,
        // Blank, on purpose. See the read-me sheet and registers.py.
        Requirements: "",
        Status: "",
        Owner: "",
        Notes: standard.notes,
      });
    }
  }
  for (const column of ["Statement", "Rationale", "Requirements", "Notes"]) {
    tab.getColumn(column).alignment = { wrapText: true, vertical: "top" };
  }
  return workbook.xlsx.writeBuffer() as Promise<ArrayBuffer>;
}

function header(sheet: ExcelJS.Worksheet, columns: [string, number][]): void {
  sheet.columns = columns.map(([name, width]) => ({ header: name, key: name, width }));
  sheet.getRow(1).font = { bold: true };
  sheet.views = [{ state: "frozen", ySplit: 1 }];
}

/** A filename a person would recognise in their downloads. */
export function proposalFileName(organisation: string): string {
  const clean = organisation
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  const day = new Date().toISOString().slice(0, 10);
  return `${clean || "Proposed"} proposed standards ${day}.xlsx`;
}
