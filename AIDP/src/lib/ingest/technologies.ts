import { prisma } from "@/lib/prisma";
import { canManageStandards } from "@/lib/access/roles";
import { requireMembership } from "@/lib/ingest/org";
import {
  TECH_STATUSES,
  TECH_STATUS_META,
  type TechStatus,
  readTechStatus,
} from "@/lib/ingest/technology-vocabulary";

/**
 * The organisation's technology stack, as a screen reads and edits it.
 *
 * The sibling of `standards.ts`, and the distinction is the one `stack.py` and
 * the `Technology` model both open with. A standards register states **rules**,
 * and a design either meets one or breaches it. A stack states **facts about
 * what is approved** — "Amazon Redshift | Analytics | Hold" is not something a
 * design can comply with. So a stack row is never judged; it is looked up.
 *
 * That makes this file short and its one dangerous act obvious.
 *
 * ## Why a status edit is audited and a text edit is not
 *
 * `status` is the only column here that changes what a future assessment says.
 * `stack.py` flags a technology a design names that sits on `hold`, and
 * EA-007/EA-008 are answered from these positions — so moving a row off `hold`
 * silently stops a breach being reported. A dropdown with that much reach and
 * no record of who turned it is the gap a compliance tool cannot have, which is
 * why `TechnologyChange` exists and why nothing here ever updates one of its
 * rows.
 *
 * The descriptive columns — the justification, the scenarios, the owner, the
 * notes — are what the register says *about* a decision rather than the
 * decision. Correcting a mistyped owner is not a governance act, and asking for
 * a reason every time would teach people to type "typo" until the reason field
 * meant nothing. `approvedVersions` sits awkwardly between the two and is
 * treated as descriptive: see the note on it in `PATCHABLE`.
 *
 * ## What a re-parse does to an edit
 *
 * Replaces it. The parse stage upserts every column from the workbook
 * (`ON CONFLICT ... DO UPDATE` in stages/parse.py), so uploading the stack
 * again returns each row to what the sheet says — a human edit included.
 *
 * That is defensible: the spreadsheet is the organisation's record and the
 * screen is a view onto it. It is not, however, something to discover
 * afterwards, so the history survives the overwrite — a re-parse appends an
 * `ingested` change of its own — and the screen says so in as many words.
 */

export class TechnologyRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TechnologyRefused";
  }
}

const REFUSED =
  "Only an administrator can change the technology stack. Ask one to make this change.";

/** One recorded move of a technology's position. */
export type TechnologyChangeView = {
  id: string;
  from: TechStatus | null;
  to: TechStatus;
  /** "ingested" when the workbook said so, "edited" when a person did. */
  source: string;
  byName: string;
  note: string;
  at: Date;
};

/** One stack row, as the screen lists it — all of it, not a summary. */
export type StackTechnology = {
  id: string;
  name: string;
  category: string;
  status: TechStatus;
  approvedVersions: string;
  justification: string;
  scenarios: string;
  owner: string;
  addedDate: string;
  lastReviewedDate: string;
  notes: string;
  /** Every move this row has made, newest first. Usually one: the ingest's. */
  history: TechnologyChangeView[];
  /** The last move a person made, or null where only the workbook has spoken.
   *  Carried separately so a closed row can say an edit is in force without
   *  the reader opening it. */
  edited: TechnologyChangeView | null;
};

/**
 * Every technology in one stack document, in the sheet's own order.
 *
 * `ordinal` rather than name: the register is organised by category and the
 * person who wrote it expects to find a row where they put it. The screen
 * groups by category and that grouping preserves this order within each group.
 */
export async function stackForDocument(
  userId: string,
  documentId: string,
): Promise<StackTechnology[]> {
  const document = await prisma.document.findUnique({
    where: { id: documentId },
    select: { organisationId: true },
  });
  if (!document) return [];

  await requireMembership(userId, document.organisationId);

  const rows = await prisma.technology.findMany({
    where: { documentId },
    orderBy: { ordinal: "asc" },
    select: {
      id: true,
      name: true,
      category: true,
      status: true,
      approvedVersions: true,
      justification: true,
      scenarios: true,
      owner: true,
      addedDate: true,
      lastReviewedDate: true,
      notes: true,
      changes: {
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          from: true,
          to: true,
          source: true,
          byName: true,
          note: true,
          createdAt: true,
        },
      },
    },
  });

  return rows.map((row) => {
    const history: TechnologyChangeView[] = row.changes.map((change) => ({
      id: change.id,
      // Empty on the row the ingest writes — there was no previous position.
      from: change.from ? readTechStatus(change.from) : null,
      to: readTechStatus(change.to),
      source: change.source,
      byName: change.byName,
      note: change.note,
      at: change.createdAt,
    }));

    return {
      id: row.id,
      name: row.name,
      category: row.category,
      status: readTechStatus(row.status),
      approvedVersions: row.approvedVersions,
      justification: row.justification,
      scenarios: row.scenarios,
      owner: row.owner,
      addedDate: row.addedDate,
      lastReviewedDate: row.lastReviewedDate,
      notes: row.notes,
      history,
      edited: history.find((change) => change.source === "edited") ?? null,
    };
  });
}

/** Read the row and establish that this person may change it. */
async function guard(userId: string, technologyId: string) {
  if (typeof technologyId !== "string" || !technologyId) {
    throw new TechnologyRefused("That technology is no longer in the stack.");
  }

  const technology = await prisma.technology.findUnique({
    where: { id: technologyId },
    select: {
      id: true,
      name: true,
      status: true,
      organisationId: true,
      documentId: true,
    },
  });
  if (!technology) throw new TechnologyRefused("That technology is no longer in the stack.");

  const membership = await requireMembership(userId, technology.organisationId);
  if (!canManageStandards(membership.role)) throw new TechnologyRefused(REFUSED);

  return technology;
}

/**
 * Move a technology to a different position.
 *
 * The one act on this screen that changes what a future assessment reports, so
 * it is an administrator's, it asks for a reason, and it is recorded.
 */
export async function setTechnologyStatus(
  userId: string,
  technologyId: string,
  status: string,
  reason: string,
  byName: string,
): Promise<{ name: string; from: TechStatus; to: TechStatus; documentId: string }> {
  const technology = await guard(userId, technologyId);

  // The raw request, not `readTechStatus`. That reader resolves anything
  // unrecognised to `assess` so an odd value already stored still renders;
  // doing the same to a request would turn a typo into somebody moving a row
  // they never meant to touch.
  const wanted = String(status ?? "").trim().toLowerCase();
  if (!(TECH_STATUSES as readonly string[]).includes(wanted)) {
    throw new TechnologyRefused("That is not a position a technology can hold.");
  }
  const to = wanted as TechStatus;

  const why = String(reason ?? "").trim();
  if (!why) {
    throw new TechnologyRefused("Say why this is moving — the record keeps it.");
  }

  const from = readTechStatus(technology.status);
  if (from === to) {
    throw new TechnologyRefused(
      `${technology.name} is already on ${TECH_STATUS_META[to].label}.`,
    );
  }

  await prisma.$transaction(async (tx) => {
    // Conditional on the value it was read at, so two administrators acting at
    // the same moment record one move rather than two rows describing a
    // transition only one of them made.
    const moved = await tx.technology.updateMany({
      where: { id: technologyId, status: technology.status },
      data: { status: to },
    });
    if (moved.count !== 1) {
      throw new TechnologyRefused("Somebody moved that technology first. Open it again.");
    }

    await tx.technologyChange.create({
      data: {
        technologyId,
        from,
        to,
        source: "edited",
        note: why.slice(0, 2000),
        byId: userId,
        byName: byName.slice(0, 200),
      },
    });
  });

  return { name: technology.name, from, to, documentId: technology.documentId };
}

/**
 * The columns a person may correct.
 *
 * `name` is absent and stays absent: it is the row's identity. The stack has no
 * identifier column, so the name is what `@@unique([documentId, name])` keys
 * on, what a re-parse matches a row by, and what `stack.names_in` searches a
 * design for. Renaming here would orphan the row at the next upload and change
 * what the matcher looks for, which is a different act from correcting a
 * register entry.
 *
 * `approvedVersions` is here despite reaching the matcher — a version outside
 * the approved range is one of the three things a stack match reports. It is
 * kept descriptive because the range is the part of a register row most often
 * simply out of date ("19c" after the estate moved to 23ai), and a correction
 * of that kind is not a change of position. The position is what carries the
 * decision, and the position is what is audited.
 */
export type TechnologyPatch = {
  category?: string;
  approvedVersions?: string;
  justification?: string;
  scenarios?: string;
  owner?: string;
  lastReviewedDate?: string;
  notes?: string;
};

const PATCHABLE: { key: keyof TechnologyPatch; limit: number }[] = [
  { key: "category", limit: 200 },
  { key: "approvedVersions", limit: 500 },
  { key: "justification", limit: 2000 },
  { key: "scenarios", limit: 2000 },
  { key: "owner", limit: 200 },
  { key: "lastReviewedDate", limit: 100 },
  { key: "notes", limit: 2000 },
];

/**
 * Correct what the register says about a technology.
 *
 * The limits are the worker's own (stages/parse.py truncates to the same
 * lengths on the way in), so a value typed here and a value read from the
 * workbook cannot differ in what they are allowed to be.
 */
export async function reviseTechnology(
  userId: string,
  technologyId: string,
  patch: TechnologyPatch,
): Promise<{ name: string; documentId: string }> {
  const technology = await guard(userId, technologyId);

  const data: Record<string, string> = {};
  for (const { key, limit } of PATCHABLE) {
    const value = patch?.[key];
    if (typeof value !== "string") continue;
    data[key] = value.trim().slice(0, limit);
  }

  if (Object.keys(data).length === 0) {
    throw new TechnologyRefused("Nothing was changed.");
  }

  await prisma.technology.update({ where: { id: technologyId }, data });

  return { name: technology.name, documentId: technology.documentId };
}
