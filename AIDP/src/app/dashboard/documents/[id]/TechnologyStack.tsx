"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  ChevronRight,
  History,
  Layers,
  Pencil,
  RefreshCcw,
  Shuffle,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { Pill } from "@/components/ui/Pill";
import {
  TECH_STATUSES,
  TECH_STATUS_META,
  type TechStatus,
} from "@/lib/ingest/technology-vocabulary";
import { reviseTechnologyAction, setTechnologyStatusAction } from "../actions";

/**
 * The organisation's technology stack as the list of positions it is — each
 * row openable to everything the register says, and editable by an
 * administrator.
 *
 * ## Why this is not the clause library
 *
 * They look alike on purpose and answer different questions. A clause is a
 * **rule**, and the question a reader brings to one is "what does this require
 * of my design". A stack row is a **position** — "the organisation says Adopt
 * about Kafka" — and the question is "may I use this, and if not, what does it
 * cost me to ask". So the position is the loudest thing on a closed row, the
 * filters are the four positions rather than active/suspended, and the figure
 * in the header counts what is approved for new work rather than what exists.
 *
 * Before this screen, a stack document rendered through `ClauseLibrary`, which
 * returns null when a document has no clauses — and a stack has none, by
 * design. So uploading one produced a page with a title, a parse, and no sign
 * of the two hundred and twenty-seven rows that had just been read out of it.
 *
 * ## Why the position is the only control that asks for a reason
 *
 * It is the only one that changes what a future assessment says. `stack.py`
 * matches the technologies a design names against these positions, so moving a
 * row off Hold stops a breach being reported — and that is an act somebody has
 * to be able to point at later. The descriptive columns are corrections to a
 * register entry, and asking for a reason on each would teach people to type
 * "typo" until the field meant nothing. See the note in technologies.ts.
 *
 * ## Why the re-parse warning is on the screen and not in a tooltip
 *
 * Uploading the workbook again overwrites every column, a human edit included.
 * Someone who has just spent ten minutes correcting owners is owed that fact
 * before they start, not after an upload has quietly undone it.
 */

export type StackRow = {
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
  history: {
    id: string;
    from: TechStatus | null;
    to: TechStatus;
    source: string;
    byName: string;
    note: string;
    at: string | Date;
  }[];
  edited: { byName: string; at: string | Date } | null;
};

type Filter = "all" | TechStatus;

/**
 * A date as the register says it: "7 Dec 2026".
 *
 * Pinned to en-GB rather than the reader's locale, like every other date in a
 * client component here: the server renders this markup first and a locale the
 * browser disagrees with is a hydration mismatch.
 */
function day(value: string | Date | null | undefined): string {
  if (!value) return "";
  const date = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

const input =
  "w-full rounded-lg border border-line bg-card px-2.5 py-1.5 text-[12.5px] text-ink/88 placeholder:text-ink/50 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-royal-mid";

export function TechnologyStack({
  technologies,
  canEdit,
}: {
  technologies: StackRow[];
  /** Whether this reader may change a row. The server action is the real
   *  control; this only withholds one that would be refused. */
  canEdit: boolean;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  // Which rows are open, and which way the "open everything" control points.
  // Held as a set of exceptions to that default, so toggling one row after
  // opening all of them does what it looks like it does.
  const [allOpen, setAllOpen] = useState(false);
  const [flipped, setFlipped] = useState<Set<string>>(new Set());

  const counts = useMemo(() => {
    const out: Record<TechStatus, number> = { hold: 0, assess: 0, trial: 0, adopt: 0 };
    for (const row of technologies) out[row.status] += 1;
    return out;
  }, [technologies]);

  // What the stack permits in new work, against what it merely lists. EA-007
  // is the reason this is the headline figure rather than the row count: only
  // Adopt is approval, so "227 technologies" overstates what a design may
  // reach for by the width of the other three positions.
  const open = counts.adopt;
  const closed = technologies.length - open;

  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return technologies.filter((row) => {
      if (filter !== "all" && row.status !== filter) return false;
      if (!needle) return true;
      // The whole row is searched, not its name. Somebody looking for
      // "lakehouse" means the technology whose scenarios say so, and the
      // phrase is as likely to be in the justification as in the title.
      return [
        row.name,
        row.category,
        row.approvedVersions,
        row.justification,
        row.scenarios,
        row.owner,
        row.notes,
      ]
        .join("\n")
        .toLowerCase()
        .includes(needle);
    });
  }, [technologies, filter, query]);

  // Grouped by the register's own category, in the order the rows already sit
  // in. A flat list of two hundred and twenty-seven rows is a wall; the
  // category is how the spreadsheet is organised, so it is how the person who
  // wrote it expects to find things.
  const groups = useMemo(() => {
    const out = new Map<string, StackRow[]>();
    for (const row of shown) {
      const key = row.category || "Uncategorised";
      const list = out.get(key);
      if (list) list.push(row);
      else out.set(key, [row]);
    }
    return [...out];
  }, [shown]);

  const toggleOne = (id: string) =>
    setFlipped((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  if (technologies.length === 0) return null;

  return (
    <section className="mb-9">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="flex items-center gap-2 font-display text-[15px] font-semibold tracking-[-0.01em] text-ink/88">
          <Layers size={15} className="text-royal" />
          The technologies in this stack
          <span className="text-[12px] font-normal text-ink/62">{technologies.length}</span>
        </h2>
        <p className="text-[12px] text-ink/62">
          {closed > 0
            ? `${open} approved for new work, ${closed} not`
            : "Every technology here is approved for new work."}
        </p>
      </div>

      {/* The premise the rest of the screen rests on, said once at the top.
          Without it the four words are just colours. */}
      <p className="mb-3 rounded-xl border border-line bg-canvas-sunk px-3.5 py-2.5 text-[12px] leading-relaxed text-ink/68">
        A position is not a rule — it is what the organisation says about a
        technology. Only <span className="text-ink/88">Adopt</span> is approval
        for new production work; Trial and Assess mean no decision has been
        taken yet. An assessment raises any design that names a technology
        outside Adopt, or one this register has never heard of.
      </p>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap gap-1">
          <button
            type="button"
            onClick={() => setFilter("all")}
            className={cn(
              "rounded-full border px-2.5 py-1 text-[11.5px] transition-colors",
              filter === "all"
                ? "border-royal bg-royal text-white"
                : "border-line bg-card text-ink/68 hover:text-ink/88",
            )}
          >
            All
          </button>
          {TECH_STATUSES.map((status) => (
            <button
              key={status}
              type="button"
              onClick={() => setFilter(status)}
              title={TECH_STATUS_META[status].blurb}
              className={cn(
                "rounded-full border px-2.5 py-1 text-[11.5px] transition-colors",
                filter === status
                  ? "border-royal bg-royal text-white"
                  : "border-line bg-card text-ink/68 hover:text-ink/88",
              )}
            >
              {TECH_STATUS_META[status].label}
              {counts[status] > 0 ? ` (${counts[status]})` : ""}
            </button>
          ))}
        </div>

        <button
          type="button"
          onClick={() => {
            setAllOpen((value) => !value);
            setFlipped(new Set());
          }}
          className="rounded-full border border-line bg-card px-2.5 py-1 text-[11.5px] text-ink/68 transition-colors hover:text-ink/88"
        >
          {allOpen ? "Collapse all" : "Read in full"}
        </button>

        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Find a technology"
          className="ml-auto w-full max-w-56 rounded-lg border border-line bg-card px-2.5 py-1.5 text-[12.5px] text-ink/88 placeholder:text-ink/58 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-royal-mid"
        />
      </div>

      {shown.length === 0 ? (
        <p className="rounded-xl border border-line bg-canvas-sunk px-4 py-3 text-[12.5px] text-ink/62">
          No technology here matches that.
        </p>
      ) : (
        <div className="space-y-5">
          {groups.map(([category, rows]) => (
            <div key={category}>
              <p className="mb-1.5 text-[11.5px] font-medium uppercase tracking-[0.04em] text-ink/54">
                {category}
                <span className="ml-1.5 font-normal normal-case tracking-normal text-ink/45">
                  {rows.length}
                </span>
              </p>
              <ul className="space-y-1.5">
                {rows.map((row) => (
                  <TechnologyRow
                    key={row.id}
                    row={row}
                    canEdit={canEdit}
                    open={flipped.has(row.id) ? !allOpen : allOpen}
                    onToggle={() => toggleOne(row.id)}
                  />
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}

      {canEdit && (
        <p className="mt-4 flex items-start gap-1.5 text-[11.5px] leading-relaxed text-ink/58">
          <RefreshCcw size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>
            Uploading this workbook again replaces every value here with what
            the sheet says, edits included. The record of who moved a position,
            and why, is kept either way.
          </span>
        </p>
      )}
    </section>
  );
}

function TechnologyRow({
  row,
  canEdit,
  open,
  onToggle,
}: {
  row: StackRow;
  canEdit: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [moving, setMoving] = useState(false);
  const [editing, setEditing] = useState(false);
  const [wanted, setWanted] = useState<TechStatus>(row.status);
  const [reason, setReason] = useState("");
  const [patch, setPatch] = useState({
    category: row.category,
    approvedVersions: row.approvedVersions,
    justification: row.justification,
    scenarios: row.scenarios,
    owner: row.owner,
    lastReviewedDate: row.lastReviewedDate,
    notes: row.notes,
  });

  const meta = TECH_STATUS_META[row.status];
  // Everything but Adopt is a position an assessment will raise, so the row is
  // held back visually in the same way a suspended clause is — present, legible
  // and plainly not the default.
  const permitted = row.status === "adopt";

  const move = () =>
    startTransition(async () => {
      const result = await setTechnologyStatusAction(row.id, wanted, reason);
      setMessage({ ok: result.ok, text: result.message });
      if (result.ok) {
        setMoving(false);
        setReason("");
        router.refresh();
      }
    });

  const save = () =>
    startTransition(async () => {
      const result = await reviseTechnologyAction(row.id, patch);
      setMessage({ ok: result.ok, text: result.message });
      if (result.ok) {
        setEditing(false);
        router.refresh();
      }
    });

  return (
    <li
      className={cn(
        "rounded-lg border bg-card",
        open ? "border-line-strong" : "border-line",
      )}
    >
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1.5 px-3 py-2.5">
        {/* The whole heading opens the row. The controls sit outside it,
            because a button inside a button is neither. */}
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          className={cn(
            "-m-1 flex min-w-0 flex-1 items-start gap-2 rounded-md p-1 text-left",
            "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-royal-mid",
          )}
        >
          <ChevronRight
            size={12}
            aria-hidden="true"
            className={cn(
              "mt-1.5 shrink-0 text-ink/40 transition-transform duration-200",
              open && "rotate-90",
            )}
          />
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span
                className={cn(
                  "font-display text-[13px] font-semibold",
                  permitted ? "text-ink/88" : "text-ink/72",
                )}
              >
                {row.name}
              </span>
              {row.approvedVersions && (
                <span className="font-mono text-[11px] text-ink/58">
                  {row.approvedVersions}
                </span>
              )}
              {/* A position a person moved, said on the closed row. The list is
                  read closed, and "this is not what the workbook said" is the
                  one thing a reader cannot work out from the position alone. */}
              {row.edited && (
                <span
                  className="rounded border border-line bg-canvas-sunk px-1.5 py-px text-[10.5px] font-normal text-ink/60"
                  title={`Moved by ${row.edited.byName || "an administrator"} on ${day(row.edited.at)}`}
                >
                  Edited {day(row.edited.at)}
                </span>
              )}
            </span>
            {row.justification && (
              <span
                className={cn(
                  "mt-1 block text-[12px] leading-relaxed text-ink/68",
                  // Closed, the justification is the summary; open, it is said
                  // in full under its own label, so it is not printed twice.
                  open ? "hidden" : "line-clamp-2",
                )}
              >
                {row.justification}
              </span>
            )}
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-2">
          <Pill tone={meta.tone} title={meta.blurb}>
            {meta.label}
          </Pill>

          {canEdit && !moving && !editing && (
            <>
              <button
                type="button"
                disabled={pending}
                onClick={() => {
                  setEditing(true);
                  if (!open) onToggle();
                }}
                title="Correct what this register says about the technology"
                className="inline-flex items-center gap-1.5 rounded-full border border-line bg-card px-2.5 py-1 text-[11px] text-ink/68 transition-colors hover:text-ink/88 disabled:opacity-50"
              >
                <Pencil size={11} />
                Edit
              </button>
              <button
                type="button"
                disabled={pending}
                onClick={() => {
                  setMoving(true);
                  setWanted(row.status === "adopt" ? "hold" : "adopt");
                  if (!open) onToggle();
                }}
                title="Move this technology to a different position"
                className="inline-flex items-center gap-1.5 rounded-full border border-line bg-card px-2.5 py-1 text-[11px] text-ink/68 transition-colors hover:text-ink/88 disabled:opacity-50"
              >
                <Shuffle size={11} />
                Move
              </button>
            </>
          )}
        </div>
      </div>

      {/* The reason is asked for before the move, not after it. The server
          requires one: a position that changes what every future assessment
          reports, with nothing on the record saying why, is the gap this
          register exists to close. */}
      {moving && (
        <div className="border-t border-line px-3 py-3">
          <div className="flex flex-wrap items-end gap-2">
            <label className="block">
              <span className="mb-1 block text-[11.5px] text-ink/62">Move to</span>
              <select
                value={wanted}
                onChange={(event) => setWanted(event.target.value as TechStatus)}
                className={cn(input, "w-auto cursor-pointer pr-7")}
              >
                {TECH_STATUSES.filter((status) => status !== row.status).map((status) => (
                  <option key={status} value={status}>
                    {TECH_STATUS_META[status].label}
                  </option>
                ))}
              </select>
            </label>
            <label className="block min-w-48 flex-1">
              <span className="mb-1 block text-[11.5px] text-ink/62">
                Why it is moving
              </span>
              <input
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                placeholder="Superseded by Aurora PostgreSQL; no new work on it."
                className={input}
              />
            </label>
          </div>
          <p className="mt-2 text-[11.5px] text-ink/58">
            {TECH_STATUS_META[wanted].blurb} This changes what the next
            assessment reports; reports already written keep what they said.
          </p>
          <div className="mt-2.5 flex items-center gap-2">
            <button
              type="button"
              disabled={pending || !reason.trim()}
              onClick={move}
              className="rounded-full bg-royal px-3.5 py-1.5 text-[12px] font-medium text-white disabled:opacity-50"
            >
              {pending ? "Moving…" : `Move to ${TECH_STATUS_META[wanted].label}`}
            </button>
            <button
              type="button"
              disabled={pending}
              onClick={() => {
                setMoving(false);
                setReason("");
                setMessage(null);
              }}
              className="rounded-full px-3 py-1.5 text-[12px] text-ink/68 hover:text-ink"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {open && (
        <div className="border-t border-line px-3 py-3">
          {editing ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field
                label="Category"
                value={patch.category}
                onChange={(v) => setPatch({ ...patch, category: v })}
              />
              <Field
                label="Approved version(s)"
                value={patch.approvedVersions}
                onChange={(v) => setPatch({ ...patch, approvedVersions: v })}
              />
              <Field
                label="Owner"
                value={patch.owner}
                onChange={(v) => setPatch({ ...patch, owner: v })}
              />
              <Field
                label="Last reviewed"
                value={patch.lastReviewedDate}
                onChange={(v) => setPatch({ ...patch, lastReviewedDate: v })}
              />
              <div className="sm:col-span-2">
                <Field
                  label="Justification"
                  rows={3}
                  value={patch.justification}
                  onChange={(v) => setPatch({ ...patch, justification: v })}
                />
              </div>
              <div className="sm:col-span-2">
                <Field
                  label="Scenarios in which this needs to be used"
                  rows={3}
                  value={patch.scenarios}
                  onChange={(v) => setPatch({ ...patch, scenarios: v })}
                />
              </div>
              <div className="sm:col-span-2">
                <Field
                  label="Notes"
                  rows={2}
                  value={patch.notes}
                  onChange={(v) => setPatch({ ...patch, notes: v })}
                />
              </div>
              <div className="flex items-center gap-2 sm:col-span-2">
                <button
                  type="button"
                  disabled={pending}
                  onClick={save}
                  className="rounded-full bg-royal px-3.5 py-1.5 text-[12px] font-medium text-white disabled:opacity-50"
                >
                  {pending ? "Saving…" : "Save"}
                </button>
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => {
                    setEditing(false);
                    setMessage(null);
                  }}
                  className="rounded-full px-3 py-1.5 text-[12px] text-ink/68 hover:text-ink"
                >
                  Cancel
                </button>
                <span className="text-[11.5px] text-ink/58">
                  The position is changed with Move, not here.
                </span>
              </div>
            </div>
          ) : (
            <dl className="grid gap-x-6 gap-y-2.5 sm:grid-cols-2">
              <Said label="Justification" value={row.justification} wide />
              <Said label="Scenarios in which this needs to be used" value={row.scenarios} wide />
              <Said label="Approved version(s)" value={row.approvedVersions} mono />
              <Said label="Owner" value={row.owner} />
              <Said label="Added" value={row.addedDate} />
              <Said label="Last reviewed" value={row.lastReviewedDate} />
              <Said label="Notes" value={row.notes} wide />
            </dl>
          )}

          {row.history.length > 0 && !editing && (
            <div className="mt-3 border-t border-line pt-2.5">
              <p className="mb-1.5 flex items-center gap-1.5 text-[11.5px] font-medium text-ink/62">
                <History size={11} aria-hidden="true" />
                Where this position came from
              </p>
              <ul className="space-y-1">
                {row.history.map((change) => (
                  <li key={change.id} className="text-[11.5px] leading-relaxed text-ink/62">
                    <span className="text-ink/80">
                      {change.from
                        ? `${TECH_STATUS_META[change.from].label} → ${TECH_STATUS_META[change.to].label}`
                        : `Read as ${TECH_STATUS_META[change.to].label}`}
                    </span>
                    {" · "}
                    {change.source === "ingested"
                      ? "from the workbook"
                      : `by ${change.byName || "an administrator"}`}
                    {day(change.at) ? ` · ${day(change.at)}` : ""}
                    {change.note && (
                      <span className="block text-ink/58">{change.note}</span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {message && (
        <p
          role="status"
          className={cn(
            "border-t border-line px-3 py-2 text-[12px]",
            message.ok ? "text-ok" : "text-warn",
          )}
        >
          {message.text}
        </p>
      )}
    </li>
  );
}

/** One value the register states, or nothing at all where it does not. */
function Said({
  label,
  value,
  wide,
  mono,
}: {
  label: string;
  value: string;
  wide?: boolean;
  mono?: boolean;
}) {
  if (!value.trim()) return null;
  return (
    <div className={cn(wide && "sm:col-span-2")}>
      <dt className="text-[11px] uppercase tracking-[0.04em] text-ink/54">{label}</dt>
      <dd
        className={cn(
          "mt-0.5 text-[12.5px] leading-relaxed text-ink/80",
          mono && "font-mono text-[12px]",
        )}
      >
        {value}
      </dd>
    </div>
  );
}

function Field({
  label,
  value,
  onChange,
  rows,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  rows?: number;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-[11.5px] text-ink/62">{label}</span>
      {rows ? (
        <textarea
          rows={rows}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          className={cn(input, "resize-y")}
        />
      ) : (
        <input
          value={value}
          onChange={(event) => onChange(event.target.value)}
          className={input}
        />
      )}
    </label>
  );
}
