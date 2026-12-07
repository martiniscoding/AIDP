import { cache } from "react";
import type { Prisma } from "../../generated/prisma/client";
import { prisma } from "@/lib/prisma";
import {
  BRAND_NAME_LIMIT,
  DEFAULT_BRANDING,
  PRODUCT_NAME,
  readImage,
  type Branding,
} from "@/lib/branding";

/**
 * Reading and writing one organisation's branding.
 *
 * Split from branding.ts, which holds the constants and the image sniffer,
 * because those are read by the rail and by the settings form — both client
 * components, which cannot import Prisma. branding.ts is also where the note
 * on what is branded and what deliberately is not lives.
 */

export class BrandingRefused extends Error {}

/**
 * Note what is *not* selected: the bytes.
 *
 * The shell loads branding on every page, and the only thing it needs to know
 * about the logo is whether there is one. `brandLogoMime` answers that — it is
 * written and cleared with the bytes and never on its own — so the row stays
 * small and the image travels once, through its own cacheable route, instead
 * of inside the HTML of every page.
 */
const SELECT = {
  brandName: true,
  brandLogoMime: true,
  brandLogoUpdatedAt: true,
} as const;

/**
 * Memoised per render pass with React's `cache`, which is what lets a page ask
 * for the brand without worrying that the layout already did. A dashboard
 * render touches this from the rail, the tab title and the page copy; without
 * the memo that is three identical queries for a row that cannot change
 * between them.
 */
export const loadBranding = cache(
  async (organisationId: string): Promise<Branding> => {
    const row = await prisma.organisation.findUnique({
      where: { id: organisationId },
      select: SELECT,
    });
    if (!row) return DEFAULT_BRANDING;

    const name = row.brandName.trim();
    return {
      name: name || PRODUCT_NAME,
      named: Boolean(name),
      logoSrc: row.brandLogoMime
        ? `/api/branding/logo?v=${row.brandLogoUpdatedAt?.getTime() ?? 0}`
        : null,
    };
  },
);

/**
 * Just the name, for the places that are not a render pass.
 *
 * Three differences from `loadBranding`, each of them the reason this exists
 * separately rather than as an argument to it:
 *
 *   * not memoised — `cache()` is scoped to a React render, and the outbox is
 *     written from worker pings and Server Actions where there is no render to
 *     scope to;
 *   * takes the transaction client, because a message is enqueued in the same
 *     transaction as the change it announces, and a read of the brand should
 *     see what that transaction sees;
 *   * never throws. A message must not be lost because the name on it could
 *     not be looked up, so anything unexpected reads as "unbranded", which is
 *     the product's own name and always a true thing to say.
 */
export async function brandNameFor(
  organisationId: string,
  client: Prisma.TransactionClient = prisma,
): Promise<string> {
  try {
    const row = await client.organisation.findUnique({
      where: { id: organisationId },
      select: { brandName: true },
    });
    return row?.brandName.trim() || PRODUCT_NAME;
  } catch {
    return PRODUCT_NAME;
  }
}

/**
 * The same, for somebody identified only as an account.
 *
 * The password-reset mail is the one message sent to a person rather than
 * about a submission, so there is no organisation on hand — but there is a
 * user, and by the time this is called we have already found their account in
 * order to send to it. Branding it is then the same promise as the rest: staff
 * of a white-labelled deployment are resetting a password on the product they
 * actually use.
 *
 * `findFirst` rather than a join on a single membership: the schema allows
 * more than one, and a platform operator has none at all — which correctly
 * falls through to our own name.
 */
export async function brandNameForUser(userId: string): Promise<string> {
  try {
    const membership = await prisma.membership.findFirst({
      where: { userId },
      select: { organisationId: true },
      orderBy: { createdAt: "asc" },
    });
    if (!membership) return PRODUCT_NAME;
    return brandNameFor(membership.organisationId);
  } catch {
    return PRODUCT_NAME;
  }
}

/**
 * The bytes themselves, for the one route that serves them.
 *
 * `Uint8Array<ArrayBuffer>` rather than a bare `Uint8Array`: the bare form is
 * backed by `ArrayBufferLike`, which could be a `SharedArrayBuffer`, and
 * neither a `Response` body nor a Prisma `Bytes` column will take one.
 */
export async function loadLogo(
  organisationId: string,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; mime: string } | null> {
  const row = await prisma.organisation.findUnique({
    where: { id: organisationId },
    select: { brandLogo: true, brandLogoMime: true },
  });
  if (!row?.brandLogo || !row.brandLogoMime) return null;
  return { bytes: new Uint8Array(row.brandLogo), mime: row.brandLogoMime };
}

/**
 * The name the shell wears. Blank clears it, which is how an administrator
 * puts the product back to AIDP rather than having to type the word.
 */
export async function saveBrandName(
  organisationId: string,
  input: string,
): Promise<void> {
  const name = String(input ?? "").trim();
  if (name.length > BRAND_NAME_LIMIT) {
    throw new BrandingRefused(
      `That name is ${name.length} characters. Keep it to ${BRAND_NAME_LIMIT} or fewer, or it will not fit beside the logo.`,
    );
  }
  await prisma.organisation.update({
    where: { id: organisationId },
    data: { brandName: name },
  });
}

export async function saveBrandLogo(
  organisationId: string,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<void> {
  const format = readImage(bytes);
  if ("error" in format) throw new BrandingRefused(format.error);

  await prisma.organisation.update({
    where: { id: organisationId },
    data: {
      brandLogo: bytes,
      brandLogoMime: format.mime,
      brandLogoUpdatedAt: new Date(),
    },
  });
}

/**
 * The mime goes with the bytes, because it is what everything else reads to
 * decide whether a logo exists. Clearing one and not the other would leave the
 * shell asking for an image that is no longer there.
 */
export async function removeBrandLogo(organisationId: string): Promise<void> {
  await prisma.organisation.update({
    where: { id: organisationId },
    data: {
      brandLogo: null,
      brandLogoMime: "",
      brandLogoUpdatedAt: new Date(),
    },
  });
}
