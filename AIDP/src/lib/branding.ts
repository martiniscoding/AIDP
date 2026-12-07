/**
 * What the product is called, and what mark it wears, for one organisation.
 *
 * The product is sold to enterprises, and an enterprise would generally rather
 * its staff opened a tool wearing its own name than ours. So the shell's name
 * and logo belong to the customer's administrator, set on /dashboard/profile
 * and seen by everybody in that organisation.
 *
 * This file holds the half of that answer with no database in it — the
 * fallback name, the limits, and what counts as an image. It has to stay free
 * of Prisma: the shell's own lockup and the settings form are both client
 * components and both read these constants. The reads and writes live in
 * branding-store.ts.
 *
 * Between them they are the only thing that answers "what is this called?". Every
 * surface inside the shell asks here rather than writing the word itself,
 * which is what stopped the rename being a search-and-replace across thirty
 * files — and what stops the next hard-coded "AIDP" quietly disagreeing with
 * the customer's own branding.
 *
 * ## What is deliberately *not* branded
 *
 * Anything a signed-out visitor sees: the marketing pages, sign-in,
 * registration, password reset. None of them knows which organisation is
 * arriving — the whole point of a sign-in page is that nobody has identified
 * themselves yet — so there is no brand to apply, and guessing one from a URL
 * is a different feature with its own decisions (a subdomain per customer).
 * They stay AIDP, which is also correct: that is the product they bought.
 *
 * The operator console at /admin is ours, not a customer's, and stays AIDP for
 * the same reason — it is the one place where several customers are on screen
 * at once, and wearing one of their logos there would be actively misleading.
 */

/** Ours, and the fallback for every organisation that has not set its own. */
export const PRODUCT_NAME = "AIDP";

/**
 * Generous for a logo and mean for a payload. The mark is drawn at 28px in the
 * rail; anything approaching this limit is an unoptimised export rather than a
 * logo, and the cap is what stops the organisation row growing into something
 * every page load has to carry.
 */
export const MAX_LOGO_BYTES = 512 * 1024;

/**
 * Long enough for "Acme Architecture Review", short enough that it cannot
 * break the rail it is set in. The wordmark sits in a fixed-width column
 * beside the mark, and a name twice this length does not wrap — it pushes the
 * navigation off its own edge.
 */
export const BRAND_NAME_LIMIT = 40;

export type Branding = {
  /** What to print. The customer's name if they set one, otherwise ours. */
  name: string;
  /** True when the name above is the customer's rather than the fallback. */
  named: boolean;
  /**
   * Where to fetch the logo, or null to draw our own mark. Versioned, so a
   * replaced logo is not served from a year-long cache — see the route.
   */
  logoSrc: string | null;
};

/** Ours, for the surfaces that have no organisation to ask about. */
export const DEFAULT_BRANDING: Branding = {
  name: PRODUCT_NAME,
  named: false,
  logoSrc: null,
};

/**
 * What the bytes actually are, decided here rather than from the content type
 * the browser attached to them.
 *
 * The same reasoning as the document intake: a client chose this file, so
 * everything concluded about it is concluded from the bytes. It matters more
 * than usual here because the answer becomes a `Content-Type` header we serve
 * back to other people in the organisation.
 */
const SIGNATURES: readonly { mime: string; matches: (b: Uint8Array) => boolean }[] = [
  {
    mime: "image/png",
    matches: (b) =>
      b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  },
  {
    mime: "image/jpeg",
    matches: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  {
    // "RIFF" .... "WEBP"
    mime: "image/webp",
    matches: (b) =>
      b[0] === 0x52 &&
      b[1] === 0x49 &&
      b[2] === 0x46 &&
      b[3] === 0x46 &&
      b[8] === 0x57 &&
      b[9] === 0x45 &&
      b[10] === 0x42 &&
      b[11] === 0x50,
  },
  {
    mime: "image/gif",
    matches: (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46,
  },
];

/** An SVG is text, so it is sniffed as text: an `<svg` root, with or without
 *  an XML declaration and comments ahead of it. */
function looksLikeSvg(bytes: Uint8Array): boolean {
  const head = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(0, 1024))
    .trimStart();
  return head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"));
}

export function readImage(bytes: Uint8Array): { mime: string } | { error: string } {
  if (bytes.length === 0) return { error: "That file is empty." };
  if (bytes.length > MAX_LOGO_BYTES) {
    return {
      // Rounded *up*, so a file one byte over the cap does not report the
      // cap's own size and read as "512KB, limit 512KB".
      error: `That logo is ${Math.ceil(bytes.length / 1024)}KB. The limit is ${
        MAX_LOGO_BYTES / 1024
      }KB.`,
    };
  }

  const signature = SIGNATURES.find((candidate) => candidate.matches(bytes));
  if (signature) return { mime: signature.mime };
  if (looksLikeSvg(bytes)) return { mime: "image/svg+xml" };

  return {
    error: "That is not an image this can read. Use a PNG, JPEG, WebP, GIF or SVG.",
  };
}
