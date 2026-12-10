/**
 * The gate that decides whether a compliance assessment runs at all.
 *
 *   npx tsx --env-file=.env.local scripts/verify-screening.mts
 *
 * Four questions, plus the cost. All four "no" and a cost below the
 * organisation's threshold, and the assessment is passed without running —
 * which makes this the one function in the product that can stop a piece of
 * work reaching a reviewer. So what is proved here is mostly the *inability*
 * to do that by accident:
 *
 *   * every combination of answers, exhaustively — 81 of them — and only one
 *     closes the gate;
 *   * an unconfigured threshold, an unanswered cost and a cost at the
 *     boundary;
 *   * a screening that is missing, half-written, or written by a newer build
 *     with a key this one does not know;
 *   * a requestor's stated "yes" overriding the machine, and a stated "no"
 *     being ignored — the asymmetry the booleans force;
 *   * and that the four question names in gate.ts are the four in
 *     screening.py, which is the only thing holding the two languages
 *     together.
 *
 * The live part is a read: the table exists, and whatever screenings the
 * database holds are legible. No model is called, nothing is written and
 * nothing is paid for.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { prisma } from "../src/lib/prisma";
import {
  ANSWERS,
  GATE_QUESTIONS,
  QUESTION_META,
  gate,
  gateSummary,
  readAnswer,
  readAnswers,
  unanswered,
  withStated,
  type Answer,
  type GateQuestion,
  type ScreenedAnswers,
} from "../src/lib/significance/gate";

let passed = 0;
let failed = 0;

const ok = (label: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) === JSON.stringify(want)) {
    passed += 1;
    console.log(`  ok    ${label}`);
  } else {
    failed += 1;
    console.log(
      `  FAIL  ${label}\n          want ${JSON.stringify(want)}\n          got  ${JSON.stringify(got)}`,
    );
  }
};

const okay = (label: string, condition: boolean, detail = "") => {
  if (condition) {
    passed += 1;
    console.log(`  ok    ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${label}` + (detail ? `\n          ${detail}` : ""));
  }
};

const all = (answer: Answer): ScreenedAnswers =>
  Object.fromEntries(GATE_QUESTIONS.map((q) => [q, answer])) as ScreenedAnswers;

const THRESHOLD = 5_000_000;
const UNDER = { estimatedCost: 1_000, threshold: THRESHOLD };

async function main() {
  console.log("\nOnly one arrangement of answers closes the gate");

  // Every combination of three answers across four questions.
  let closed = 0;
  let examined = 0;
  let leaked: string | null = null;
  for (const a of ANSWERS)
    for (const b of ANSWERS)
      for (const c of ANSWERS)
        for (const d of ANSWERS) {
          examined += 1;
          const answers = {
            newTechnology: a,
            decommission: b,
            newStandard: c,
            newLicence: d,
          } as ScreenedAnswers;
          const result = gate(answers, UNDER);
          if (result.decision === "pass") {
            closed += 1;
            if (!(a === "no" && b === "no" && c === "no" && d === "no")) {
              leaked = JSON.stringify(answers);
            }
          }
        }
  ok("all 81 combinations were examined", examined, 81);
  ok("exactly one of them passes without an assessment", closed, 1);
  okay("and it is the one where every answer is no", leaked === null, `leaked on ${leaked}`);

  okay(
    "a single unknown is enough to require the assessment",
    gate({ ...all("no"), decommission: "unknown" }, UNDER).decision === "assess",
  );
  okay(
    "and so is a single yes",
    gate({ ...all("no"), newStandard: "yes" }, UNDER).decision === "assess",
  );

  console.log("\nThe cost");

  ok("all no, cost under the threshold: passed", gate(all("no"), UNDER).decision, "pass");
  ok(
    "all no, cost at the threshold: assessed",
    gate(all("no"), { estimatedCost: THRESHOLD, threshold: THRESHOLD }).decision,
    "assess",
  );
  ok(
    "all no, cost one below the threshold: passed",
    gate(all("no"), { estimatedCost: THRESHOLD - 1, threshold: THRESHOLD }).decision,
    "pass",
  );
  ok(
    "all no, no cost given: assessed",
    gate(all("no"), { estimatedCost: null, threshold: THRESHOLD }).decision,
    "assess",
  );
  ok(
    "all no, no threshold configured: assessed",
    gate(all("no"), { estimatedCost: 1, threshold: null }).decision,
    "assess",
  );
  ok(
    "all no, nothing at all about the cost: assessed",
    gate(all("no")).decision,
    "assess",
  );
  okay(
    "a zero cost is a cost, not a blank",
    gate(all("no"), { estimatedCost: 0, threshold: THRESHOLD }).decision === "pass",
  );
  okay(
    "and a zero threshold is a threshold, not an absence",
    gate(all("no"), { estimatedCost: 0, threshold: 0 }).decision === "assess",
    "0 >= 0 is at the threshold",
  );
  okay(
    "a cost that is not a number is an unanswered cost",
    gate(all("no"), { estimatedCost: Number.NaN, threshold: THRESHOLD }).decision === "assess",
  );

  console.log("\nIt shows its working");

  const five = gate(all("unknown"), { estimatedCost: null, threshold: THRESHOLD });
  ok("every subject is recorded, not just enough to decide", five.reasons.length, 5);
  ok("and all five forced it", five.forcing.length, 5);
  okay(
    "the summary counts them",
    gateSummary(five).includes("on 5 counts"),
    gateSummary(five),
  );
  const one = gate({ ...all("no"), newLicence: "yes" }, UNDER);
  okay("one count reads as a count, not counts", gateSummary(one).includes("on 1 count:"));
  okay(
    "a passed gate says why it passed",
    gateSummary(gate(all("no"), UNDER)).includes("below the governance threshold"),
  );
  okay(
    "the threshold is pinned on the result",
    gate(all("no"), UNDER).threshold === THRESHOLD,
  );
  okay(
    "every reason has a sentence somebody could read at a review board",
    five.reasons.every((reason) => reason.text.length > 30 && reason.text.endsWith(".")),
    JSON.stringify(five.reasons.map((r) => r.text)),
  );
  okay(
    "an unknown never reads as a no",
    five.reasons
      .filter((reason) => reason.subject !== "cost")
      .every((reason) => !reason.text.includes(": no —")),
  );

  console.log("\nWhat a malformed screening amounts to");

  ok("nothing at all", readAnswers(null), all("unknown"));
  ok("an empty object", readAnswers({}), all("unknown"));
  ok("a list", readAnswers([1, 2, 3]), all("unknown"));
  ok("a string", readAnswers("no"), all("unknown"));
  ok(
    "a key this build does not know is dropped, not read",
    readAnswers({ regulatory: "no", newTechnology: "no" }).newTechnology,
    "no",
  );
  ok(
    "and the keys it does know but were not sent stay unknown",
    readAnswers({ newTechnology: "no" }).decommission,
    "unknown",
  );
  ok("a value that is not an answer", readAnswer("No"), "unknown");
  ok("a boolean is not an answer", readAnswer(false), "unknown");
  ok("nor is a null", readAnswer(null), "unknown");
  okay(
    "so a half-written screening is assessed, never passed",
    gate(readAnswers({ newTechnology: "no", decommission: "no" }), UNDER).decision === "assess",
  );
  ok("and a screening that never ran answers nothing", unanswered(), all("unknown"));

  console.log("\nA person's answer, laid over the machine's");

  ok(
    "a stated yes overrides a register lookup that said no",
    withStated(all("no"), { newTechnology: true }).newTechnology,
    "yes",
  );
  ok(
    "a stated false does NOT override — it cannot be told from an unanswered box",
    withStated(all("unknown"), { newTechnology: false }).newTechnology,
    "unknown",
  );
  ok(
    "and never turns a machine yes into a no",
    withStated(all("yes"), {
      newTechnology: false,
      decommission: false,
      newStandard: false,
      newLicence: false,
    }),
    all("yes"),
  );
  okay(
    "so the overlay can only ever make the gate stricter",
    ANSWERS.every((answer) =>
      GATE_QUESTIONS.every((question) => {
        const before = gate(all(answer), UNDER).decision;
        const after = gate(withStated(all(answer), { [question]: true }), UNDER).decision;
        return !(before === "assess" && after === "pass");
      }),
    ),
  );
  ok(
    "an undefined stated answer changes nothing",
    withStated(all("no"), { newStandard: undefined }),
    all("no"),
  );

  console.log("\nThe two languages agree on the questions");

  const python = readFileSync(
    resolve(process.cwd(), "..", "Workers", "aidp", "screening.py"),
    "utf8",
  );
  const declared = python.match(/^QUESTIONS = \(([^)]*)\)/m);
  okay("screening.py declares its question list", Boolean(declared), "QUESTIONS = (...) not found");
  const names = (declared?.[1] ?? "")
    .split(",")
    .map((part) => part.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
  ok("and it is the same list, in the same order", names, [...GATE_QUESTIONS]);
  okay(
    "screening.py never writes a 'no' from a model reading",
    !/answer\(\s*\n?\s*"\w+",\s*\n?\s*NO,\s*\n?\s*"reading"/.test(python),
    "a NO sourced 'reading' would be an inference from prose",
  );
  okay(
    "every question has wording for a screen",
    GATE_QUESTIONS.every(
      (question) =>
        QUESTION_META[question].label.length > 10 &&
        QUESTION_META[question].yes.length > 10 &&
        QUESTION_META[question].earnsNo.length > 10,
    ),
  );

  console.log("\nAgainst the live database");

  const total = await prisma.requestScreening.count();
  okay(`the table is there and holds ${total} screening(s)`, Number.isInteger(total));

  const rows = await prisma.requestScreening.findMany({
    take: 20,
    orderBy: { updatedAt: "desc" },
    select: { state: true, answers: true, described: true, stackRowCount: true },
  });
  okay(
    "every stored screening reads back as four answers",
    rows.every((row) => {
      const read = readAnswers(row.answers);
      return GATE_QUESTIONS.every((question) =>
        (ANSWERS as readonly string[]).includes(read[question]),
      );
    }),
  );
  okay(
    "and no screening that failed claims to have described anything",
    rows.every((row) => row.state !== "failed" || row.described === false),
  );
  okay(
    "no stored 'no' rests on a stack nobody uploaded",
    rows.every((row) => {
      const read = readAnswers(row.answers);
      const stackBacked: GateQuestion[] = ["newTechnology", "newStandard", "newLicence"];
      return row.stackRowCount > 0 || stackBacked.every((q) => read[q] !== "no");
    }),
  );

  const requests = await prisma.architectureRequest.count();
  const unscreened = requests - total;
  console.log(
    `\n  note  ${requests} request(s), ${total} screened — the other ${unscreened} predate ` +
      "this and read as four unknowns, which is the full assessment.",
  );

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
