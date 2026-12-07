/**
 * Does the reference library actually come out as a file?
 *
 * Asks the real route over HTTP as a real signed-in person, because the export
 * is a Route Handler that takes a direct GET and the dashboard layout's guard
 * does not run in front of one — checking `libraryExport` alone would be
 * checking the half that was never in doubt.
 *
 * What is worth proving:
 *
 *   * a member gets the workbook, not a refusal (reading the library is not an
 *     administrator's privilege; curating it is),
 *   * the clauses in it are this organisation's, with their status, category
 *     and requirements intact,
 *   * a suspended clause carries who set it aside and why,
 *   * the control is on the library screen and on a standard's own page,
 *   * `?document=` of another customer's standard is a 404, not their data,
 *   * and an assessed design is not exportable as a standard.
 *
 * Creates a throwaway organisation with one register-shaped standard, and
 * deletes it afterwards. No model is called and nothing is paid for.
 *
 * Run with:  npx tsx --env-file=.env.local scripts/verify-standards-export.mts
 */
import ExcelJS from "exceljs";
import { prisma } from "../src/lib/prisma";
import { provisionAccount } from "../src/lib/access/provision";
import { OWNER, MEMBER } from "../src/lib/access/roles";

const BASE = process.env.BASE_URL ?? "http://localhost:3000";
const TAG = "zz-export";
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

type Sheet = { name: string; rows: Record<string, string>[] };

/** The workbook as rows keyed by their header, which is how the file reads. */
async function download(cookie: string, query = ""): Promise<{
  status: number;
  type: string;
  disposition: string;
  sheets: Sheet[];
}> {
  const res = await fetch(`${BASE}/api/documents/export${query}`, {
    headers: { cookie, origin: BASE },
  });
  const type = res.headers.get("content-type") ?? "";
  const disposition = res.headers.get("content-disposition") ?? "";
  if (!type.includes("spreadsheet")) {
    return { status: res.status, type, disposition, sheets: [] };
  }
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await res.arrayBuffer());
  const sheets = workbook.worksheets.map((sheet) => {
    const headers = (sheet.getRow(1).values as unknown[]).map((v) => String(v ?? ""));
    const rows: Record<string, string>[] = [];
    sheet.eachRow((row, index) => {
      if (index === 1) return;
      const values = row.values as unknown[];
      const entry: Record<string, string> = {};
      headers.forEach((header, column) => {
        if (!header) return;
        entry[header] = String(values[column] ?? "");
      });
      rows.push(entry);
    });
    return { name: sheet.name, rows };
  });
  return { status: res.status, type, disposition, sheets };
}

const org = await prisma.organisation.create({
  data: { name: "ZZ Export Co", slug: `${TAG}-${Date.now()}` },
});
const other = await prisma.organisation.create({
  data: { name: "ZZ Somebody Else", slug: `${TAG}-other-${Date.now()}` },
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

  // One register-shaped standard: identifier on the section, content on the
  // clause, the register's own columns in `sourceRefs` — the shape
  // Workers/aidp/parsing/registers.py writes.
  const standard = await prisma.document.create({
    data: {
      organisationId: org.id,
      title: "ZZ Security Standards",
      storageKey: `${TAG}/security.xlsx`,
      byteSize: 1,
      sha256: `${TAG}-security`,
      docCode: "DOC-SEC-STD",
      version: "V-1.0",
      role: "reference",
      status: "ready",
      sensitivity: "internal",
      pageCount: 3,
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
                  statement: "All human access to production must use multi-factor authentication.",
                  rationale: "Passwords alone are routinely replayed.",
                  requirements: ["MFA on every administrative account", "No shared accounts"],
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
    include: { sections: { include: { clauses: true } } },
  });

  const suspended = standard.sections
    .flatMap((section) => section.clauses)
    .find((clause) => clause.status === "suspended")!;
  await prisma.clauseStatusChange.create({
    data: {
      clauseId: suspended.id,
      organisationId: org.id,
      from: "active",
      to: "suspended",
      reason: "Rotation is handled by the platform now.",
      byName: "Boss",
      byId: boss.userId,
    },
  });

  // A design in the same organisation. It must not appear as a standard.
  await prisma.document.create({
    data: {
      organisationId: org.id,
      title: "ZZ Payments Design",
      role: "assessed",
      status: "ready",
      storageKey: `${TAG}/design.pdf`,
      byteSize: 1,
      sha256: `${TAG}-design`,
    },
  });

  // Another customer's standard, for the cross-organisation check.
  const theirs = await prisma.document.create({
    data: {
      organisationId: other.id,
      title: "ZZ Their Standards",
      role: "reference",
      status: "ready",
      storageKey: `${TAG}/theirs.xlsx`,
      byteSize: 1,
      sha256: `${TAG}-theirs`,
    },
  });

  console.log("\n1. A MEMBER exports the whole library");
  const staffCookie = await signIn(staffEmail);
  const whole = await download(staffCookie);
  ok("answered with a workbook", whole.status === 200 && whole.sheets.length === 2, `${whole.status} ${whole.type}`);
  ok("named for download", /attachment; filename=".*\.xlsx"/.test(whole.disposition), whole.disposition);

  const shelf = whole.sheets.find((sheet) => sheet.name === "Standards")!;
  const clauses = whole.sheets.find((sheet) => sheet.name === "Clauses")!;
  ok("one row per standard, the design left out", shelf.rows.length === 1, JSON.stringify(shelf.rows.map((r) => r.Standard)));
  ok("the standard's own identifiers", shelf.rows[0]?.Code === "DOC-SEC-STD" && shelf.rows[0]?.Version === "V-1.0", JSON.stringify(shelf.rows[0]));
  ok("counts its clauses and what is suspended", shelf.rows[0]?.Clauses === "2" && shelf.rows[0]?.Suspended === "1", JSON.stringify(shelf.rows[0]));

  ok("both clauses are there", clauses.rows.length === 2, String(clauses.rows.length));
  const mfa = clauses.rows.find((row) => row.Clause === "SEC-001");
  ok("cited by the section's number", Boolean(mfa), JSON.stringify(clauses.rows.map((r) => r.Clause)));
  ok("carries the register's category", mfa?.Category === "Identity", mfa?.Category);
  ok("carries the statement", /multi-factor/i.test(mfa?.Statement ?? ""), mfa?.Statement);
  ok(
    "carries the requirements, numbered",
    (mfa?.Requirements ?? "").includes("1. MFA on every administrative account") &&
      (mfa?.Requirements ?? "").includes("2. No shared accounts"),
    mfa?.Requirements,
  );
  ok("register status kept apart from clause status", mfa?.Status === "Active" && mfa?.["Register status"] === "Approved", JSON.stringify(mfa));
  ok("says which standard it came from", mfa?.Standard === "ZZ Security Standards", mfa?.Standard);

  const rotation = clauses.rows.find((row) => row.Clause === "SEC-002");
  ok("a suspended clause says so", rotation?.Status === "Suspended", rotation?.Status);
  ok(
    "and says who set it aside, and why",
    rotation?.["Status changed by"] === "Boss" && /platform now/.test(rotation?.["Status reason"] ?? "") && /^\d{4}-\d{2}-\d{2}$/.test(rotation?.["Status changed"] ?? ""),
    JSON.stringify(rotation),
  );

  console.log("\n2. An ADMINISTRATOR exports one standard");
  const bossCookie = await signIn(bossEmail);
  const single = await download(bossCookie, `?document=${standard.id}`);
  ok("answered with a workbook", single.status === 200, String(single.status));
  ok("named for that standard", /ZZ Security Standards/.test(single.disposition), single.disposition);
  ok("only that standard on the shelf", single.sheets.find((s) => s.name === "Standards")!.rows.length === 1);

  console.log("\n3. Another customer's standard, and a design");
  const refused = await download(staffCookie, `?document=${theirs.id}`);
  ok("404, not their clauses", refused.status === 404 && refused.sheets.length === 0, String(refused.status));
  const design = await prisma.document.findFirst({ where: { organisationId: org.id, role: "assessed" } });
  const asDesign = await download(staffCookie, `?document=${design!.id}`);
  ok("a design is not a standard", asDesign.status === 404, String(asDesign.status));

  console.log("\n4. The control is actually on the library screen");
  const screen = await fetch(`${BASE}/dashboard/documents`, { headers: { cookie: staffCookie } });
  const html = await screen.text();
  ok("the library screen renders", screen.status === 200, String(screen.status));
  ok("offers the whole shelf", html.includes("/api/documents/export") && /Export all/.test(html));
  const page = await fetch(`${BASE}/dashboard/documents/${standard.id}`, { headers: { cookie: staffCookie } });
  const standardHtml = await page.text();
  ok("the standard's own page renders", page.status === 200, String(page.status));
  ok(
    "offers this standard alone",
    standardHtml.includes(`/api/documents/export?document=${standard.id}`),
  );

  console.log("\n5. Nobody signed in");
  const anonymous = await fetch(`${BASE}/api/documents/export`);
  ok("refused", anonymous.status === 403, String(anonymous.status));
} finally {
  await prisma.organisation.deleteMany({ where: { id: { in: [org.id, other.id] } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: TAG } } });
  await prisma.$disconnect();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
