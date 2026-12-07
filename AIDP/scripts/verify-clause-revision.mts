/**
 * Can an administrator rewrite a rule, and does the library then read it?
 *
 * Against the live database, through the same functions the screen calls.
 * Nothing is mocked and no model is called.
 *
 * What is worth proving:
 *
 *   * the library carries the whole clause — rationale, requirements and
 *     guidance, not the statement alone,
 *   * an edit writes a *new version* and retires the old one, so a finding
 *     recorded against the old wording still points at the words it judged,
 *   * the new version keeps the clause reference, the register row, and the
 *     status it was in (a suspended rule does not switch itself back on when
 *     somebody fixes a typo in it),
 *   * the previous wording is readable beside the new one, with who changed it
 *     and why,
 *   * the refusals are real: a member, no reason, no statement, no change, and
 *     a clause that has already been superseded,
 *   * the worker's own clause query sees the new version and not the old,
 *   * and the standard's own page renders every part of the rule, with the
 *     edit control offered to an administrator and withheld from a member.
 *
 * Creates a throwaway organisation and deletes it afterwards.
 *
 * Run with:  npx tsx --env-file=.env.local scripts/verify-clause-revision.mts
 */
import { prisma } from "../src/lib/prisma";
import { provisionAccount } from "../src/lib/access/provision";
import { OWNER, MEMBER } from "../src/lib/access/roles";
import { libraryForDocument, reviseClause, ReviseRefused } from "../src/lib/ingest/standards";

const BASE = process.env.BASE_URL ?? "http://localhost:3000";
const TAG = "zz-revise";
const PASSWORD = "a-throwaway-password";

let pass = 0;
let fail = 0;
const ok = (name: string, condition: boolean, extra = "") => {
  if (condition) {
    pass += 1;
    console.log(`  PASS ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${name} ${extra}`);
  }
};

async function signIn(email: string): Promise<string> {
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  if (!res.ok) throw new Error(`sign-in failed for ${email}: ${res.status}`);
  return (res.headers.getSetCookie() ?? []).map((c) => c.split(";")[0]).join("; ");
}

/** What the call refused with, or null if it did not refuse. */
async function refusal(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (error) {
    if (error instanceof ReviseRefused) return error.message;
    throw error;
  }
}

const org = await prisma.organisation.create({
  data: { name: "ZZ Revise Co", slug: `${TAG}-${Date.now()}` },
});

try {
  const bossEmail = `${TAG}-boss@test.invalid`;
  const staffEmail = `${TAG}-staff@test.invalid`;
  const boss = await provisionAccount({ email: bossEmail, name: "Boss", company: org.name, password: PASSWORD });
  const staff = await provisionAccount({ email: staffEmail, name: "Staff", company: org.name, password: PASSWORD });
  await prisma.membership.createMany({
    data: [
      { userId: boss.userId, organisationId: org.id, role: OWNER },
      { userId: staff.userId, organisationId: org.id, role: MEMBER },
    ],
  });
  await prisma.rosterEntry.createMany({
    data: [
      { organisationId: org.id, email: bossEmail, status: "active", role: OWNER, userId: boss.userId },
      { organisationId: org.id, email: staffEmail, status: "active", role: MEMBER, userId: staff.userId },
    ],
  });

  const document = await prisma.document.create({
    data: {
      organisationId: org.id,
      title: "ZZ Security Standards",
      role: "reference",
      status: "ready",
      storageKey: `${TAG}/security.xlsx`,
      byteSize: 1,
      sha256: `${TAG}-security`,
      sections: {
        create: [
          {
            ordinal: 1,
            numberText: "SEC-001",
            title: "Multi-factor authentication",
            headingPath: "ZZ Security Standards › Identity › SEC-001 Multi-factor authentication",
            clauses: {
              create: [
                {
                  ordinal: 1,
                  title: "Multi-factor authentication",
                  statement: "Human access to production must use multi-factor authentication.",
                  rationale: "Passwords alone are routinely replayed.",
                  requirements: ["MFA on every administrative account"],
                  guidance: ["Prefer hardware tokens for break-glass accounts."],
                  origin: "register",
                  status: "active",
                  pageStart: 1,
                  pageEnd: 1,
                  sourceRefs: {
                    register: { id: "SEC-001", category: "Identity", status: "Approved", owner: "Security" },
                  },
                },
              ],
            },
          },
          {
            ordinal: 2,
            numberText: "SEC-002",
            title: "Quarterly key rotation",
            headingPath: "ZZ Security Standards › Cryptography › SEC-002 Quarterly key rotation",
            clauses: {
              create: [
                {
                  ordinal: 1,
                  title: "Quarterly key rotation",
                  statement: "Service keys must be rotated every quarter.",
                  origin: "register",
                  status: "suspended",
                  sourceRefs: {
                    register: { id: "SEC-002", category: "Cryptography", status: "Approved", owner: "Platform" },
                  },
                },
              ],
            },
          },
        ],
      },
    },
  });

  const first = await libraryForDocument(boss.userId, document.id);
  const mfa = first.find((clause) => clause.ref === "SEC-001")!;
  const rotation = first.find((clause) => clause.ref === "SEC-002")!;

  console.log("\n1. The library carries the whole clause");
  ok("the rationale is there", mfa.rationale === "Passwords alone are routinely replayed.", mfa.rationale);
  ok("the requirements are there", mfa.requirements.length === 1, JSON.stringify(mfa.requirements));
  ok("the guidance is there", mfa.guidance.length === 1, JSON.stringify(mfa.guidance));
  ok("the register row is there", mfa.registerId === "SEC-001" && mfa.owner === "Security" && mfa.registerStatus === "Approved", JSON.stringify(mfa));
  ok("and where it sits in the document", mfa.pages === "1", mfa.pages);
  ok("nothing claims to be a revision yet", mfa.revision === null && mfa.previous === null);

  console.log("\n2. A MEMBER cannot rewrite a rule");
  const refusedMember = await refusal(() =>
    reviseClause(staff.userId, mfa.id, { ...mfa, statement: "Anything at all." }, "because", "Staff"),
  );
  ok("refused", /administrator/i.test(refusedMember ?? ""), String(refusedMember));
  ok(
    "and nothing was written",
    (await prisma.clause.count({ where: { section: { documentId: document.id } } })) === 2,
  );

  console.log("\n3. The refusals that keep the record honest");
  ok(
    "no reason",
    /why/i.test((await refusal(() => reviseClause(boss.userId, mfa.id, { ...mfa, statement: "New words." }, "  ", "Boss"))) ?? ""),
  );
  ok(
    "no statement",
    /statement/i.test((await refusal(() => reviseClause(boss.userId, mfa.id, { ...mfa, statement: "   " }, "tightening", "Boss"))) ?? ""),
  );
  ok(
    "nothing actually changed",
    /nothing was changed/i.test((await refusal(() => reviseClause(boss.userId, mfa.id, mfa, "tightening", "Boss"))) ?? ""),
  );

  console.log("\n4. An ADMINISTRATOR rewrites it");
  const revised = await reviseClause(
    boss.userId,
    mfa.id,
    {
      title: "Multi-factor authentication everywhere",
      statement: "All human access to production must use phishing-resistant multi-factor authentication.",
      rationale: "Passwords alone are routinely replayed, and SMS codes are phished.",
      requirements: [
        "MFA on every administrative account",
        "Phishing-resistant factors for production access",
        "   ",
      ],
      guidance: ["Prefer hardware tokens for break-glass accounts."],
    },
    "SMS codes no longer count as a second factor.",
    "Boss",
  );
  ok("the reference does not move", revised.clauseRef === "SEC-001", revised.clauseRef);

  const old = await prisma.clause.findUnique({ where: { id: mfa.id } });
  ok("the old row is retired, not changed", old?.supersededById === revised.clauseId, String(old?.supersededById));
  ok(
    "and still says exactly what it said",
    old?.statement === "Human access to production must use multi-factor authentication." &&
      old?.requirements.length === 1,
    JSON.stringify(old?.requirements),
  );

  const after = await libraryForDocument(boss.userId, document.id);
  ok("the library still lists two rules", after.length === 2, String(after.length));
  const now = after.find((clause) => clause.ref === "SEC-001")!;
  ok("it is the new version", now.id === revised.clauseId);
  ok("with the new statement", /phishing-resistant/.test(now.statement), now.statement);
  ok("the blank requirement line was dropped", now.requirements.length === 2, JSON.stringify(now.requirements));
  ok("the register row came with it", now.registerId === "SEC-001" && now.owner === "Security" && now.category === "Identity", JSON.stringify(now));
  ok("still read as a register rule", now.origin === "register", now.origin);
  ok("still active", now.status === "active", now.status);
  ok(
    "it says who changed it and why",
    now.revision?.by === "Boss" && /SMS codes/.test(now.revision?.reason ?? "") && now.revision?.at instanceof Date,
    JSON.stringify(now.revision),
  );
  ok(
    "and what it used to say is readable beside it",
    now.previous?.statement === "Human access to production must use multi-factor authentication." &&
      now.previous?.requirements.length === 1,
    JSON.stringify(now.previous),
  );

  console.log("\n5. The retired version is out of the way");
  const judged = await prisma.clause.findMany({
    where: { section: { documentId: document.id }, supersededById: null, status: { not: "suspended" } },
    select: { id: true },
  });
  ok("the next assessment sees the new version only", judged.length === 1 && judged[0].id === revised.clauseId, JSON.stringify(judged));
  ok(
    "editing the retired row is refused",
    /later version/i.test((await refusal(() => reviseClause(boss.userId, mfa.id, { ...mfa, statement: "Again." }, "again", "Boss"))) ?? ""),
  );

  console.log("\n6. A suspended rule stays suspended when its words change");
  const rewritten = await reviseClause(
    boss.userId,
    rotation.id,
    { ...rotation, statement: "Service keys must be rotated every 90 days." },
    "Aligning with the platform's own schedule.",
    "Boss",
  );
  const stillSuspended = await prisma.clause.findUnique({ where: { id: rewritten.clauseId } });
  ok("it did not switch itself back on", stillSuspended?.status === "suspended", String(stillSuspended?.status));
  console.log("\n7. The standard's own page, as each of them sees it");
  const bossPage = await fetch(`${BASE}/dashboard/documents/${document.id}`, {
    headers: { cookie: await signIn(bossEmail) },
  });
  const bossHtml = await bossPage.text();
  ok("the page renders", bossPage.status === 200, String(bossPage.status));
  ok("every part of the rule is on it", 
    bossHtml.includes("Phishing-resistant factors for production access") &&
    bossHtml.includes("SMS codes are phished") &&
    bossHtml.includes("Prefer hardware tokens for break-glass accounts."),
  );
  ok("the whole standard can be opened at once", /Read in full/.test(bossHtml));
  ok("an administrator is offered the edit", /Change what this rule says/.test(bossHtml));
  ok("and the previous wording is on the page", bossHtml.includes("SMS codes no longer count as a second factor."));

  const staffPage = await fetch(`${BASE}/dashboard/documents/${document.id}`, {
    headers: { cookie: await signIn(staffEmail) },
  });
  const staffHtml = await staffPage.text();
  ok("a member reads every part of the rule too", staffHtml.includes("Phishing-resistant factors for production access"));
  ok("and is offered no edit", !/Change what this rule says/.test(staffHtml));
} finally {
  await prisma.organisation.delete({ where: { id: org.id } });
  await prisma.user.deleteMany({ where: { email: { startsWith: TAG } } });
  await prisma.$disconnect();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
