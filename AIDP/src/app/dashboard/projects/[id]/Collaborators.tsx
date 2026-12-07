"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Check, ChevronDown, Mail, Search, Users, X } from "lucide-react";
import { cn } from "@/lib/cn";
import type { Collaborator, CollaboratorCandidate } from "@/lib/ingest/collaborators";
import { setProjectCollaborators } from "../actions";

/**
 * Who else gets the mail about this project.
 *
 * ## Why a checkbox list and not a tag input
 *
 * The question a person has is "who in my company is on this?", and the answer
 * is a list of their colleagues — a few dozen of them, with their roles beside
 * their names. A free-text field that resolves to people makes them remember
 * the spelling of a surname to say something the product already knows. So the
 * dropdown holds everybody, the ones on the list are ticked, and Save states
 * the whole list rather than a change to it; `setCollaborators` reconciles it.
 *
 * ## Read-only for everybody else
 *
 * Only the administrator or whoever opened the project may change the list, so
 * everyone else is shown it without the control. Seeing who is being told
 * about a piece of work is not sensitive — the project itself is open to the
 * whole workspace — and hiding it would leave a member wondering whether their
 * colleagues know, which is the question this feature exists to answer.
 */
export function Collaborators({
  projectId,
  collaborators,
  candidates,
  mayEdit,
}: {
  projectId: string;
  collaborators: Collaborator[];
  candidates: CollaboratorCandidate[];
  mayEdit: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const panel = useRef<HTMLDivElement | null>(null);

  /**
   * The ticks, seeded from the server's answer.
   *
   * Keyed on what the server last said, so a save — or somebody else's save,
   * arriving on a refresh — replaces the ticks instead of leaving this
   * component insisting on a list the database has moved past. Without the
   * reset, cancelling after unticking four people would keep them unticked.
   */
  const saved = useMemo(
    () => collaborators.map((person) => person.userId).join(","),
    [collaborators],
  );
  const [chosen, setChosen] = useState<Set<string>>(
    () => new Set(collaborators.map((person) => person.userId)),
  );
  // Adjusted during render rather than in an effect, which is React's own
  // answer for "derived state that a prop supersedes": an effect here would
  // render the stale ticks once first and then render again.
  const [seeded, setSeeded] = useState(saved);
  if (seeded !== saved) {
    setSeeded(saved);
    setChosen(new Set(saved ? saved.split(",") : []));
  }

  // Closing on an outside press rather than only on Cancel: this is a panel
  // over the page, and a press somewhere else means "not this".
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

  const dirty =
    chosen.size !== collaborators.length ||
    collaborators.some((person) => !chosen.has(person.userId));

  const toggle = (userId: string) =>
    setChosen((current) => {
      const next = new Set(current);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return next;
    });

  const save = () =>
    startTransition(async () => {
      const form = new FormData();
      for (const userId of chosen) form.append("collaborator", userId);
      const result = await setProjectCollaborators(projectId, form);
      setMessage({ ok: result.ok, text: result.message });
      if (result.ok) {
        setOpen(false);
        setQuery("");
        router.refresh();
      }
    });

  // Removing one person without opening the panel: the common edit by a
  // distance, and it is the same whole-list save underneath.
  const drop = (userId: string) =>
    startTransition(async () => {
      const form = new FormData();
      for (const id of chosen) if (id !== userId) form.append("collaborator", id);
      const result = await setProjectCollaborators(projectId, form);
      setMessage({ ok: result.ok, text: result.message });
      if (result.ok) router.refresh();
    });

  return (
    <section className="mt-5 rounded-xl border border-line bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 font-display text-[14.5px] font-semibold tracking-[-0.01em] text-ink">
            <Users size={14} className="text-ink/50" strokeWidth={1.9} />
            Kept informed
            <span className="text-[12.5px] font-normal text-ink/50">
              {collaborators.length}
            </span>
          </h2>
          <p className="mt-1 max-w-prose text-[12px] text-ink/58">
            Everyone here is emailed about this project — a submission received, a
            report ready, a decision recorded. Whoever submits the work, and the
            architects reviewing it, are always told.
          </p>
        </div>

        {mayEdit && (
          <div className="relative" ref={panel}>
            <button
              type="button"
              onClick={() => setOpen((was) => !was)}
              aria-expanded={open}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1 text-[12px] text-ink/70 transition-colors hover:border-line-strong hover:text-ink"
            >
              <Mail size={12} />
              Add collaborators
              <ChevronDown
                size={12}
                className={cn("transition-transform", open && "rotate-180")}
              />
            </button>

            {open && (
              <div className="absolute right-0 z-30 mt-2 w-[22rem] max-w-[calc(100vw-2.5rem)] overflow-hidden rounded-xl border border-line-strong bg-card shadow-lg">
                <label className="flex items-center gap-2 border-b border-line px-3 py-2">
                  <Search size={12} className="shrink-0 text-ink/40" />
                  <span className="sr-only">Find a colleague</span>
                  <input
                    autoFocus
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Find a colleague"
                    className="w-full bg-transparent text-[12.5px] text-ink placeholder:text-ink/40 focus:outline-none"
                  />
                </label>

                <ul className="max-h-64 overflow-y-auto py-1">
                  {matching.length === 0 ? (
                    <li className="px-3 py-4 text-center text-[12px] text-ink/50">
                      {candidates.length === 0
                        ? "Nobody else has an account in this workspace yet."
                        : "No colleague by that name."}
                    </li>
                  ) : (
                    matching.map((person) => {
                      const ticked = chosen.has(person.userId);
                      return (
                        <li key={person.userId}>
                          <button
                            type="button"
                            onClick={() => toggle(person.userId)}
                            aria-pressed={ticked}
                            className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left transition-colors hover:bg-canvas-sunk/60"
                          >
                            <span
                              className={cn(
                                "grid size-4 shrink-0 place-items-center rounded border transition-colors",
                                ticked
                                  ? "border-royal bg-royal text-white"
                                  : "border-line-strong text-transparent",
                              )}
                            >
                              <Check size={10} strokeWidth={3} />
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-[12.5px] text-ink/92">
                                {person.name || person.email}
                              </span>
                              <span className="block truncate text-[11px] text-ink/50">
                                {person.email}
                                {person.roleLabel ? ` · ${person.roleLabel}` : ""}
                              </span>
                            </span>
                          </button>
                        </li>
                      );
                    })
                  )}
                </ul>

                <div className="flex items-center gap-3 border-t border-line px-3 py-2">
                  <button
                    type="button"
                    onClick={save}
                    disabled={pending || !dirty}
                    className="rounded-full bg-royal px-3 py-1 text-[12px] font-medium text-white transition-colors hover:bg-royal-mid disabled:opacity-40"
                  >
                    {pending ? "Saving…" : "Save"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setOpen(false)}
                    className="text-[12px] text-ink/58 transition-colors hover:text-ink"
                  >
                    cancel
                  </button>
                  <span className="ml-auto text-[11.5px] text-ink/50">
                    {chosen.size} selected
                  </span>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {collaborators.length === 0 ? (
        <p className="mt-3 text-[12px] text-ink/50">
          Nobody added yet.
          {mayEdit
            ? " Add the colleagues who should hear about this work."
            : " Only an administrator, or whoever opened this project, can add people."}
        </p>
      ) : (
        <ul className="mt-3 flex flex-wrap gap-2">
          {collaborators.map((person) => (
            <li
              key={person.userId}
              className="inline-flex items-center gap-2 rounded-full border border-line bg-canvas-sunk px-2.5 py-1 text-[12px] text-ink/80"
              title={
                person.addedByName
                  ? `${person.email} · added by ${person.addedByName}`
                  : person.email
              }
            >
              <span className="truncate">{person.name || person.email}</span>
              {person.roleLabel && (
                <span className="text-[11px] text-ink/50">{person.roleLabel}</span>
              )}
              {mayEdit && (
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => drop(person.userId)}
                  aria-label={`Stop telling ${person.name || person.email} about this project`}
                  className="text-ink/40 transition-colors hover:text-warn disabled:opacity-40"
                >
                  <X size={11} />
                </button>
              )}
            </li>
          ))}
        </ul>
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
