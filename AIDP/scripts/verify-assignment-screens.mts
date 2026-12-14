/**
 * The assignment screens, fetched the way a browser fetches them.
 *
 * `verify-assignments.mts` proves the rules; this proves they reach a page.
 * The two failures it exists to catch are the ones a library test cannot see:
 * a panel that throws, which renders a 500 rather than a stack trace, and a
 * panel that renders empty because the page never loaded what it needed.
 *
 * What this can and cannot see is worth stating. `AssignmentPanel` is a Client
 * Component, so a response carries its *props* in the flight payload rather
 * than its rendered markup — the architect's name arrives as a string in the
 * stream and is drawn into a pill in the browser, where nothing here is
 * looking. So every check below is on what the server decided and sent, never
 * on what the browser will make of it.
 *
 * Needs the app running:  npm run dev
 * Run with:  npx tsx --env-file=.env.local scripts/verify-assignment-screens.mts
 */
import { prisma } from "../src/lib/prisma";
import { provisionAccount } from "../src/lib/access/provision";
import type { Access } from "../src/lib/access/gate";
import { assign } from "../src/lib/ingest/assignments";

const BASE = process.env.BASE_URL ?? "http://localhost:3000";
const TAG = `zz-assign-ui-${Date.now()}`;
const PASSWORD = "a-throwaway-password";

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

try {
  await fetch(`${BASE}/sign-in`, { redirect: "manual" });
} catch {
  console.log(`Nothing is serving ${BASE}. Start it with \`npm run dev\` and run this again.`);
  process.exit(2);
}

async function signIn(email: string): Promise<string> {
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  if (res.status !== 200) throw new Error(`sign-in failed: ${res.status}`);
  return (res.headers.getSetCookie() ?? []).map((c) => c.split(";")[0]).join("; ");
}

async function get(path: string, cookie: string) {
  const res = await fetch(`${BASE}${path}`, { headers: { cookie }, redirect: "manual" });
  return { status: res.status, body: await res.text() };
}

const org = await prisma.organisation.create({ data: { name: "ZZ Assign UI", slug: TAG } });

async function member(suffix: string, name: string, role: "owner" | "architect" | "member") {
  const email = `${TAG}-${suffix}@test.invalid`;
  const account = await provisionAccount({ email, name, company: "ZZ Assign UI", password: PASSWORD });
  await prisma.membership.create({
    data: { userId: account.userId, organisationId: org.id, role },
  });
  await prisma.rosterEntry.create({
    data: { organisationId: org.id, email, status: "active", role, userId: account.userId },
  });
  return { id: account.userId, email, name };
}

try {
  const owner = await member("owner", "Nitin Owner", "owner");
  const priya = await member("priya", "Priya Architect", "architect");
  const bilal = await member("bilal", "Bilal Teammate", "member");

  // A standard in the library and a design in the project, because the home
  // page's greeting and its second panel are both conditional: with no
  // standards it says so and nothing else, and with no activity anywhere it
  // draws no panels at all. Neither state is what this script is about.
  await prisma.document.create({
    data: {
      organisationId: org.id,
      role: "reference",
      title: `${TAG} standard`,
      storageKey: `${TAG}/standard.pdf`,
      sha256: `${TAG}-standard`,
      byteSize: 1,
      status: "ready",
    },
  });
  const project = await prisma.project.create({
    data: { organisationId: org.id, name: `${TAG} project`, createdById: bilal.id },
  });
  await prisma.document.create({
    data: {
      organisationId: org.id,
      projectId: project.id,
      role: "design",
      title: `${TAG} design`,
      storageKey: `${TAG}/design.pdf`,
      sha256: `${TAG}-design`,
      byteSize: 1,
      status: "ready",
      uploadedById: bilal.id,
    },
  });
  const request = await prisma.architectureRequest.create({
    data: {
      organisationId: org.id,
      projectId: project.id,
      reference: "AR-0001",
      title: "Payments Rewrite",
      state: "reported",
      requestedById: bilal.id,
      requestedByName: bilal.name,
    },
  });

  const asOwner = {
    user: { id: owner.id, name: owner.name, email: owner.email },
    organisation: { id: org.id, name: org.name, slug: org.slug, role: "owner" },
  } as Access;

  const ownerCookie = await signIn(owner.email);
  const priyaCookie = await signIn(priya.email);
  const bilalCookie = await signIn(bilal.email);

  // ---------------------------------------------------------------------------
  console.log("\nThe panel, before anybody is assigned");

  const before = await get(`/dashboard/requests/${request.id}`, ownerCookie);
  ok("the request page renders", before.status === 200, before.status);
  ok(
    "and says nobody has been named",
    before.body.includes("Nobody has been named"),
  );
  ok(
    "the architect is offered as a candidate",
    before.body.includes("Priya Architect"),
  );
  ok(
    "and whoever raised it is not",
    !before.body.includes("Bilal Teammate"),
  );

  // ---------------------------------------------------------------------------
  console.log("\nAnd after");

  await assign(asOwner, request.id, priya.id, "She wrote the data standard.");

  const after = await get(`/dashboard/requests/${request.id}`, ownerCookie);
  ok("it still renders", after.status === 200, after.status);
  ok("the assignee reaches the page", after.body.includes("Priya Architect"));
  ok("so does the reason they were chosen", after.body.includes("She wrote the data standard."));
  ok("and who routed it", after.body.includes("Nitin Owner"));

  const asRequestor = await get(`/dashboard/requests/${request.id}`, bilalCookie);
  ok("the requestor sees who is reviewing their work", asRequestor.status === 200);
  ok("by name", asRequestor.body.includes("Priya Architect"));
  ok(
    "but is not handed the control",
    asRequestor.body.includes('"mayAssign":false') ||
      asRequestor.body.includes("mayAssign\\\":false"),
    "flight payload did not carry mayAssign",
  );

  // ---------------------------------------------------------------------------
  console.log("\nThe band on the architect's own home page");

  const hers = await get("/dashboard", priyaCookie);
  ok("her dashboard renders", hers.status === 200, hers.status);
  ok("the band is there", hers.body.includes("Assigned to you"));
  ok("carrying the request", hers.body.includes("AR-0001"));
  ok("and the greeting says so", hers.body.includes("1 review is assigned to you"));

  const theirs = await get("/dashboard", bilalCookie);
  ok("a colleague with no assignments renders too", theirs.status === 200, theirs.status);
  ok("without the band", !theirs.body.includes("Assigned to you"));
  ok(
    "and the panel that was never personal now says so",
    theirs.body.includes("Waiting on your team"),
  );
} finally {
  await prisma.organisation.deleteMany({ where: { slug: { startsWith: TAG } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: TAG } } });
}

console.log(`\n${pass} passed, ${fail} failed`);
await prisma.$disconnect();
process.exit(fail === 0 ? 0 : 1);
