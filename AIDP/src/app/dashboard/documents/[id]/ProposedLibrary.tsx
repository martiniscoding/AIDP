"use client";

import { BookPlus, Download, Info } from "lucide-react";
import type { CoverageView } from "@/lib/ingest/coverage";
import {
  DISCIPLINES,
  DISCIPLINE_BLURB,
  UNFILED,
  type Discipline,
} from "@/lib/ingest/library-vocabulary";

/**
 * The standards library this organisation does not have yet.
 *
 * Shown in place of a report, never beside one. A run of this kind judged no
 * clause and wrote no finding — there were no clauses for a finding to be about
 * — so every control a report carries would be a lie here: a scorecard of
 * zeroes, a verdict filter over nothing, a severity breakdown of a design
 * nobody measured. Those read as a clean submission, which is the one thing
 * this page must not say. See AssessmentRun.purpose.
 *
 * What it says instead is what the design showed, and the file that does
 * something about it. The screen is for reading; the download is the
 * deliverable, because the proposal lives in a JSON column that the next run
 * replaces whole and the marks a reviewer makes live in their own browser (see
 * review-marks.ts). A customer who agrees with this on Tuesday and comes back
 * on Friday has the file or has nothing.
 */
export function ProposedLibrary({
  coverage,
  runId,
  designCount = 1,
}: {
  coverage: CoverageView | null;
  runId: string;
  designCount?: number;
}) {
  const several = designCount > 1;
  const subject = several ? `these ${designCount} designs` : "this design";

  if (!coverage || coverage.state !== "complete") {
    return (
      <div className="rounded-xl border border-line bg-card px-4 py-6 text-[13px] text-ink/72">
        {coverage?.note ??
          "No standards have been proposed from this design yet. Run it again to try."}
      </div>
    );
  }

  const suggestions = coverage.suggestions;
  if (suggestions.length === 0) {
    return (
      <div className="rounded-xl border border-line bg-card px-4 py-6 text-[13px] text-ink/72">
        Nothing in {subject} produced a standard that survived the checks. Every proposal has to
        quote the design word for word, and none of them did.
      </div>
    );
  }

  // The six in their canonical order, then anything unfiled. A running order a
  // reader learns once beats one that reshuffles with each design.
  const groups = [...DISCIPLINES, UNFILED]
    .map((discipline) => ({
      discipline,
      standards: suggestions.filter((entry) =>
        discipline === UNFILED ? entry.discipline === "" : entry.discipline === discipline,
      ),
    }))
    .filter((group) => group.standards.length > 0);

  return (
    <div className="space-y-7">
      {/* Said first, and said plainly. Somebody who pressed "assess" and got
          this needs to know in one sentence that it is not the thing they
          pressed for, and why that is not a failure. */}
      <div className="flex gap-2.5 rounded-xl border border-royal-mid/30 bg-royal/[0.05] px-4 py-3.5">
        <Info size={15} className="mt-0.5 shrink-0 text-royal" aria-hidden="true" />
        <div className="space-y-1.5 text-[13px] leading-relaxed text-ink/80">
          <p>
            <span className="font-medium text-ink">
              This is a proposed standards library, not an assessment.
            </span>{" "}
            There were no standards indexed when this ran, so {subject}{" "}
            {several ? "were" : "was"} measured against nothing and no finding was raised. Nothing
            here says whether {subject} {several ? "are" : "is"} any good.
          </p>
          <p className="text-ink/68">
            {suggestions.length} standard{suggestions.length === 1 ? "" : "s"}, read from{" "}
            {coverage.sectionsRead} section{coverage.sectionsRead === 1 ? "" : "s"} of {subject}.
            Each one quotes the part of the design that shows it is needed.
          </p>
        </div>
      </div>

      {/* The deliverable. High up rather than at the bottom, because reading
          thirty standards in a browser is not what anybody is going to do with
          them — filling them in and uploading them is. */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-canvas-sunk px-4 py-3.5">
        <div className="text-[12.5px] leading-relaxed text-ink/72">
          <p className="font-medium text-ink">Take it away and fill it in</p>
          <p className="mt-0.5">
            A register in the shape this product reads back. Write the requirements under each
            standard, then upload it as a <span className="text-ink/88">Reference standard</span> —
            and assess {subject} again for a real report.
          </p>
        </div>
        <a
          href={`/api/runs/${runId}/proposed-standards`}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-royal/40 bg-royal-tint px-3.5 py-1.5 text-[12.5px] text-royal-deep transition-colors hover:bg-royal/15 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-royal-mid"
        >
          <Download size={13} aria-hidden="true" />
          Download the register
        </a>
      </div>

      {coverage.truncated && (
        <p className="text-[12px] text-ink/62">
          Long sections were shortened to fit into one reading, so a standard that only a shortened
          part would have called for may be missing.
        </p>
      )}
      {coverage.setAside > 0 && (
        <p className="text-[12px] text-ink/62">
          {coverage.setAside} more {coverage.setAside === 1 ? "was" : "were"} proposed and set
          aside: the quote behind {coverage.setAside === 1 ? "it" : "them"} was not in the design
          word for word, or the wording said nothing a reader could act on.
        </p>
      )}

      {groups.map((group) => (
        <section key={group.discipline} aria-labelledby={`discipline-${group.discipline}`}>
          <h3
            id={`discipline-${group.discipline}`}
            className="font-display text-[15px] font-semibold tracking-[-0.01em] text-ink"
          >
            {group.discipline}
            <span className="ml-2 text-[12px] font-normal text-ink/55">
              {group.standards.length}
            </span>
          </h3>
          <p className="mt-1 max-w-[70ch] text-[12px] leading-relaxed text-ink/62">
            {group.discipline === UNFILED
              ? "Proposed without a discipline. Kept rather than guessed at — move each one where it belongs."
              : DISCIPLINE_BLURB[group.discipline as Discipline]}
          </p>
          <ul className="mt-3 grid gap-2.5 sm:grid-cols-2">
            {group.standards.map((standard, index) => (
              <li
                key={`${group.discipline}-${index}-${standard.title}`}
                className="rounded-xl border border-royal-mid/30 bg-royal/[0.04] px-4 py-3.5"
              >
                <p className="flex items-start gap-1.5 text-[13px] font-medium text-ink">
                  <BookPlus size={13} className="mt-0.5 shrink-0 text-royal" aria-hidden="true" />
                  {standard.title}
                </p>
                {/* The statement is the standard. It is what goes into the
                    register's Statement column and what a design would one day
                    be assessed against, so it is printed as the rule it is. */}
                <p className="mt-1.5 text-[12.5px] leading-relaxed text-ink/80">
                  {standard.covers}
                </p>
                {standard.why && (
                  <p className="mt-1.5 text-[12px] leading-relaxed text-ink/62">{standard.why}</p>
                )}
                {standard.documentTitle && several && (
                  <p className="mt-1.5 text-[11.5px] text-ink/55">{standard.documentTitle}</p>
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}

      <p className="max-w-[72ch] text-[12px] leading-relaxed text-ink/58">
        Written by a model from {subject}, as a starting point for whoever will own your standards
        library. The wording is yours to change, and the requirements under each standard are yours
        to write — nobody here can write those without inventing them.
      </p>
    </div>
  );
}
