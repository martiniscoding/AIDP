"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  Ban,
  ChevronRight,
  History,
  ListChecks,
  Loader2,
  Pencil,
  Undo2,
} from "lucide-react";
import { cn } from "@/lib/cn";
import {
  CLAUSE_STATUS_META,
  type ClauseStatus,
} from "@/lib/ingest/standards-vocabulary";
import { reviseClauseAction, setClauseStatusAction } from "../actions";

/**
 * A reference standard as the list of rules it is — each of them openable to
 * everything it says, and editable by an administrator.
 *
 * ## Why this is not part of the parse view
 *
 * `ParsedContent` answers "did the pipeline read this document correctly": it
 * shows sections, the source lines behind them, the tables and figures, and
 * what it set aside, with the clauses nested inside expandable rows as the
 * evidence for a section. That is the right shape for checking a parse and the
 * wrong shape for triaging a library — a hundred and seventy rules hidden one
 * section at a time cannot be read as a list, and the question here is not
 * about any one section.
 *
 * ## Why a row opens
 *
 * It used to show the reference, the title and the statement, and stop there.
 * That made the library readable as an index and unreadable as a standard: the
 * requirements are the part a design is actually judged against — on this
 * workspace most contradicting clauses carry requirements no screen showed —
 * and the rationale is what a reviewer needs in order to argue with a verdict.
 * So a row opens onto the whole clause: every part of it, where it sits in the
 * source document, which register row it came from, and what it used to say
 * before somebody rewrote it.
 *
 * Closed by default, and all of them openable at once. A standard read
 * end-to-end is a legitimate thing to want and clicking a hundred and seventy
 * chevrons is not.
 *
 * ## Why the controls are direct, and not proposals
 *
 * Suspending a rule used to raise a proposal in the decision register, which an
 * administrator then approved and published. That was wrong about direction:
 * the decision register is how a new standard is promoted **into** the library,
 * and a standard already in the library must never travel back the other way.
 * One way in, and this screen is the far end of it.
 *
 * So both changes happen here and at once — and because each changes what every
 * future assessment measures, each is an administrator's to make, each asks for
 * a reason, and each is recorded: `ClauseStatusChange` for a status, and for an
 * edit the superseded row itself, which survives verbatim beside the new one.
 * Editing never overwrites: see `reviseClause`.
 *
 * A member sees every word and no control. That is a narrowing from what came
 * before, where anybody could raise a proposal — the knowledge that a payments
 * clause does not apply still belongs to whoever is reading it, and they now
 * have to tell an administrator rather than record it here. Worth knowing as a
 * cost of the rule above.
 */

export type LibraryClause = {
  id: string;
  ref: string;
  title: string;
  statement: string;
  rationale: string;
  requirements: string[];
  guidance: string[];
  category: string;
  registerId: string;
  owner: string;
  registerStatus: string;
  pages: string;
  origin: string;
  status: ClauseStatus;
  revision: { at: string | Date | null; by: string; reason: string } | null;
  previous: {
    title: string;
    statement: string;
    rationale: string;
    requirements: string[];
    guidance: string[];
  } | null;
  lastChange: { at: string | Date; by: string; reason: string } | null;
  /** When a person put this rule in the library, and who. Null for a rule as
   *  the document was parsed — see `added` on the server type. */
  added: { at: string | Date; by: string; fromDecision: boolean } | null;
};

type Filter = "all" | "active" | "suspended";

const FILTERS: { key: Filter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "active", label: "Active" },
  { key: "suspended", label: "Suspended" },
];

/** How a rule was found, said in words a reader of standards would use. */
const ORIGIN_LABEL: Record<string, string> = {
  parser: "read from the document",
  model: "read by a model",
  register: "a register row",
  restored: "restored by a reviewer",
  authored: "written by a reviewer",
};

function when(value: string | Date | null | undefined): string {
  if (!value) return "";
  const date = typeof value === "string" ? new Date(value) : value;
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 10);
}

/**
 * A date as the library says it: "7 Dec 2026".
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

export function ClauseLibrary({
  clauses,
  canEdit,
}: {
  clauses: LibraryClause[];
  /** Whether this reader may change a clause. The server action is the real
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
    let active = 0;
    let suspended = 0;
    for (const clause of clauses) {
      if (clause.status === "suspended") suspended += 1;
      else active += 1;
    }
    return { active, suspended };
  }, [clauses]);

  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return clauses.filter((clause) => {
      if (filter === "active" && clause.status !== "active") return false;
      if (filter === "suspended" && clause.status !== "suspended") return false;
      if (!needle) return true;
      // The whole clause is searched, not its first line. A reader looking for
      // "key rotation" means the rule that requires it, and the phrase is as
      // likely to be in a requirement as in the statement.
      return [
        clause.ref,
        clause.title,
        clause.category,
        clause.registerId,
        clause.owner,
        clause.statement,
        clause.rationale,
        ...clause.requirements,
        ...clause.guidance,
      ]
        .join("\n")
        .toLowerCase()
        .includes(needle);
    });
  }, [clauses, filter, query]);

  // Grouped by the register's own category, in the order the clauses already
  // sit in. A flat list of a hundred and seventy rows is a wall; the category
  // is how the spreadsheet they came from is organised, so it is how the
  // person who wrote them expects to find them.
  const groups = useMemo(() => {
    const out = new Map<string, LibraryClause[]>();
    for (const clause of shown) {
      const key = clause.category || "Uncategorised";
      const list = out.get(key);
      if (list) list.push(clause);
      else out.set(key, [clause]);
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

  const openEverything = () => {
    setAllOpen((open) => !open);
    setFlipped(new Set());
  };

  if (clauses.length === 0) return null;

  return (
    <section className="mb-9">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="flex items-center gap-2 font-display text-[15px] font-semibold tracking-[-0.01em] text-ink/88">
          <ListChecks size={15} className="text-royal" />
          The rules in this standard
          <span className="text-[12px] font-normal text-ink/62">{clauses.length}</span>
        </h2>
        <p className="text-[12px] text-ink/62">
          {counts.suspended > 0
            ? `${counts.active} assessed against, ${counts.suspended} suspended`
            : "Every rule here is assessed against."}
        </p>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap gap-1">
          {FILTERS.map((option) => (
            <button
              key={option.key}
              type="button"
              onClick={() => setFilter(option.key)}
              className={cn(
                "rounded-full border px-2.5 py-1 text-[11.5px] transition-colors",
                filter === option.key
                  ? "border-royal bg-royal text-white"
                  : "border-line bg-card text-ink/68 hover:text-ink/88",
              )}
            >
              {option.label}
              {option.key === "suspended" && counts.suspended > 0
                ? ` (${counts.suspended})`
                : ""}
            </button>
          ))}
        </div>

        {/* Reading the standard straight through is the thing this list was
            worst at, so it is one press rather than a hundred and seventy. */}
        <button
          type="button"
          onClick={openEverything}
          className="rounded-full border border-line bg-card px-2.5 py-1 text-[11.5px] text-ink/68 transition-colors hover:text-ink/88"
        >
          {allOpen ? "Collapse all" : "Read in full"}
        </button>

        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Find a rule"
          className="ml-auto w-full max-w-56 rounded-lg border border-line bg-card px-2.5 py-1.5 text-[12.5px] text-ink/88 placeholder:text-ink/58 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-royal-mid"
        />
      </div>

      {shown.length === 0 ? (
        <p className="rounded-xl border border-line bg-canvas-sunk px-4 py-3 text-[12.5px] text-ink/62">
          No rule here matches that.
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
                {rows.map((clause) => (
                  <ClauseRow
                    key={clause.id}
                    clause={clause}
                    canEdit={canEdit}
                    open={flipped.has(clause.id) ? !allOpen : allOpen}
                    onToggle={() => toggleOne(clause.id)}
                  />
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function ClauseRow({
  clause,
  canEdit,
  open,
  onToggle,
}: {
  clause: LibraryClause;
  canEdit: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("");
  const [editing, setEditing] = useState(false);

  const suspended = clause.status === "suspended";
  const next: ClauseStatus = suspended ? "active" : "suspended";

  const change = () =>
    startTransition(async () => {
      const result = await setClauseStatusAction(clause.id, next, reason);
      setMessage(result.message);
      if (result.ok) {
        setAsking(false);
        setReason("");
        router.refresh();
      }
    });

  return (
    <li
      className={cn(
        "rounded-lg border bg-card",
        suspended ? "border-line opacity-70" : "border-line",
        open && "border-line-strong",
      )}
    >
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1.5 px-3 py-2.5">
        {/* The whole heading opens the clause. The controls sit outside it,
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
              <span className="font-mono text-[11.5px] text-royal">{clause.ref}</span>
              <span
                className={cn(
                  "font-display text-[13px] font-semibold",
                  suspended ? "text-ink/58 line-through decoration-ink/30" : "text-ink/88",
                )}
              >
                {clause.title || "Untitled rule"}
              </span>
              {clause.requirements.length > 0 && (
                <span className="text-[11px] text-ink/58">
                  {clause.requirements.length} requirement
                  {clause.requirements.length === 1 ? "" : "s"}
                </span>
              )}
              {/* When this rule arrived, beside the rule. Closed rows are how
                  this list is read, so a date only the open body carried would
                  not answer the question anybody actually has here: a standard
                  published out of a decision last week sits in the same book
                  as one the organisation has run on for years, and nothing
                  else on the row tells them apart. */}
              {clause.added && day(clause.added.at) && (
                <span
                  className="rounded border border-line bg-canvas-sunk px-1.5 py-px font-normal text-[10.5px] text-ink/60"
                  title={`${
                    clause.added.fromDecision
                      ? "Published from the decision register"
                      : "Rewritten in the library"
                  }${clause.added.by ? ` by ${clause.added.by}` : ""} on ${day(
                    clause.added.at,
                  )}`}
                >
                  Added {day(clause.added.at)}
                </span>
              )}
            </span>
            {clause.statement && (
              <span
                className={cn(
                  "mt-1 block text-[12px] leading-relaxed text-ink/68",
                  // Closed, the statement is the summary; open, it is said in
                  // full under its own label, so it is not printed twice.
                  open ? "hidden" : "line-clamp-2",
                )}
              >
                {clause.statement}
              </span>
            )}
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-2">
          <span
            className={cn(
              "rounded-md border px-2 py-0.5 text-[11px]",
              suspended
                ? "border-line bg-canvas-sunk text-ink/62"
                : "border-ok-line bg-ok-tint text-ok",
            )}
            title={CLAUSE_STATUS_META[clause.status].blurb}
          >
            {CLAUSE_STATUS_META[clause.status].label}
          </span>

          {canEdit && !asking && !editing && (
            <>
              <button
                type="button"
                disabled={pending}
                onClick={() => {
                  setEditing(true);
                  if (!open) onToggle();
                }}
                title="Change what this rule says"
                className="inline-flex items-center gap-1.5 rounded-full border border-line bg-card px-2.5 py-1 text-[11px] text-ink/68 transition-colors hover:text-ink/88 disabled:opacity-50"
              >
                <Pencil size={11} />
                Edit
              </button>
              <button
                type="button"
                disabled={pending}
                onClick={() => setAsking(true)}
                title={suspended ? "Require this rule again" : "Stop requiring this rule"}
                className="inline-flex items-center gap-1.5 rounded-full border border-line bg-card px-2.5 py-1 text-[11px] text-ink/68 transition-colors hover:text-ink/88 disabled:opacity-50"
              >
                {suspended ? <Undo2 size={11} /> : <Ban size={11} />}
                {suspended ? "Make active" : "Suspend"}
              </button>
            </>
          )}
        </div>
      </div>

      {/* The reason is asked for before the change, not after it. The server
          requires one — an unexplained withdrawal of a rule the whole
          organisation is judged against is the one thing an auditor asks
          about — so collecting it here is what keeps the refusal from being
          the way somebody finds out. */}
      {canEdit && asking && (
        <div className="mx-3 mb-2.5 flex flex-wrap items-center gap-2 rounded-lg border border-line bg-canvas-sunk px-2.5 py-2">
          <label className="sr-only" htmlFor={`reason-${clause.id}`}>
            Why {suspended ? "this rule is required again" : "this rule is no longer required"}
          </label>
          <input
            id={`reason-${clause.id}`}
            autoFocus
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder={
              suspended ? "Why is it required again?" : "Why is it no longer required?"
            }
            className="min-w-48 flex-1 rounded-md border border-line bg-card px-2 py-1 text-[12px] text-ink/88 placeholder:text-ink/52 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-royal-mid"
          />
          <button
            type="button"
            disabled={pending || !reason.trim()}
            onClick={change}
            className="inline-flex items-center gap-1.5 rounded-md bg-royal px-2.5 py-1 text-[11.5px] font-medium text-white transition-colors hover:bg-royal-mid disabled:opacity-50"
          >
            {pending && <Loader2 size={11} className="animate-spin" />}
            {suspended ? "Make active" : "Suspend"}
          </button>
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              setAsking(false);
              setReason("");
            }}
            className="text-[11.5px] text-ink/62 hover:text-ink/82 disabled:opacity-50"
          >
            Cancel
          </button>
        </div>
      )}

      {editing ? (
        <ClauseEditor
          clause={clause}
          onDone={(note) => {
            setEditing(false);
            setMessage(note);
          }}
          onCancel={() => setEditing(false)}
        />
      ) : (
        open && <ClauseBody clause={clause} />
      )}

      {/* Who set it aside and why. A suspended rule with no reason beside it is
          the thing somebody re-litigates in six months because nobody can
          remember the argument. Kept out of the open body on purpose: it is
          true of the row whether it is open or not. */}
      {suspended && clause.lastChange && (
        <p className="px-3 pb-2.5 text-[11px] text-ink/58">
          Suspended by {clause.lastChange.by || "an administrator"}
          {clause.lastChange.reason ? ` — ${clause.lastChange.reason}` : ""}
        </p>
      )}

      {message && <p className="px-3 pb-2.5 text-[11px] text-ink/72">{message}</p>}
    </li>
  );
}

/** A labelled part of the clause, in the shape the parse view uses. */
function Part({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="text-[10.5px] uppercase tracking-[0.09em] text-ink/50">{label}</p>
      <div className="mt-0.5 text-[12.5px] leading-relaxed whitespace-pre-wrap text-ink/82">
        {children}
      </div>
    </div>
  );
}

/** Everything the standard says about this rule. */
function ClauseBody({ clause }: { clause: LibraryClause }) {
  const meta = [
    clause.registerId && clause.registerId !== clause.ref ? `Register ${clause.registerId}` : "",
    clause.owner ? `Owner ${clause.owner}` : "",
    // The register's own Status column, named so it cannot be read as the
    // clause's status in this library — they answer different questions.
    clause.registerStatus ? `Register status ${clause.registerStatus}` : "",
    clause.pages ? `p${clause.pages}` : "",
    ORIGIN_LABEL[clause.origin] ?? clause.origin,
  ].filter(Boolean);

  return (
    <div className="space-y-3 border-t border-line-soft px-3 py-3">
      <Part label="Statement">{clause.statement || "— nothing was extracted here —"}</Part>

      {clause.rationale && <Part label="Rationale">{clause.rationale}</Part>}

      {clause.requirements.length > 0 ? (
        <Part label={`Requirements (${clause.requirements.length})`}>
          <ol className="list-decimal space-y-1 pl-4">
            {clause.requirements.map((line, index) => (
              <li key={index}>{line}</li>
            ))}
          </ol>
        </Part>
      ) : (
        // Said rather than left blank: a clause with no requirements is judged
        // on its statement alone, and that is the difference between a rule
        // that can be measured and one that cannot.
        <p className="text-[11.5px] text-warn">
          No requirements — this rule is judged on its statement alone.
        </p>
      )}

      {clause.guidance.length > 0 && (
        <Part label={`Guidance (${clause.guidance.length})`}>
          <ul className="list-disc space-y-1 pl-4">
            {clause.guidance.map((line, index) => (
              <li key={index}>{line}</li>
            ))}
          </ul>
        </Part>
      )}

      {meta.length > 0 && (
        <p className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-ink/58">
          {meta.map((entry) => (
            <span key={entry}>{entry}</span>
          ))}
        </p>
      )}

      {/* What it used to say, where somebody has changed it. An edited rule
          with no sight of the previous wording asks the reader to take it on
          trust that the change was small. */}
      {clause.previous && (
        <details className="rounded-lg border border-line bg-canvas-sunk/60 px-2.5 py-2">
          <summary className="cursor-pointer text-[11.5px] text-ink/68">
            <History size={11} className="mr-1.5 inline" aria-hidden="true" />
            {clause.revision
              ? `Rewritten by ${clause.revision.by || "an administrator"}${
                  when(clause.revision.at) ? ` on ${when(clause.revision.at)}` : ""
                }${clause.revision.reason ? ` — ${clause.revision.reason}` : ""}`
              : "This rule replaced an earlier version"}
          </summary>
          <div className="mt-2 space-y-2 border-t border-line-soft pt-2">
            <p className="text-[10.5px] uppercase tracking-[0.09em] text-ink/50">
              Previously
            </p>
            {clause.previous.title && clause.previous.title !== clause.title && (
              <p className="text-[12px] text-ink/72">{clause.previous.title}</p>
            )}
            <p className="text-[12px] leading-relaxed whitespace-pre-wrap text-ink/72">
              {clause.previous.statement}
            </p>
            {clause.previous.requirements.length > 0 && (
              <ol className="list-decimal space-y-0.5 pl-4 text-[12px] text-ink/72">
                {clause.previous.requirements.map((line, index) => (
                  <li key={index}>{line}</li>
                ))}
              </ol>
            )}
            <p className="text-[11px] text-ink/54">
              Reports written before the change still cite this wording, which is why it is
              kept rather than overwritten.
            </p>
          </div>
        </details>
      )}
    </div>
  );
}

const FIELD =
  "mt-1 w-full rounded-md border border-line bg-card px-2 py-1.5 text-[12.5px] leading-relaxed text-ink/88 placeholder:text-ink/52 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-royal-mid";
const LABEL = "text-[10.5px] uppercase tracking-[0.09em] text-ink/50";

/**
 * Change what a rule says.
 *
 * One line per requirement, because that is what a requirement is — the server
 * splits on newlines and drops the blanks, so a trailing empty line is not an
 * empty obligation.
 *
 * The reason is part of the form rather than a confirmation after it: the
 * server refuses an edit without one, and a refusal is a poor way to learn
 * that the library keeps a record of who changed its rules.
 */
function ClauseEditor({
  clause,
  onDone,
  onCancel,
}: {
  clause: LibraryClause;
  onDone: (message: string) => void;
  onCancel: () => void;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState(clause.title);
  const [statement, setStatement] = useState(clause.statement);
  const [rationale, setRationale] = useState(clause.rationale);
  const [requirements, setRequirements] = useState(clause.requirements.join("\n"));
  const [guidance, setGuidance] = useState(clause.guidance.join("\n"));
  const [reason, setReason] = useState("");

  const save = () =>
    startTransition(async () => {
      const result = await reviseClauseAction(
        clause.id,
        {
          title,
          statement,
          rationale,
          requirements: requirements.split("\n"),
          guidance: guidance.split("\n"),
        },
        reason,
      );
      if (result.ok) {
        onDone(result.message);
        router.refresh();
      } else {
        setError(result.message);
      }
    });

  return (
    <div className="space-y-2.5 border-t border-line-soft bg-canvas-sunk/60 px-3 py-3">
      <p className="text-[11.5px] text-ink/62">
        Saving records a new version of {clause.ref || "this rule"} and retires this one.
        The next assessment judges the new wording; reports already written keep the old.
      </p>

      <label className="block">
        <span className={LABEL}>Title</span>
        <input
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          className={FIELD}
          placeholder="What the rule is called"
        />
      </label>

      <label className="block">
        <span className={LABEL}>Statement</span>
        <textarea
          value={statement}
          onChange={(event) => setStatement(event.target.value)}
          rows={3}
          className={FIELD}
          placeholder="What the standard requires, in its own words"
        />
      </label>

      <label className="block">
        <span className={LABEL}>Rationale</span>
        <textarea
          value={rationale}
          onChange={(event) => setRationale(event.target.value)}
          rows={2}
          className={FIELD}
          placeholder="Why it is required"
        />
      </label>

      <label className="block">
        <span className={LABEL}>Requirements — one per line</span>
        <textarea
          value={requirements}
          onChange={(event) => setRequirements(event.target.value)}
          rows={4}
          className={cn(FIELD, "font-mono text-[12px]")}
          placeholder="Each obligation a design is measured against, on its own line"
        />
      </label>

      <label className="block">
        <span className={LABEL}>Guidance — one per line</span>
        <textarea
          value={guidance}
          onChange={(event) => setGuidance(event.target.value)}
          rows={2}
          className={cn(FIELD, "font-mono text-[12px]")}
          placeholder="How to implement it, where the standard says"
        />
      </label>

      <label className="block">
        <span className={LABEL}>Why this is changing</span>
        <input
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          className={FIELD}
          placeholder="Kept with the new version, for whoever reads it next"
        />
      </label>

      {error && <p className="text-[11.5px] text-warn">{error}</p>}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={pending || !reason.trim() || !statement.trim()}
          onClick={save}
          className="inline-flex items-center gap-1.5 rounded-md bg-royal px-3 py-1.5 text-[12px] font-medium text-white transition-colors hover:bg-royal-mid disabled:opacity-50"
        >
          {pending && <Loader2 size={12} className="animate-spin" />}
          Save new version
        </button>
        <button
          type="button"
          disabled={pending}
          onClick={onCancel}
          className="text-[12px] text-ink/62 hover:text-ink/82 disabled:opacity-50"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
