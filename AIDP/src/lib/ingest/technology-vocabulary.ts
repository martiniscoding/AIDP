/**
 * The four positions a technology stack takes — no database, no server-only
 * imports.
 *
 * Split out for the reason given at the top of standards-vocabulary.ts: the
 * module that reaches Prisma reaches `node:module`, and a client component
 * importing it fails the build with a chunking error naming the component
 * rather than the import that caused it. The stack screen is a client
 * component and needs these words.
 *
 * ## Why these four and not a status of our own
 *
 * They are the customer's. The stack template's Status column ships populated
 * with them in all 215 rows, and its Categories sheet rolls the register up by
 * them. This is the Thoughtworks radar vocabulary, which is what the
 * organisation already says out loud about a technology — so the product uses
 * their word rather than inventing a parallel one that would have to be
 * explained to the person who wrote the sheet.
 *
 * ## Why only `adopt` is approval
 *
 * EA-007 says it outright: "only Adopt is used for new production work". Trial
 * and Assess are not weaker approvals, they are the absence of a decision —
 * the organisation is piloting the thing, or looking at it. A design that
 * picks one has picked something nobody has ruled on, which is exactly the
 * case an architect should see. Treating them as approval would pass a choice
 * the organisation never made.
 */

/** The four positions, lower-cased as they are stored, worst first — the order
 *  a reviewer cares about them in. */
export const TECH_STATUSES = ["hold", "assess", "trial", "adopt"] as const;

export type TechStatus = (typeof TECH_STATUSES)[number];

/** The only position that is unqualified approval for new work. See EA-007. */
export const APPROVED_FOR_NEW_WORK: TechStatus = "adopt";

/**
 * What an unreadable or missing position becomes.
 *
 * The position that asserts least, and it matches the worker's own default
 * (`DEFAULT_STATUS` in Workers/aidp/parsing/technologies.py). Resolving to
 * `adopt` would approve a technology nobody approved; resolving to `hold`
 * would invent a breach.
 */
export const DEFAULT_TECH_STATUS: TechStatus = "assess";

/**
 * How each position reads, and the weight it carries on screen.
 *
 * `tone` is one of `Pill`'s tones, named as a plain string rather than imported
 * as its type: this module has to stay free of component imports so the worker
 * vocabulary and the screen can share it. The mapping is by meaning — `trial`
 * takes the accent that every in-flight state in this product wears, and
 * `hold` takes warn, which is the colour the prototype gave "escalated/hold"
 * before we had a palette of our own.
 */
export const TECH_STATUS_META: Record<
  TechStatus,
  { label: string; blurb: string; tone: "ok" | "accent" | "info" | "warn" }
> = {
  adopt: {
    label: "Adopt",
    blurb: "Approved. Use it freely in new work.",
    tone: "ok",
  },
  trial: {
    label: "Trial",
    blurb: "Being piloted. Not a blanket approval for new production work.",
    tone: "accent",
  },
  assess: {
    label: "Assess",
    blurb: "Under evaluation. The organisation has not ruled on it yet.",
    tone: "info",
  },
  hold: {
    label: "Hold",
    blurb: "Do not use in new work. What already runs on it may continue.",
    tone: "warn",
  },
};

/**
 * A stored position, read defensively.
 *
 * Deliberately generous, and the mirror of the strictness in
 * `setTechnologyStatus`: a value already in the database that this build does
 * not recognise still has to render, and rendering it as the position that
 * asserts least is better than rendering the word "undefined" beside a
 * technology. A *request* to change a position is checked strictly instead,
 * because there a typo would be somebody moving a row by accident.
 */
export function readTechStatus(value: unknown): TechStatus {
  const text = String(value ?? "").trim().toLowerCase();
  return (TECH_STATUSES as readonly string[]).includes(text)
    ? (text as TechStatus)
    : DEFAULT_TECH_STATUS;
}

/** Whether this position permits a technology in new production work. */
export function approved(status: TechStatus): boolean {
  return status === APPROVED_FOR_NEW_WORK;
}
