/**
 * Walk one real technology through a move and an edit, against the live
 * database.
 *
 *   npx tsx --env-file=.env.local scripts/verify-technology-stack.mts
 *
 * The sibling of verify-clause-status.mts, and it proves the same shape of
 * thing about a different kind of row. A clause is a rule and its status says
 * whether the engine judges it; a technology is a *position* and its status
 * says what the engine reports about a design that names it. So what is worth
 * proving is:
 *
 *   * does the screen see the stack at all — the bug this work started from
 *     was 215 rows in the database and nothing on the page,
 *   * is a move recorded with who, when and why,
 *   * are the refusals real — an unknown position, a blank one, no reason, a
 *     move to the position it already holds,
 *   * does an edit of the descriptive columns leave the position alone,
 *   * and is the history the screen shows the whole history, the workbook's
 *     own `ingested` row included.
 *
 * Everything is restored in `finally`, and the restore is re-read rather than
 * assumed. No model is called and nothing is paid for.
 */
import { prisma } from "../src/lib/prisma";
import {
  TechnologyRefused,
  reviseTechnology,
  setTechnologyStatus,
  stackForDocument,
} from "../src/lib/ingest/technologies";

let passed = 0;
let failed = 0;

const ok = (label: string, got: unknown, want: unknown) => {
  const same = JSON.stringify(got) === JSON.stringify(want);
  if (same) {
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
    console.log(`  FAIL  ${label}${detail ? `\n          ${detail}` : ""}`);
  }
};

async function refuses(label: string, run: () => Promise<unknown>) {
  try {
    await run();
    failed += 1;
    console.log(`  FAIL  ${label} — it was allowed`);
  } catch (error) {
    if (error instanceof TechnologyRefused) {
      passed += 1;
      console.log(`  ok    ${label}  ("${error.message}")`);
    } else {
      failed += 1;
      console.log(`  FAIL  ${label} — refused for the wrong reason: ${String(error)}`);
    }
  }
}

const BY = "verify-technology-stack";

let technologyId: string | null = null;
let originalStatus = "";
let originalNotes = "";

try {
  const admin = await prisma.membership.findFirst({
    where: { role: "owner" },
    select: { userId: true, organisationId: true },
  });
  if (!admin) throw new Error("no administrator in any organisation");

  const document = await prisma.document.findFirst({
    where: { organisationId: admin.organisationId, role: "technology" },
    select: { id: true, title: true },
  });
  if (!document) throw new Error("no technology stack uploaded in this organisation");

  // ---- the screen sees the stack -----------------------------------------
  const stack = await stackForDocument(admin.userId, document.id);
  okay(
    `the stack screen reads rows out of "${document.title}"`,
    stack.length > 0,
    `${stack.length} rows`,
  );

  const stored = await prisma.technology.count({ where: { documentId: document.id } });
  ok("and reads every one of them, not a page", stack.length, stored);

  const positions = { adopt: 0, trial: 0, assess: 0, hold: 0 };
  for (const row of stack) positions[row.status] += 1;
  console.log(
    `\n  ${document.title}\n  ${stack.length} technologies — ` +
      `${positions.adopt} adopt, ${positions.trial} trial, ${positions.assess} assess, ${positions.hold} hold\n`,
  );

  okay(
    "every row carries a position the vocabulary holds",
    stack.every((row) => ["adopt", "trial", "assess", "hold"].includes(row.status)),
  );
  okay(
    "and the workbook's own reading is kept as history",
    stack.every((row) => row.history.some((change) => change.source === "ingested")),
    `${stack.filter((r) => !r.history.some((c) => c.source === "ingested")).length} rows without one`,
  );
  okay(
    "nothing is marked edited before anybody has edited anything",
    stack.every((row) => row.edited === null),
  );

  // A row on hold is the interesting one: it is what an assessment raises.
  const subject = stack.find((row) => row.status === "hold") ?? stack[0];
  if (!subject) throw new Error("no technology to work with");
  technologyId = subject.id;
  originalStatus = subject.status;
  originalNotes = subject.notes;
  console.log(`  working on "${subject.name}" (${subject.status})\n`);

  // ---- the refusals, before anything has moved ---------------------------
  await refuses("a position the vocabulary does not hold is refused", () =>
    setTechnologyStatus(admin.userId, subject.id, "retired", "tidying", BY),
  );
  await refuses("so is a blank one, rather than defaulting to assess", () =>
    setTechnologyStatus(admin.userId, subject.id, "", "tidying", BY),
  );
  await refuses("a move with no reason is refused", () =>
    setTechnologyStatus(admin.userId, subject.id, "adopt", "   ", BY),
  );
  await refuses("and so is a move to the position it already holds", () =>
    setTechnologyStatus(admin.userId, subject.id, subject.status, "no change", BY),
  );

  const unmoved = await prisma.technology.findUnique({
    where: { id: subject.id },
    select: { status: true },
  });
  ok("none of which moved it", unmoved?.status, originalStatus);

  // ---- the move ----------------------------------------------------------
  const target = subject.status === "adopt" ? "hold" : "adopt";
  const moved = await setTechnologyStatus(
    admin.userId,
    subject.id,
    target,
    "Verification run — estate confirmed the migration is complete.",
    BY,
  );
  ok("moving reports the move it made", [moved.from, moved.to], [originalStatus, target]);

  const after = await prisma.technology.findUnique({
    where: { id: subject.id },
    select: { status: true, name: true },
  });
  ok("the technology holds its new position", after?.status, target);
  ok("and the name — its identity — is untouched", after?.name, subject.name);

  // ---- the record --------------------------------------------------------
  const changes = await prisma.technologyChange.findMany({
    where: { technologyId: subject.id, source: "edited" },
    orderBy: { createdAt: "desc" },
    select: { from: true, to: true, note: true, byId: true, byName: true, source: true },
  });
  ok("the move is recorded", changes.length, 1);
  ok("with where it came from and went to", [changes[0]?.from, changes[0]?.to], [originalStatus, target]);
  okay("with who made it", changes[0]?.byId === admin.userId, `byId ${changes[0]?.byId}`);
  okay(
    "and why",
    (changes[0]?.note ?? "").includes("estate confirmed"),
    changes[0]?.note,
  );
  ok("marked as a person's doing, not the workbook's", changes[0]?.source, "edited");

  // ---- what the screen shows now -----------------------------------------
  const listed = (await stackForDocument(admin.userId, document.id)).find(
    (row) => row.id === subject.id,
  );
  ok("the screen shows the new position", listed?.status, target);
  okay(
    "and marks the row as edited, so a closed row says so",
    listed?.edited !== null && listed?.edited !== undefined,
    JSON.stringify(listed?.edited ?? null),
  );
  okay(
    "keeping the workbook's original reading beside it",
    (listed?.history ?? []).some((change) => change.source === "ingested"),
    JSON.stringify(listed?.history ?? []),
  );

  // ---- an edit leaves the position alone ---------------------------------
  await refuses("an edit that changes nothing is refused", () =>
    reviseTechnology(admin.userId, subject.id, {}),
  );

  await reviseTechnology(admin.userId, subject.id, {
    notes: "Verification run — note set by verify-technology-stack.",
  });
  const edited = await prisma.technology.findUnique({
    where: { id: subject.id },
    select: { notes: true, status: true },
  });
  okay(
    "a descriptive edit lands",
    (edited?.notes ?? "").includes("verify-technology-stack"),
    edited?.notes,
  );
  ok("and does not move the position", edited?.status, target);
  ok(
    "nor is it recorded as a move — only positions are",
    await prisma.technologyChange.count({ where: { technologyId: subject.id, source: "edited" } }),
    1,
  );

  // ---- and back ----------------------------------------------------------
  await setTechnologyStatus(
    admin.userId,
    subject.id,
    originalStatus,
    "Verification run — putting it back.",
    BY,
  );
  ok(
    "the record is append-only — both moves are kept",
    await prisma.technologyChange.count({ where: { technologyId: subject.id, source: "edited" } }),
    2,
  );
} finally {
  if (technologyId) {
    await prisma.technology.updateMany({
      where: { id: technologyId },
      data: { status: originalStatus, notes: originalNotes },
    });
    await prisma.technologyChange.deleteMany({ where: { byName: BY } });

    const restored = await prisma.technology.findUnique({
      where: { id: technologyId },
      select: { status: true, notes: true },
    });
    const left = await prisma.technologyChange.count({
      where: { technologyId, source: "edited" },
    });
    console.log(
      `\n  restored: position is "${restored?.status}", ${left} edited change row(s) left behind`,
    );
    if (restored?.status !== originalStatus || restored?.notes !== originalNotes || left !== 0) {
      failed += 1;
    }
  }

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  if (failed) process.exitCode = 1;
}
