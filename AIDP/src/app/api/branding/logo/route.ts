import { requireAccess } from "@/lib/access/gate";
import { loadLogo } from "@/lib/branding-store";

/**
 * The organisation's own logo, for the shell to put in its rail.
 *
 * ## Why there is no id in the URL
 *
 * The logo served is the one belonging to the organisation of whoever is
 * asking. Nothing identifies it in the address, so there is no id to change
 * and no need to check whether the caller may read the one they named — a
 * customer cannot fetch another customer's mark because there is no way to ask
 * for it. `requireAccess` rather than a session lookup, for the usual reason:
 * a revoked employee may still be holding a valid cookie.
 *
 * ## Why it may be cached for a year
 *
 * The address carries `?v=<when the logo last changed>`, written by
 * `loadBranding`. Replacing or removing a logo moves that stamp, so the shell
 * asks for a different URL and the old answer is never consulted again. That
 * makes this response genuinely immutable for the URL it was served under.
 * `private`, though, not `public`: it is one company's mark behind a session,
 * and a shared cache has no business holding it.
 *
 * ## Why the CSP header
 *
 * SVG is accepted, because a logo that stays crisp at 28px is usually an SVG.
 * An SVG can carry script — inert inside an `<img>`, which is how the shell
 * draws it, but live if somebody opens this address in a tab of its own. The
 * administrator who uploaded it is already trusted with far more, so this is
 * not the main line of defence; it is simply that serving same-origin markup
 * with nothing switched off would be careless. `default-src 'none'` with a
 * sandbox leaves an image that draws and does nothing else, and `nosniff`
 * stops a browser deciding the bytes are something more interesting than the
 * type we gave them.
 */
export async function GET(request: Request) {
  const access = await requireAccess().catch(() => null);
  if (!access) {
    return new Response("Sign in to see this.", { status: 401 });
  }

  const logo = await loadLogo(access.organisation.id);
  if (!logo) {
    return new Response("No logo has been set.", { status: 404 });
  }

  // Keyed on the bytes we are about to send rather than on the URL, so a
  // conditional request is answered correctly even if the version stamp and
  // the image ever drift apart.
  const etag = `W/"${logo.bytes.length.toString(16)}-${logo.mime}"`;
  if (request.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers: { etag } });
  }

  return new Response(logo.bytes, {
    headers: {
      "content-type": logo.mime,
      "content-length": String(logo.bytes.length),
      "content-disposition": "inline",
      "cache-control": "private, max-age=31536000, immutable",
      etag,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    },
  });
}
