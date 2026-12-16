/**
 * Does the proposal workbook come back in through the front door?
 *
 *   npx tsx scripts/verify-proposal-register.mts
 *
 * The whole value of the standards proposal is that the customer can fill the
 * file in and upload it as a Reference standard. If that round trip does not
 * hold, the feature is a screen they have to retype — so this is the check that
 * decides whether it works at all, and it is the one that caught the first
 * design of the export.
 *
 * That design was one sheet per discipline, mirroring the customer's own six
 * registers. It does not survive: `registers.read` takes "the first grid in the
 * workbook that is a register, read whole" and returns there, so five of the
 * six sheets would silently never arrive. The upload would report success and
 * the library would be a sixth of what was filled in — a failure that looks
 * exactly like the thing working.
 *
 * So this builds the real workbook — `proposalWorkbook`, the same function the
 * route hands to the browser, never a copy of its column list — and feeds the
 * bytes to the worker's own parser. Reuse is the point here, unlike
 * `verify-clause-status.mts` where the SQL is written out again: what is being
 * tested is whether the artefact this product ships parses, and a test that
 * built its own artefact would prove nothing about the one that ships.
 *
 * No database, no model, no network. It writes one file to a temporary
 * directory and reads it back.
 */
import ExcelJS from "exceljs";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// From the file module, not library-proposal.ts: that one reaches Prisma and
// would want a DATABASE_URL to answer a question that has nothing to do with
// one. The split exists for this check as much as for the build.
import {
  proposalFileName,
  proposalWorkbook,
  type ProposalExport,
} from "../src/lib/ingest/library-proposal-file";
import { DISCIPLINE_BLURB, DISCIPLINES } from "../src/lib/ingest/library-vocabulary";

let pass = 0;
let fail = 0;
const ok = (name: string, condition: boolean, extra: unknown = "") => {
  if (condition) {
    pass += 1;
    console.log(`  PASS ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${name}`, extra);
  }
};

/**
 * A proposal shaped like a real one: every discipline represented, more than
 * the three rows `_MIN_ROWS` demands, and statements written the way the prompt
 * asks for them — as rules, not headings.
 */
const proposal: ProposalExport = {
  organisation: "Meridian One",
  designs: ["MO-SAD-001 Meridian One Unified Solution Architecture"],
  at: new Date("2026-12-16T00:00:00Z"),
  model: "openai/gpt-4.1-mini",
  setAside: 4,
  sheets: DISCIPLINES.map((discipline, index) => ({
    discipline,
    blurb: DISCIPLINE_BLURB[discipline],
    standards: [1, 2, 3].map((n) => ({
      ref: `${["EA", "SOL", "SEC", "INT", "INF", "DAT"][index]}-00${n}`,
      name: `${discipline} standard ${n}`,
      category: discipline,
      statement:
        `All ${discipline.toLowerCase()} work in scope is governed by control ${n}, ` +
        "which is applied before a build starts and recorded against the solution.",
      rationale: `The design shows ${discipline.toLowerCase()} decisions taken with nothing governing them.`,
      notes: `Proposed from section ${n} of the submitted design.`,
    })),
  })),
};

const expected = proposal.sheets.flatMap((sheet) => sheet.standards);

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(path.join(tmpdir(), "aidp-proposal-"));
const file = path.join(dir, proposalFileName(proposal.organisation));

const bytes = await proposalWorkbook(proposal);
writeFileSync(file, Buffer.from(bytes));
console.log(`\n  wrote ${file}`);

ok("the workbook has bytes", bytes.byteLength > 0, bytes.byteLength);

// ---------------------------------------------------------------------------
// Read it back with the parser that will actually receive it.
//
// Run through the Workers virtualenv rather than whatever `python3` resolves
// to: the parser needs openpyxl, and a check that silently skipped because an
// import failed would be worse than no check.
const workers = path.resolve(here, "../../Workers");
const python = path.join(workers, ".venv/bin/python");

const reader = `
import json, sys
sys.path.insert(0, ${JSON.stringify(workers)})
from aidp.parsing import registers, sheets

book = sheets.read(open("__FILE__", "rb").read())
register = registers.read(
    book.tables,
    sheet_names={t.page_start: (t.caption or "") for t in book.tables},
)
if register is None:
    print(json.dumps({"detected": False, "sheets": book.sheet_count}))
else:
    print(json.dumps({
        "detected": True,
        "sheets": book.sheet_count,
        "hasRequirementsColumn": register.has_requirements_column,
        "incomplete": register.incomplete,
        "standards": [
            {
                "identifier": s.identifier,
                "name": s.name,
                "category": s.category,
                "statement": s.statement,
                "rationale": s.rationale,
                "status": s.status,
                "owner": s.owner,
                "requirements": s.requirements,
            }
            for s in register.standards
        ],
    }))
`;

function parse(target: string) {
  const out = spawnSync(python, ["-I", "-c", reader.replace("__FILE__", target)], {
    encoding: "utf-8",
  });
  if (out.status !== 0) {
    console.log(`  FAIL  the parser could not be run\n${out.stderr || out.stdout}`);
    process.exit(1);
  }
  return JSON.parse(out.stdout.trim()) as Parsed;
}

type Parsed = {
  detected: boolean;
  sheets: number;
  hasRequirementsColumn?: boolean;
  incomplete?: string[];
  standards?: {
    identifier: string;
    name: string;
    category: string;
    statement: string;
    rationale: string;
    status: string;
    owner: string;
    requirements: string[];
  }[];
};

const read = parse(file);

console.log("\nThe worker's register parser, on the file this product hands out");

ok("it is recognised as a register at all", read.detected === true, read);
const standards = read.standards ?? [];

// The check that caught the six-sheet design. Every standard, not the first
// discipline's three.
ok(
  `every proposed standard arrives — all ${expected.length}, not one sheet's worth`,
  standards.length === expected.length,
  `got ${standards.length} of ${expected.length}`,
);

ok(
  "in the order they were written",
  standards.map((s) => s.identifier).join(",") === expected.map((s) => s.ref).join(","),
  standards.map((s) => s.identifier).join(","),
);

ok(
  "each with its name",
  standards.every((s, i) => s.name === expected[i]!.name),
);
ok(
  "each with the statement intact, character for character",
  standards.every((s, i) => s.statement === expected[i]!.statement),
  standards[0]?.statement,
);
ok(
  "each with its rationale",
  standards.every((s, i) => s.rationale === expected[i]!.rationale),
);

// The discipline is the thing a single sheet has to carry in a column, since
// it can no longer be carried by which sheet a row is on.
ok(
  "the discipline survives in Category",
  DISCIPLINES.every((discipline) =>
    standards.some((s) => s.category === discipline),
  ),
  standards.map((s) => s.category).join(" | "),
);

// ---------------------------------------------------------------------------
console.log("\nWhat was deliberately left blank stays blank, and means what it should");

ok(
  "the Requirements column exists, so a filled-in file will be read",
  read.hasRequirementsColumn === true,
);
ok(
  "and nothing was invented to fill it",
  standards.every((s) => s.requirements.length === 0),
  JSON.stringify(standards[0]?.requirements),
);
ok("Owner is left to the customer", standards.every((s) => s.owner === ""));
// registers.py reads a blank Status as "not yet triaged" and defaults it to
// DEFAULT_STATUS — which is the same thing all six of the customer's own
// registers do, and the reason the column is shipped empty.
ok(
  "a blank Status lands on the parser's own default rather than a guess",
  standards.every((s) => s.status === "adopted"),
  standards[0]?.status,
);
ok("no row was dropped as incomplete", (read.incomplete ?? []).length === 0, read.incomplete);

// ---------------------------------------------------------------------------
console.log("\nThe read-me sheet does not pretend to be a register");

// It has no identifier column, so `detect` turns it down and it never competes
// to be the grid that is read. If that ever stops being true, the parser would
// read the read-me and find no standards at all.
ok("the workbook carries the read-me beside the standards", read.sheets >= 2, read.sheets);

// ---------------------------------------------------------------------------
console.log("\nAnd the design this one replaced, so the reason stays checkable");

// The negative control. One sheet per discipline reads better and mirrors the
// customer's own six registers, which is why it was written that way first.
// This is what it would have shipped: a file that uploads without error and
// delivers a sixth of itself. Asserting that in a comment is not the same as
// knowing it, and the day somebody tidies this export back into six sheets they
// should be told by a failing check rather than by a customer.
const sixSheets = new ExcelJS.Workbook();
for (const sheet of proposal.sheets) {
  const tab = sixSheets.addWorksheet(sheet.discipline);
  tab.columns = [
    { header: "Standard ID", key: "id", width: 14 },
    { header: "Standard Name", key: "name", width: 40 },
    { header: "Statement", key: "statement", width: 90 },
  ];
  for (const standard of sheet.standards) {
    tab.addRow({ id: standard.ref, name: standard.name, statement: standard.statement });
  }
}
const sixFile = path.join(dir, "six-sheets.xlsx");
writeFileSync(sixFile, Buffer.from(await sixSheets.xlsx.writeBuffer()));
const sixRead = parse(sixFile);

ok(
  "six sheets still looks like a valid register — which is the trap",
  sixRead.detected === true,
  sixRead,
);
ok(
  `and quietly delivers only the first sheet (${sixRead.standards?.length ?? 0} of ${expected.length})`,
  (sixRead.standards?.length ?? 0) === proposal.sheets[0]!.standards.length,
  sixRead.standards?.length,
);
ok(
  "so the shipped single sheet carries strictly more",
  (read.standards?.length ?? 0) > (sixRead.standards?.length ?? 0),
);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
