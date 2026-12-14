"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ChevronDown, Search, UserCheck, UserPlus, X } from "lucide-react";
import { cn } from "@/lib/cn";
import type { ArchitectCandidate, Assignment } from "@/lib/ingest/assignments";
import { assignReview, clearReview } from "../actions";

/**
 * Who is reviewing this submission.
 *
 * ## Why one person and not a checkbox list
 *
 * `Collaborators` next door is a cc list and takes a set; this takes exactly
 * one name, because the thing being answered is "whose desk is this on". A set
 * of assignees is four people each assuming one of the others has it, which is
 * the state this screen exists to end.
 *
 * ## Why the register is on the screen and not behind a link
 *
 * "Who made the decision and who promoted it" is answered elsewhere in the
 * product — on the outcome, on the clause draft — and the half that was
 * missing is who was asked, by whom, and when. It is three lines of text under
 * the current assignee, so there is no reason to make somebody go and find it,
 * and every reason to have it beside the name it explains.
 *
 * ## Read-only for everybody else
 *
 * Only an architect or an administrator may route work. Everyone else is shown
 * the answer without the control, exactly as the collaborator list does it: who
 * is reviewing your submission is not a secret, and hiding it would leave the
 * requestor with the question this feature was built to answer.
 */
export function AssignmentPanel({
  requestId,
  assignment,
  history,
  candidates,
  mayAssign,
  assignable,
}: {
  requestId: string;
  /** Who has it now, or nobody. */
  assignment: Assignment | null;
  /** Everyone it has sat with, newest first. Includes the active one. */
  history: Assignment[];
  candidates: ArchitectCandidate[];
  mayAssign: boolean;
  /** False for a draft or a decided request — see `ASSIGNABLE`. */
  assignable: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [note, setNote] = useState("");
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const panel = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => {
      if (panel.current && !panel.current.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  const matching = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return candidates;
    return candidates.filter(
      (person) =>
        person.name.toLowerCase().includes(needle) ||
        person.email.toLowerCase().includes(needle),
    );
  }, [candidates, query]);

  const choose = (userId: string) =>
    startTransition(async () => {
      const result = await assignReview(requestId, userId, note);
      setMessage({ ok: result.ok, text: result.message });
      if (result.ok) {
        setOpen(false);
        setQuery("");
        setNote("");
        router.refresh();
      }
    });

  const clear = () =>
    startTransition(async () => {
      const result = await clearReview(requestId);
      setMessage({ ok: result.ok, text: result.message });
      if (result.ok) router.refresh();
    });

  // A review that was finished rather than handed on. `completeForRun` marks
  // the row `completed` the moment the decision is recorded, so nothing is
  // `active` any more — and without this the panel would tell somebody looking
  // at a reviewed request that nobody had ever been named, two lines above a
  // register naming who decided it.
  //
  // Only the newest row counts. An older completed one means the work came
  // back round, and whoever has it now is the active assignment instead.
  const newest = history[0] ?? null;
  const settled = !assignment && newest?.state === "completed" ? newest : null;

  // Whichever row the lines below are about, when there is one.
  const current = assignment ?? settled;

  // That row is the first of the register, so printing both would name the
  // same person twice. What is worth keeping is everything before it: where
  // this piece of work has already been.
  const earlier = history.filter((row) => row.id !== current?.id);

  return (
    <section className="mb-5 rounded-xl border border-line bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 font-display text-[14.5px] font-semibold tracking-[-0.01em] text-ink">
            <UserCheck size={14} className="text-ink/50" strokeWidth={1.9} />
            Assigned architect
          </h2>
          <p className="mt-1 max-w-prose text-[12px] text-ink/58">
            {assignment
              ? "They are emailed when the report is ready, and it sits on their home page until they record a decision."
              : settled
                ? "This review is finished. Assign it again only if the submission needs a second look."
                : "Nobody has been named. When the report lands, every architect in the workspace is asked."}
          </p>
        </div>

        {mayAssign && assignable && (
          <div className="relative" ref={panel}>
            <button
              type="button"
              onClick={() => setOpen((was) => !was)}
              aria-expanded={open}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1 text-[12px] text-ink/70 transition-colors hover:border-line-strong hover:text-ink"
            >
              <UserPlus size={12} />
              {assignment ? "Reassign" : "Assign"}
              <ChevronDown
                size={12}
                className={cn("transition-transform", open && "rotate-180")}
              />
            </button>

            {open && (
              <div className="absolute right-0 z-30 mt-2 w-[23rem] max-w-[calc(100vw-2.5rem)] overflow-hidden rounded-xl border border-line-strong bg-card shadow-lg">
                <label className="flex items-center gap-2 border-b border-line px-3 py-2">
                  <Search size={12} className="shrink-0 text-ink/40" />
                  <span className="sr-only">Find an architect</span>
                  <input
                    autoFocus
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Find an architect"
                    className="w-full bg-transparent text-[12.5px] text-ink placeholder:text-ink/40 focus:outline-none"
                  />
                </label>

                <ul className="max-h-56 overflow-y-auto py-1">
                  {matching.length === 0 ? (
                    <li className="px-3 py-4 text-center text-[12px] text-ink/50">
                      {candidates.length === 0
                        ? "Nobody here is an architect yet. An administrator can make somebody one on the People screen."
                        : "No architect by that name."}
                    </li>
                  ) : (
                    matching.map((person) => {
                      const current = person.userId === assignment?.assignedToId;
                      return (
                        <li key={person.userId}>
                          <button
                            type="button"
                            disabled={pending}
                            onClick={() => choose(person.userId)}
                            className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left transition-colors hover:bg-canvas-sunk/60 disabled:opacity-50"
                          >
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-[12.5px] text-ink/92">
                                {person.name || person.email}
                              </span>
                              <span className="block truncate text-[11px] text-ink/50">
                                {person.email}
                                {person.roleLabel ? ` · ${person.roleLabel}` : ""}
                              </span>
                            </span>
                            {current && (
                              <span className="shrink-0 text-[11px] text-ink/45">has it</span>
                            )}
                          </button>
                        </li>
                      );
                    })
                  )}
                </ul>

                {/* Optional, and it goes on the register rather than into a
                    mail nobody keeps: "why did this come to me" is the first
                    question a reassignment raises. */}
                <label className="block border-t border-line px-3 py-2">
                  <span className="sr-only">Why them</span>
                  <input
                    value={note}
                    onChange={(event) => setNote(event.target.value)}
                    placeholder="Why them — optional, kept on the record"
                    className="w-full bg-transparent text-[12px] text-ink placeholder:text-ink/40 focus:outline-none"
                  />
                </label>
              </div>
            )}
          </div>
        )}
      </div>

      {assignment ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <span
            className="inline-flex items-center gap-2 rounded-full border border-royal-mid/40 bg-royal/10 px-2.5 py-1 text-[12px] text-ink/85"
            title={assignment.assignedToEmail}
          >
            <span className="truncate font-medium">{assignment.assignedToName}</span>
            {assignment.roleLabel && (
              <span className="text-[11px] text-ink/50">{assignment.roleLabel}</span>
            )}
            {mayAssign && assignable && (
              <button
                type="button"
                disabled={pending}
                onClick={clear}
                aria-label={`Unassign ${assignment.assignedToName}`}
                className="text-ink/40 transition-colors hover:text-warn disabled:opacity-40"
              >
                <X size={11} />
              </button>
            )}
          </span>
          <span className="text-[11.5px] text-ink/55">
            {assignment.assignedByName
              ? `Assigned by ${assignment.assignedByName}`
              : "Assigned by the platform"}{" "}
            on{" "}
            {assignment.at.toLocaleDateString(undefined, {
              day: "numeric",
              month: "short",
              year: "numeric",
            })}
          </span>
        </div>
      ) : settled ? (
        <p className="mt-3 text-[12px] text-ink/65">
          <span className="text-ink/85">{settled.assignedToName}</span> reviewed this and
          recorded the decision.
        </p>
      ) : (
        <p className="mt-3 text-[12px] text-ink/50">
          {!assignable
            ? "This request is not at a stage where a review can be assigned."
            : mayAssign
              ? "Nobody assigned yet."
              : "Nobody assigned yet. Only an architect, or an administrator, can name one."}
        </p>
      )}

      {current?.note && (
        <p className="mt-2 text-[12px] text-ink/70">“{current.note}”</p>
      )}

      {earlier.length > 0 && (
        <details className="mt-3 border-t border-line pt-2.5">
          <summary className="cursor-pointer text-[12px] text-ink/58 transition-colors hover:text-ink">
            Previously with {earlier.length === 1 ? "one architect" : `${earlier.length} others`}
          </summary>
          <ul className="mt-2 space-y-1.5">
            {earlier.map((row) => (
              <li key={row.id} className="text-[12px] text-ink/65">
                <span className="text-ink/85">{row.assignedToName}</span>
                {" — "}
                {row.state === "completed" ? "decided it" : "reassigned"}
                {row.assignedByName ? `, assigned by ${row.assignedByName}` : ""} on{" "}
                {row.at.toLocaleDateString(undefined, {
                  day: "numeric",
                  month: "short",
                  year: "numeric",
                })}
                {row.note ? ` · “${row.note}”` : ""}
              </li>
            ))}
          </ul>
        </details>
      )}

      {message && (
        <p
          role="status"
          className={cn("mt-2.5 text-[12px]", message.ok ? "text-ok" : "text-warn")}
        >
          {message.text}
        </p>
      )}
    </section>
  );
}
