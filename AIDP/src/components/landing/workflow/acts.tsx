"use client";

import { motion } from "framer-motion";
import {
  AlertTriangle,
  Check,
  CircleDot,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  Quote,
} from "lucide-react";
import { CountUp } from "@/components/ui/CountUp";

/**
 * The four acts that play inside the workflow frame.
 *
 * Everything here is a drawing, not the product: no request is made, no
 * document is read, and every name, clause and verdict below is invented for
 * the page. That is deliberate — this is the explainer a visitor watches
 * before they have an account, so it has to run on a marketing page with no
 * session, no seeded organisation and no model spend behind it. What it
 * borrows from the product is the *shape*: the same intake tray, the same
 * clause rows, the same three verdicts, so the screens a visitor eventually
 * signs in to are recognisably the ones they were shown.
 *
 * Each act is mounted fresh when its stage becomes current — the player keys
 * them on the stage index — so entrance animations replay on every pass and
 * on every click back. None of them hold state of their own; the delays below
 * are the whole choreography, and they are tuned to finish inside the dwell
 * time the player gives that stage.
 *
 * `reduced` is threaded through rather than read here so that every act makes
 * the same promise: under `prefers-reduced-motion` the act renders its
 * *finished* state immediately. Not a faster animation — none. A reader who
 * has asked for stillness still gets the whole picture, because the finished
 * state is the information and the movement was only ever the pleasure.
 */

const EASE = [0.16, 1, 0.3, 1] as const;

type ActProps = { reduced: boolean };

/** Fade-and-rise with a delay, collapsed to nothing under reduced motion. */
function enter(reduced: boolean, delay: number, y = 12) {
  return {
    initial: { opacity: 0, y: reduced ? 0 : y },
    animate: { opacity: 1, y: 0 },
    transition: reduced ? { duration: 0 } : { duration: 0.38, delay, ease: EASE },
  };
}

/** The label above each half of an act. */
function Caption({ children }: { children: React.ReactNode }) {
  return (
    <p className="mb-3 text-[11px] font-medium tracking-[0.07em] text-ink/45 uppercase">
      {children}
    </p>
  );
}

/* ------------------------------------------------------------------ 1 --- */

const FILES = [
  { name: "Meridian-HIE-Architecture.pdf", size: "4.2 MB", Icon: FileText },
  { name: "integration-topology.png", size: "1.1 MB", Icon: ImageIcon },
  { name: "non-functional-requirements.xlsx", size: "86 KB", Icon: FileSpreadsheet },
];

/**
 * Submit. Three uploads land in the tray and an assessment type is chosen.
 *
 * The progress bars are the only honest way to show this stage: an upload
 * that simply appears reads as a list of filenames, and the thing being
 * described is the moment of handing work over.
 */
export function SubmitAct({ reduced }: ActProps) {
  return (
    <div className="flex h-full flex-col gap-5 lg:flex-row">
      <div className="flex min-w-0 flex-1 flex-col">
        <Caption>Intake</Caption>
        <div className="flex flex-1 flex-col justify-center gap-2.5 rounded-[14px] border border-dashed border-line-strong bg-canvas/50 p-3.5">
          {FILES.map((file, i) => {
            const land = 0.08 + i * 0.26;
            return (
              <motion.div
                key={file.name}
                {...enter(reduced, land)}
                className="flex items-center gap-3 rounded-[11px] border border-line-soft bg-card px-3 py-2.5 shadow-[0_1px_2px_-1px_rgba(4,42,65,0.1)]"
              >
                <span className="grid size-8 shrink-0 place-items-center rounded-[9px] bg-royal-tint text-royal">
                  <file.Icon size={15} strokeWidth={1.9} />
                </span>

                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12.5px] font-medium text-ink/84">
                    {file.name}
                  </span>
                  {/* The bar fills, then the row is done. Under reduced motion
                      it is simply already full. */}
                  <span className="mt-1.5 block h-[3px] w-full overflow-hidden rounded-full bg-canvas-sunk">
                    <motion.span
                      className="block h-full rounded-full bg-[linear-gradient(90deg,#0a6ea8,#004671)]"
                      initial={{ width: reduced ? "100%" : "0%" }}
                      animate={{ width: "100%" }}
                      transition={
                        reduced
                          ? { duration: 0 }
                          : { duration: 0.58, delay: land + 0.1, ease: "easeInOut" }
                      }
                    />
                  </span>
                </span>

                <motion.span
                  initial={{ opacity: reduced ? 1 : 0, scale: reduced ? 1 : 0.7 }}
                  animate={{ opacity: 1, scale: 1 }}
                  transition={
                    reduced
                      ? { duration: 0 }
                      : { duration: 0.3, delay: land + 0.7, ease: EASE }
                  }
                  className="grid size-5 shrink-0 place-items-center rounded-full bg-ok-tint text-ok"
                >
                  <Check size={12} strokeWidth={2.6} />
                </motion.span>

                <span className="hidden w-[52px] shrink-0 text-right text-[11px] tabular-nums text-ink/45 sm:block">
                  {file.size}
                </span>
              </motion.div>
            );
          })}
        </div>
      </div>

      <div className="lg:w-[210px]">
        <Caption>Assessment type</Caption>
        <div className="flex flex-col gap-2">
          {["Compliance", "Compliance + risk"].map((type, i) => {
            const chosen = i === 1;
            return (
              <motion.div
                key={type}
                {...enter(reduced, 0.34 + i * 0.09)}
                className={
                  chosen
                    ? "flex items-center gap-2.5 rounded-[11px] border-[1.5px] border-royal bg-royal-tint px-3 py-2.5 text-[12.5px] font-medium text-royal-deep"
                    : "flex items-center gap-2.5 rounded-[11px] border border-line bg-card px-3 py-2.5 text-[12.5px] text-ink/62"
                }
              >
                <CircleDot
                  size={14}
                  strokeWidth={2}
                  className={chosen ? "text-royal" : "text-ink/25"}
                />
                {type}
              </motion.div>
            );
          })}
        </div>

        <motion.p
          {...enter(reduced, 0.64)}
          className="mt-4 text-[12px] leading-[1.55] text-ink/55"
        >
          Three files, one submission. Nothing is retyped into a form.
        </motion.p>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ 2 --- */

/* Line lengths for the mock page. Varied on purpose: evenly ruled bars read
   as a loading skeleton, and this is meant to read as a page of prose. Enough
   of them to fill the card, too — a short stack floating at the top of a tall
   frame reads as content still loading, which is the one impression a page
   about reading documents cannot afford. */
const LINES = [
  96, 88, 72, 93, 61, 90, 84, 68, 92, 55, 87, 94, 70, 89, 63, 91, 82, 48,
];
/* The lines the scan stops on, by index. Spread down the page so the sweep
   passes over one every second or so rather than finding everything at once. */
const HIT = new Set([3, 9, 14]);

const FOUND = [
  "FHIR R4",
  "HL7 v2.5",
  "Azure AD · OIDC",
  "Weekly spreadsheet distribution",
  "Clinic specialty registry",
];

/**
 * Extract. The document is read and what is in it comes out on its own.
 *
 * The scan line is the one looping animation on the page. It repeats because
 * reading is the only stage here with no natural end state to settle into —
 * the other three arrive somewhere and stop.
 */
export function ExtractAct({ reduced }: ActProps) {
  return (
    <div className="flex h-full flex-col gap-5 lg:flex-row">
      <div className="relative min-w-0 flex-1 overflow-hidden">
        <Caption>Reading the submission</Caption>
        <div className="relative h-[calc(100%-28px)] overflow-hidden rounded-[14px] border border-line-soft bg-card p-5 shadow-[0_1px_2px_-1px_rgba(4,42,65,0.1)]">
          <div className="flex flex-col gap-[10px]">
            {LINES.map((width, i) => (
              <motion.span
                key={i}
                className="block h-[7px] rounded-full"
                style={{ width: `${width}%` }}
                initial={{
                  backgroundColor: HIT.has(i) && reduced ? "#8cc5e6" : "#cfeaf8",
                }}
                animate={{
                  backgroundColor: HIT.has(i) ? "#8cc5e6" : "#cfeaf8",
                }}
                transition={
                  reduced ? { duration: 0 } : { duration: 0.3, delay: 0.55 + i * 0.04 }
                }
              />
            ))}
          </div>

          {!reduced ? (
            <motion.div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-0 h-24"
              style={{
                backgroundImage:
                  "linear-gradient(180deg, rgba(10,110,168,0) 0%, rgba(10,110,168,0.09) 55%, rgba(10,110,168,0.22) 92%, rgba(10,110,168,0.55) 100%)",
              }}
              initial={{ y: -96 }}
              animate={{ y: ["-96px", "100%"] }}
              transition={{ duration: 2.1, repeat: Infinity, ease: "easeInOut" }}
            />
          ) : null}
        </div>
      </div>

      <div className="lg:w-[250px]">
        <Caption>Came out on its own</Caption>
        <div className="flex flex-wrap gap-1.5">
          {FOUND.map((item, i) => (
            <motion.span
              key={item}
              initial={{
                opacity: reduced ? 1 : 0,
                scale: reduced ? 1 : 0.9,
                y: reduced ? 0 : 6,
              }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              transition={
                reduced
                  ? { duration: 0 }
                  : { duration: 0.32, delay: 0.3 + i * 0.14, ease: EASE }
              }
              className="rounded-full border border-line bg-canvas px-2.5 py-1 text-[11.5px] font-medium text-royal-deep"
            >
              {item}
            </motion.span>
          ))}
        </div>

        <p className="mt-5 mb-2 text-[11px] font-medium tracking-[0.07em] text-ink/45 uppercase">
          Diagram
        </p>
        {/* The topology, wiring itself up. Four nodes is enough to read as a
            graph; more would turn into decoration at this size. */}
        <svg viewBox="0 0 220 96" fill="none" className="w-full">
          {[
            ["M28 70 L84 34", 0],
            ["M84 34 L146 62", 1],
            ["M146 62 L196 28", 2],
          ].map(([d, i]) => (
            <motion.path
              key={d as string}
              d={d as string}
              stroke="#9bc3da"
              strokeWidth="1.5"
              initial={{ pathLength: reduced ? 1 : 0 }}
              animate={{ pathLength: 1 }}
              transition={
                reduced
                  ? { duration: 0 }
                  : { duration: 0.36, delay: 0.85 + (i as number) * 0.19, ease: "easeInOut" }
              }
            />
          ))}
          {[
            [28, 70],
            [84, 34],
            [146, 62],
            [196, 28],
          ].map(([cx, cy], i) => (
            <motion.circle
              key={`${cx}-${cy}`}
              cx={cx}
              cy={cy}
              r="6.5"
              fill={i === 1 ? "#004671" : "#ffffff"}
              stroke={i === 1 ? "#004671" : "#9bc3da"}
              strokeWidth="1.5"
              initial={{ opacity: reduced ? 1 : 0, scale: reduced ? 1 : 0.4 }}
              animate={{ opacity: 1, scale: 1 }}
              style={{ transformOrigin: `${cx}px ${cy}px` }}
              transition={
                reduced
                  ? { duration: 0 }
                  : { duration: 0.26, delay: 0.78 + i * 0.19, ease: EASE }
              }
            />
          ))}
        </svg>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ 3 --- */

const LIBRARY = [
  { name: "Integration Standards", pulled: true },
  { name: "Data Residency Policy", pulled: false },
  { name: "Identity & Access Standard", pulled: true },
  { name: "Interoperability Principles", pulled: true },
  { name: "Procurement Guidelines", pulled: false },
  { name: "Resilience Standard", pulled: true },
];

const CLAUSES = [
  { ref: "Integration Standards · §4.2", text: "Reference data is consumed from the central service, never redistributed." },
  { ref: "Interoperability Principles · §2.1", text: "Clinical payloads conform to FHIR R4 resources where one exists." },
  { ref: "Identity & Access · §7.4", text: "Machine-to-machine calls authenticate with short-lived credentials." },
  { ref: "Resilience Standard · §3.3", text: "A dependency outage degrades the service; it does not stop it." },
];

/**
 * Retrieve. The organisation's own library, narrowed to what bears on this
 * submission.
 *
 * The two halves have to be read left-to-right — a shelf, then what came off
 * it — so the clause rows travel in from the left rather than rising. It is
 * the one act where the direction of the movement carries the meaning.
 */
export function RetrieveAct({ reduced }: ActProps) {
  return (
    <div className="flex h-full flex-col gap-5 lg:flex-row">
      <div className="lg:w-[215px]">
        <Caption>Your library</Caption>
        <div className="flex flex-col gap-1.5">
          {LIBRARY.map((standard, i) => (
            <motion.div
              key={standard.name}
              initial={{ opacity: reduced ? 1 : 0, x: reduced ? 0 : -10 }}
              animate={{ opacity: standard.pulled || reduced ? 1 : 0.4, x: 0 }}
              transition={
                reduced ? { duration: 0 } : { duration: 0.3, delay: i * 0.05, ease: EASE }
              }
              className={
                standard.pulled
                  ? "rounded-[9px] border-[1.5px] border-royal/35 bg-royal-tint px-2.5 py-2 text-[11.5px] font-medium text-royal-deep"
                  : "rounded-[9px] border border-line-soft bg-card px-2.5 py-2 text-[11.5px] text-ink/45"
              }
            >
              {standard.name}
            </motion.div>
          ))}
        </div>
      </div>

      <div className="flex min-w-0 flex-1 flex-col">
        <Caption>Clauses in scope</Caption>
        <div className="flex flex-1 flex-col gap-2">
          {CLAUSES.map((clause, i) => (
            <motion.div
              key={clause.ref}
              initial={{ opacity: reduced ? 1 : 0, x: reduced ? 0 : 26 }}
              animate={{ opacity: 1, x: 0 }}
              transition={
                reduced
                  ? { duration: 0 }
                  : { duration: 0.38, delay: 0.24 + i * 0.15, ease: EASE }
              }
              className="rounded-[11px] border border-line-soft bg-card px-3.5 py-2.5 shadow-[0_1px_2px_-1px_rgba(4,42,65,0.1)]"
            >
              <p className="text-[10.5px] font-medium tracking-[0.04em] text-royal uppercase">
                {clause.ref}
              </p>
              <p className="mt-1 text-[12.5px] leading-[1.5] text-ink/74">{clause.text}</p>
            </motion.div>
          ))}
        </div>

        <motion.p
          {...enter(reduced, 0.9)}
          className="mt-3 text-[12px] text-ink/55"
        >
          <CountUp value={170} duration={0.9} className="font-display text-[15px] font-semibold text-ink/84" />
          {" clauses in scope · pulled from 4 of your 6 registers"}
        </motion.p>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ 4 --- */

const VERDICTS = [
  {
    ref: "Interoperability Principles · §2.1",
    verdict: "Covered",
    tone: "ok" as const,
    line: "Clinical payloads are FHIR R4 throughout.",
  },
  {
    ref: "Identity & Access · §7.4",
    verdict: "Covered",
    tone: "ok" as const,
    line: "Service-to-service calls use short-lived tokens.",
  },
  {
    ref: "Resilience Standard · §3.3",
    verdict: "Needs review",
    tone: "warn" as const,
    line: "Degraded-mode behaviour is described, not specified.",
  },
  {
    ref: "Integration Standards · §4.2",
    verdict: "Contradicts",
    tone: "danger" as const,
    line: "The design redistributes reference data on a weekly cycle.",
    quote:
      "The platform bypasses the central reference-data service and uses weekly spreadsheet distribution for clinic specialties.",
    cite: "Meridian-HIE-Architecture.pdf · §6.4, p. 31",
  },
];

const TONE = {
  ok: "border-ok-line bg-ok-tint text-ok",
  warn: "border-warn-line bg-warn-tint text-warn",
  danger: "border-danger-line bg-danger-tint text-danger",
};

/**
 * Assess. Each clause gets a verdict, and the one that fails shows its
 * working.
 *
 * The expanded row is the payload of the whole page. A visitor can be told
 * "every finding is cited" in the hero and will not believe it; what makes it
 * land is seeing the sentence that breached the clause, lifted out of the
 * submission with a page number on it. So the contradiction arrives last, on
 * its own beat, with room under it.
 */
export function AssessAct({ reduced }: ActProps) {
  return (
    <div className="flex h-full flex-col">
      <Caption>Verdicts</Caption>

      <div className="flex flex-1 flex-col gap-2">
        {VERDICTS.map((row, i) => (
          <motion.div
            key={row.ref}
            {...enter(reduced, 0.14 + i * 0.27, 8)}
            className="rounded-[11px] border border-line-soft bg-card px-3.5 py-2.5 shadow-[0_1px_2px_-1px_rgba(4,42,65,0.1)]"
          >
            <div className="flex items-center gap-3">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[10.5px] font-medium tracking-[0.04em] text-ink/45 uppercase">
                  {row.ref}
                </span>
                <span className="mt-0.5 block truncate text-[12.5px] text-ink/74">
                  {row.line}
                </span>
              </span>
              <motion.span
                initial={{ opacity: reduced ? 1 : 0, scale: reduced ? 1 : 0.86 }}
                animate={{ opacity: 1, scale: 1 }}
                transition={
                  reduced
                    ? { duration: 0 }
                    : { duration: 0.28, delay: 0.36 + i * 0.27, ease: EASE }
                }
                className={`shrink-0 rounded-full border px-2.5 py-1 text-[11px] font-medium ${TONE[row.tone]}`}
              >
                {row.verdict}
              </motion.span>
            </div>

            {row.quote ? (
              <motion.div
                initial={{ opacity: reduced ? 1 : 0, height: reduced ? "auto" : 0 }}
                animate={{ opacity: 1, height: "auto" }}
                transition={
                  reduced
                    ? { duration: 0 }
                    : { duration: 0.36, delay: 0.66 + i * 0.27, ease: EASE }
                }
                className="overflow-hidden"
              >
                <div className="mt-2.5 rounded-[9px] border-l-[2.5px] border-danger bg-danger-tint/60 px-3 py-2">
                  <p className="flex gap-2 text-[12px] leading-[1.55] text-ink/84">
                    <Quote size={13} strokeWidth={2} className="mt-0.5 shrink-0 text-danger" />
                    <span>“{row.quote}”</span>
                  </p>
                  <p className="mt-1.5 pl-[21px] text-[11px] text-ink/50">{row.cite}</p>
                </div>
              </motion.div>
            ) : null}
          </motion.div>
        ))}
      </div>

      <motion.div
        {...enter(reduced, 1.4)}
        className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-line-soft pt-3 text-[12px] text-ink/62"
      >
        <span className="inline-flex items-center gap-1.5">
          <Check size={13} strokeWidth={2.4} className="text-ok" />
          <b className="font-display text-[14px] font-semibold text-ink/84">39</b> covered
        </span>
        <span className="inline-flex items-center gap-1.5">
          <CircleDot size={13} strokeWidth={2.2} className="text-warn" />
          <b className="font-display text-[14px] font-semibold text-ink/84">6</b> need review
        </span>
        <span className="inline-flex items-center gap-1.5">
          <AlertTriangle size={13} strokeWidth={2.2} className="text-danger" />
          <b className="font-display text-[14px] font-semibold text-ink/84">4</b> contradict a standard
        </span>
        <span className="ml-auto text-ink/45">Every one of them cited.</span>
      </motion.div>
    </div>
  );
}
