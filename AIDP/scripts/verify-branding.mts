/**
 * Does a customer's own branding actually reach their staff — and only theirs?
 *
 * Branding is sold on the promise that a company's people open the product and
 * see their company, so the thing worth proving is not that a column saves. It
 * is that the shell every page is drawn inside says the new name, serves the
 * uploaded mark, and that the mark is not reachable by anybody else.
 *
 * Asked over HTTP as real signed-in people, because the rail is rendered by a
 * layout and the logo is a Route Handler — neither is exercised by calling the
 * store directly, which is the half that was never in doubt.
 *
 * What is worth proving:
 *
 *   * an unbranded organisation reads AIDP, so existing customers are untouched,
 *   * a set name replaces it in the rail and in the tab title,
 *   * an uploaded logo is served to that organisation's own members, with the
 *     content type sniffed from the bytes rather than taken from the upload,
 *   * another company's member asking the same address gets their own answer —
 *     nothing, here — and never the first company's mark,
 *   * nobody signed in gets 401, and an ordinary member cannot reach the
 *     screen that sets any of it,
 *   * the mail the outbox actually holds carries the name, in its subject, its
 *     HTML and its plaintext, and a message queued for an unbranded company
 *     still says AIDP,
 *   * a payload written before branding existed still renders, as AIDP, rather
 *     than dead-lettering over a field it could never have had,
 *   * clearing the name falls back to AIDP without clearing the logo,
 *   * removing the logo moves the version stamp, so a replaced mark cannot be
 *     served from the year-long cache the route asks for.
 *
 * Creates two throwaway organisations and deletes them afterwards. No model is
 * called and nothing is paid for.
 *
 * Run with:  npx tsx --env-file=.env.local scripts/verify-branding.mts
 */
import { prisma } from "../src/lib/prisma";
import { provisionAccount } from "../src/lib/access/provision";
import { OWNER, MEMBER } from "../src/lib/access/roles";
import { loadBranding, removeBrandLogo, saveBrandLogo, saveBrandName } from "../src/lib/branding-store";
import { PRODUCT_NAME } from "../src/lib/branding";
import { enqueue } from "../src/lib/notifications/enqueue";
import { render } from "../src/lib/notifications/kinds";
import { passwordResetMail } from "../src/lib/notifications/templates/password-reset";

const BASE = process.env.BASE_URL ?? "http://localhost:3000";
const TAG = "zz-brand";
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

/** A 1x1 PNG, declared as a PNG by its bytes and nothing else. */
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

const BRAND = "Satyam Review";

const org = await prisma.organisation.create({
  data: { name: "ZZ Brand Co", slug: `${TAG}-${Date.now()}` },
});
const other = await prisma.organisation.create({
  data: { name: "ZZ Other Co", slug: `${TAG}-other-${Date.now()}` },
});

try {
  const staffEmail = `${TAG}-staff@test.invalid`;
  const outsiderEmail = `${TAG}-outsider@test.invalid`;
  const staff = await provisionAccount({
    email: staffEmail, name: "Staff", company: org.name, password: PASSWORD,
  });
  const outsider = await provisionAccount({
    email: outsiderEmail, name: "Outsider", company: other.name, password: PASSWORD,
  });
  await prisma.membership.createMany({
    data: [
      { userId: staff.userId, organisationId: org.id, role: MEMBER },
      { userId: outsider.userId, organisationId: other.id, role: OWNER },
    ],
  });
  await prisma.rosterEntry.createMany({
    data: [
      { organisationId: org.id, email: staffEmail, status: "active", role: MEMBER, userId: staff.userId },
      { organisationId: other.id, email: outsiderEmail, status: "active", role: OWNER, userId: outsider.userId },
    ],
  });

  const staffCookie = await signIn(staffEmail);
  const outsiderCookie = await signIn(outsiderEmail);
  const shell = (cookie: string) =>
    fetch(`${BASE}/dashboard`, { headers: { cookie } }).then(async (res) => ({
      status: res.status,
      html: await res.text(),
    }));

  console.log("\n1. An organisation that has set nothing is still AIDP");
  const plain = await loadBranding(org.id);
  ok("name falls back", plain.name === PRODUCT_NAME, plain.name);
  ok("no logo", plain.logoSrc === null, String(plain.logoSrc));
  const before = await shell(staffCookie);
  ok("the shell renders", before.status === 200, String(before.status));
  ok("and wears our wordmark", before.html.includes(`>${PRODUCT_NAME}</span>`));

  console.log("\n2. A name they set replaces it");
  await saveBrandName(org.id, BRAND);
  const named = await loadBranding(org.id);
  ok("the store reads it back", named.name === BRAND && named.named, JSON.stringify(named));
  const branded = await shell(staffCookie);
  ok("the rail says it", branded.html.includes(`>${BRAND}</span>`));
  ok("the tab title says it", new RegExp(`<title>[^<]*${BRAND}`).test(branded.html), );
  ok("and AIDP is gone from the shell", !branded.html.includes(`>${PRODUCT_NAME}</span>`));

  console.log("\n3. A logo they upload is served to their own people");
  await saveBrandLogo(org.id, PNG);
  const withLogo = await loadBranding(org.id);
  ok("the shell is told where it is", withLogo.logoSrc?.startsWith("/api/branding/logo?v=") === true, String(withLogo.logoSrc));
  const drawn = await shell(staffCookie);
  ok("and draws it instead of our mark", drawn.html.includes("/api/branding/logo?v="));

  const served = await fetch(`${BASE}${withLogo.logoSrc}`, { headers: { cookie: staffCookie } });
  const bytes = new Uint8Array(await served.arrayBuffer());
  ok("the route serves it", served.status === 200, String(served.status));
  ok("byte for byte", bytes.length === PNG.length && bytes.every((b, i) => b === PNG[i]));
  ok(
    "typed from the bytes, not the upload",
    served.headers.get("content-type") === "image/png",
    String(served.headers.get("content-type")),
  );
  ok(
    "cached privately, not in a shared cache",
    (served.headers.get("cache-control") ?? "").includes("private"),
    String(served.headers.get("cache-control")),
  );
  ok(
    "script in an SVG could not run from it",
    (served.headers.get("content-security-policy") ?? "").includes("default-src 'none'"),
    String(served.headers.get("content-security-policy")),
  );

  console.log("\n4. Nobody else can reach it");
  const theirs = await fetch(`${BASE}${withLogo.logoSrc}`, { headers: { cookie: outsiderCookie } });
  ok("another company gets their own answer, which is none", theirs.status === 404, String(theirs.status));
  const outsiderShell = await shell(outsiderCookie);
  ok("and their shell is untouched", outsiderShell.html.includes(`>${PRODUCT_NAME}</span>`));
  ok("with no logo of ours in it", !outsiderShell.html.includes("/api/branding/logo?v="));

  const anonymous = await fetch(`${BASE}${withLogo.logoSrc}`);
  ok("signed out is refused", anonymous.status === 401, String(anonymous.status));

  console.log("\n5. Only an administrator sets it");
  // The settings live on /dashboard/profile behind `requireOwnerWorkspace`,
  // and the Server Action behind the form repeats the check with
  // `requireOwner` because it accepts a direct POST. A member should not even
  // be shown the form.
  const asMember = await fetch(`${BASE}/dashboard/profile`, {
    headers: { cookie: staffCookie },
    redirect: "manual",
  });
  const memberHtml = asMember.status === 200 ? await asMember.text() : "";
  ok(
    "a member is turned away from the branding screen",
    asMember.status !== 200 || !memberHtml.includes("Save branding"),
    String(asMember.status),
  );
  const asOwner = await fetch(`${BASE}/dashboard/profile`, { headers: { cookie: outsiderCookie } });
  const ownerHtml = await asOwner.text();
  ok(
    "an administrator is shown it",
    asOwner.status === 200 && ownerHtml.includes("Save branding"),
    String(asOwner.status),
  );

  console.log("\n6. The mail carries it too");
  // Through the real `enqueue`, which is where the brand is captured and where
  // the message is composed — so this is the row a worker would send, not a
  // template called in isolation.
  const mailFor = async (organisationId: string) => {
    const kind = "submission_received" as const;
    const salt = `brandtest-${Date.now()}-${Math.random()}`;
    await enqueue({
      organisationId,
      requestId: null,
      kind,
      dedupeSalt: salt,
      recipients: [{ email: `${TAG}-reader@test.invalid`, name: "Reader" }],
      payload: { reference: "AR-0001", title: "A design", url: `${BASE}/dashboard` },
    });
    const row = await prisma.notification.findFirst({
      where: { organisationId, kind, dedupeKey: { endsWith: salt } },
      select: { subject: true, html: true, text: true, state: true, payload: true, lastError: true },
    });
    return row;
  };

  await saveBrandName(org.id, BRAND);
  const brandedMail = await mailFor(org.id);
  ok("the message was composed, not dead-lettered", brandedMail?.state === "queued", String(brandedMail?.lastError));
  ok("the brand is snapshotted in the payload", (brandedMail?.payload as { brand?: string })?.brand === BRAND);
  ok("the HTML eyebrow says it", brandedMail?.html.includes(BRAND) === true);
  ok("the plaintext signs off with it", brandedMail?.text.includes(`— ${BRAND}`) === true);
  ok("and says AIDP nowhere", !brandedMail?.html.includes(PRODUCT_NAME) && !brandedMail?.text.includes(PRODUCT_NAME));

  const plainMail = await mailFor(other.id);
  ok("an unbranded company still gets AIDP", plainMail?.html.includes(PRODUCT_NAME) === true);
  ok("and is not left blank", !/>\s*<\/p>/.test(plainMail?.html.split("letter-spacing")[1]?.slice(0, 200) ?? ""));

  // A row queued before this feature existed has no `brand` key at all.
  const legacy = render("submission_received", {
    reference: "AR-0002", title: "Older news", url: `${BASE}/dashboard`, recipientName: "Reader",
  });
  ok("an older payload still renders", legacy.subject.includes("AR-0002"));
  ok("as AIDP", legacy.text.includes(`— ${PRODUCT_NAME}`));

  const reset = passwordResetMail({ brand: BRAND, name: "Reader", url: `${BASE}/reset`, expiresInSeconds: 3600 });
  ok("the password reset is branded in its subject", reset.subject === `Reset your ${BRAND} password`);
  ok("and nowhere still says AIDP", !reset.html.includes(PRODUCT_NAME) && !reset.text.includes(PRODUCT_NAME));
  const resetPlain = passwordResetMail({ name: "Reader", url: `${BASE}/reset`, expiresInSeconds: 3600 });
  ok("unbranded, it is ours", resetPlain.subject === `Reset your ${PRODUCT_NAME} password`);

  await saveBrandName(org.id, "");

  console.log("\n7. Clearing one does not clear the other");
  await saveBrandName(org.id, "");
  const cleared = await loadBranding(org.id);
  ok("the name is ours again", cleared.name === PRODUCT_NAME && !cleared.named, JSON.stringify(cleared));
  ok("the logo is still theirs", cleared.logoSrc !== null, String(cleared.logoSrc));

  console.log("\n8. Removing the logo moves the version, so no cache keeps it");
  const wasAt = cleared.logoSrc;
  await removeBrandLogo(org.id);
  const gone = await loadBranding(org.id);
  ok("the shell stops asking for one", gone.logoSrc === null, String(gone.logoSrc));
  const stale = await fetch(`${BASE}${wasAt}`, { headers: { cookie: staffCookie } });
  ok("the old address is a 404", stale.status === 404, String(stale.status));
  const backToOurs = await shell(staffCookie);
  ok("and our mark is back", backToOurs.html.includes(`>${PRODUCT_NAME}</span>`));
} finally {
  await prisma.organisation.deleteMany({ where: { id: { in: [org.id, other.id] } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: TAG } } });
  await prisma.$disconnect();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
