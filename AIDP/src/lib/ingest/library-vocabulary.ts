/**
 * The six disciplines a proposed standards library arrives in — no database,
 * no server-only imports.
 *
 * Split out for the reason given at the top of verdicts.ts: the module that
 * reaches Prisma reaches `node:module`, and a client component importing from
 * it fails the build with a chunking error that names the component rather than
 * the import that caused it.
 *
 * ## Why these six and not some other taxonomy
 *
 * They are not a taxonomy anybody invented here. They are the six registers the
 * customer's own library is divided into, one workbook each — Enterprise
 * Architecture, Solution Architecture, Security, Integration, Infrastructure,
 * Data. A proposal that arrives in the same six parts is one they can file
 * beside what they already have, and the export writes one sheet per discipline
 * in the column shape `Workers/aidp/parsing/registers.py` reads, so the file
 * they fill in goes back through the ordinary "Reference standard" door with
 * nothing re-shaped on the way.
 *
 * Mirrored by `LIBRARY_DISCIPLINES` in Workers/aidp/ai/llm.py, which is what
 * the model is actually constrained to. The two must stay in step: a name that
 * exists there and not here lands in `UNFILED` and is still exported, which is
 * the failure handled rather than prevented — see `readDiscipline`.
 */

export const DISCIPLINES = [
  "Enterprise Architecture",
  "Solution Architecture",
  "Security",
  "Integration",
  "Infrastructure",
  "Data",
] as const;

export type Discipline = (typeof DISCIPLINES)[number];

/**
 * What a standard in each discipline governs, in the words the export's read-me
 * sheet and the proposal screen both use.
 *
 * One sentence each, written for somebody who has never had a standards library
 * and is about to own one.
 */
export const DISCIPLINE_BLURB: Record<Discipline, string> = {
  "Enterprise Architecture":
    "What the organisation may build on at all: approved platforms and products, how a technology choice is recorded, and who owns it.",
  "Solution Architecture":
    "How a solution is shaped: services, patterns, configuration, environments, and the non-functional targets it has to meet.",
  Security:
    "Identity, access, encryption, secrets, logging, vulnerability handling and incident response.",
  Integration:
    "How systems talk to each other: interfaces, contracts, protocols, messaging, error handling and idempotency.",
  Infrastructure:
    "Where it runs: compute, network, availability, backup, recovery and capacity.",
  Data: "What it holds: modelling, classification, quality, retention, lineage and privacy.",
};

/**
 * The prefix each discipline's generated standard ids carry.
 *
 * Deliberately the customer's own: EA-001, SOL-001, SEC-001, INT-001, INF-001,
 * DAT-001 are the references their six registers already use, so a proposed
 * standard reads as one of theirs from the moment they open the file. These are
 * ids for a document they have not written yet, so nothing is being collided
 * with — and a customer who already has a register is never shown a proposal at
 * all.
 */
export const DISCIPLINE_PREFIX: Record<Discipline, string> = {
  "Enterprise Architecture": "EA",
  "Solution Architecture": "SOL",
  Security: "SEC",
  Integration: "INT",
  Infrastructure: "INF",
  Data: "DAT",
};

/**
 * Where a standard goes when it names no discipline this build knows.
 *
 * Not dropped. The worker keeps such a suggestion deliberately — a standard the
 * organisation genuinely needs is not worth losing over a label a model
 * mis-typed — so there has to be somewhere for it to land. A sheet of its own,
 * rather than folded into one of the six, because filing it under a guess is
 * the one outcome that would mislead: the reader can see it is unfiled and put
 * it where it belongs.
 *
 * Also where every suggestion from an ordinary coverage pass would land, since
 * that prompt never asks for a discipline. Nothing exports those today, and
 * this is what would happen if something did.
 */
export const UNFILED = "Unfiled";

export function isDiscipline(value: string): value is Discipline {
  return (DISCIPLINES as readonly string[]).includes(value);
}

/** A stored discipline, or "" where there was none or it was not recognised. */
export function readDiscipline(value: unknown): Discipline | "" {
  const candidate = typeof value === "string" ? value.trim() : "";
  return isDiscipline(candidate) ? candidate : "";
}

/**
 * The disciplines present in a set of proposals, in the order above.
 *
 * Sorted by the canonical order rather than by how many standards each holds:
 * the six are a running order a reader learns once, and a file whose sheets
 * move between exports is one nobody can navigate twice.
 */
export function disciplinesIn(
  suggestions: readonly { discipline: Discipline | "" }[],
): (Discipline | typeof UNFILED)[] {
  const held = new Set(suggestions.map((entry) => entry.discipline));
  const out: (Discipline | typeof UNFILED)[] = DISCIPLINES.filter((name) => held.has(name));
  if (held.has("")) out.push(UNFILED);
  return out;
}
