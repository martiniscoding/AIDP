/**
 * The parts of a design no standard covers, as the analyse worker recorded them
 * on a run (Workers/aidp/coverage.py).
 *
 * Every other section of a report answers "what does the design do about this
 * rule?". This answers the reverse — "what does the design do that no rule
 * speaks to?" — and names the standards that would. It is stored as JSON, so
 * it is read defensively here: a malformed entry is dropped, never guessed at.
 *
 * Pure and dependency-free, so the report's client component can import it.
 */

import { readDiscipline, type Discipline } from "./library-vocabulary";

export type CoverageGap = {
  /** The design section's ordinal — the number the model was shown. */
  section: number;
  headingPath: string;
  title: string;
  pageStart: number | null;
  pageEnd: number | null;
  /** What the design does there, in the model's words. */
  what: string;
  /** The design's own words, checked against the document before it was kept. */
  quote: string;
  page: number | null;
  /**
   * Which design this gap is in. A project run reads its designs one at a time
   * and merges the results, and every design numbers its own sections from 1,
   * so the ordinal alone names nothing — see `gapKey`.
   *
   * Null for a run over a single design, which is every run from before
   * projects existed and every run opened on one document since.
   */
  documentId: string | null;
  documentTitle: string | null;
};

export type StandardSuggestion = {
  title: string;
  /**
   * Which of the six disciplines this standard belongs in, or "" where the
   * reply named none or named one this build does not know.
   *
   * Empty on every suggestion from an ordinary coverage pass, which reports
   * what an existing library misses and is never asked to file what it finds.
   * Filled on a library proposal, where the six disciplines are the shape of
   * the answer — see library-vocabulary.ts.
   */
  discipline: Discipline | "";
  /** What the standard should govern. */
  covers: string;
  /** Why this design shows it is needed. */
  why: string;
  /** The gap sections it would govern, in the design named below. */
  sections: number[];
  documentId: string | null;
  documentTitle: string | null;
};

/**
 * A gap's identity across every design a run covers.
 *
 * Section ordinals restart at 1 in each design, so two designs in one project
 * both have a section 6. Everything that keys a gap — the duplicate check
 * below, the tables a quote was built from, the suggested standard that points
 * at it — goes through this, because each of those three keyed on the ordinal
 * alone and silently crossed designs.
 */
export function gapKey(gap: { documentId: string | null; section: number }): string {
  return `${gap.documentId ?? ""}#${gap.section}`;
}

export type CoverageView = {
  /** "skipped" and "failed" carry a note saying why there is nothing to show. */
  state: "complete" | "failed" | "skipped";
  note: string | null;
  model: string | null;
  /** How many sections of the design were read. */
  sectionsRead: number;
  /** Long sections were shortened to fit one reading. */
  truncated: boolean;
  gaps: CoverageGap[];
  suggestions: StandardSuggestion[];
  /** Whether this is a library proposal or an existing library's blind spots. */
  purpose: CoveragePurpose;
  /**
   * Gaps and standards the model proposed that the checks refused: a quote not
   * in the section, a section already judged, or wording too generic to act on.
   * Every counter the worker records is summed, so a new refusal reason is
   * counted here the day it is added.
   */
  setAside: number;
};

const STATES = ["complete", "failed", "skipped"] as const;

/**
 * Which question this blob answers.
 *
 * "coverage" is what an existing library does not reach. "propose" is the
 * library itself, written for an organisation that has none — a different
 * answer to a different question, stored in the same column because it is the
 * same shape. Defaulted rather than required, so every blob written before the
 * proposal existed reads as what it is.
 *
 * A reader that finds "propose" is looking at a run with no findings and
 * `totalClauses` of 0, and must not read that as a design having passed. See
 * AssessmentRun.purpose.
 */
const PURPOSES = ["coverage", "propose"] as const;
export type CoveragePurpose = (typeof PURPOSES)[number];

function text(value: unknown, limit: number): string {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

function integer(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

export function readCoverage(value: unknown): CoverageView | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const state = STATES.find((candidate) => candidate === raw.state);
  if (!state) return null;

  const seen = new Set<string>();
  const gaps = (Array.isArray(raw.gaps) ? raw.gaps : []).flatMap((item): CoverageGap[] => {
    if (!item || typeof item !== "object") return [];
    const entry = item as Record<string, unknown>;
    const section = integer(entry.section);
    const quote = text(entry.quote, 1500);
    // A gap is only ever shown with the design's own words beside it.
    if (section === null || !quote) return [];
    const documentId = text(entry.documentId, 60) || null;
    // One gap per section *per design*. Keyed on the ordinal alone, a project's
    // second design lost every gap whose section number the first had already
    // used — which, since both number from 1, is most of them.
    const key = gapKey({ documentId, section });
    if (seen.has(key)) return [];
    seen.add(key);
    return [
      {
        section,
        headingPath: text(entry.headingPath, 1000),
        title: text(entry.title, 300),
        pageStart: integer(entry.pageStart),
        pageEnd: integer(entry.pageEnd),
        what: text(entry.what, 220),
        quote,
        page: integer(entry.page),
        documentId,
        documentTitle: text(entry.documentTitle, 300) || null,
      },
    ];
  });

  const suggestions = (Array.isArray(raw.suggestions) ? raw.suggestions : []).flatMap(
    (item): StandardSuggestion[] => {
      if (!item || typeof item !== "object") return [];
      const entry = item as Record<string, unknown>;
      const title = text(entry.title, 200);
      const documentId = text(entry.documentId, 60) || null;
      const sections = [
        ...new Set(
          (Array.isArray(entry.sections) ? entry.sections : [])
            .map(integer)
            .filter(
              (section): section is number =>
                section !== null && seen.has(gapKey({ documentId, section })),
            ),
        ),
      ];
      // A suggestion that covers no reported gap has nothing on this page to
      // justify it. Checked within its own design: a suggestion written from
      // one design's section 6 is not justified by another's.
      if (!title || sections.length === 0) return [];
      // Caps match Workers/aidp/coverage.py, which already cut these at a
      // sentence. A longer value means an older run, from before the caps.
      return [
        {
          title,
          discipline: readDiscipline(entry.discipline),
          covers: text(entry.covers, 300),
          why: text(entry.why, 220),
          sections,
          documentId,
          documentTitle: text(entry.documentTitle, 300) || null,
        },
      ];
    },
  );

  const dropped =
    raw.dropped && typeof raw.dropped === "object" && !Array.isArray(raw.dropped)
      ? (raw.dropped as Record<string, unknown>)
      : {};
  const setAside = Object.values(dropped).reduce<number>(
    (sum, count) => sum + (typeof count === "number" && count > 0 ? Math.floor(count) : 0),
    0,
  );

  return {
    state,
    purpose: PURPOSES.find((candidate) => candidate === raw.purpose) ?? "coverage",
    note: text(raw.note, 1000) || null,
    model: text(raw.model, 200) || null,
    sectionsRead: integer(raw.sections) ?? 0,
    truncated: raw.truncated === true,
    gaps,
    suggestions,
    setAside,
  };
}
