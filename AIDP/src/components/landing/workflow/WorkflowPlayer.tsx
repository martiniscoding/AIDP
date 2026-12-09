"use client";

import { useState, useSyncExternalStore } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { FileUp, Library, Pause, Play, ScanText, ShieldCheck } from "lucide-react";
import { useReducedMotion } from "@/lib/useReducedMotion";
import { AssessAct, ExtractAct, RetrieveAct, SubmitAct } from "./acts";

/**
 * The workflow player: four acts, played in order, inside one frame.
 *
 * It is an animation and nothing else — see the note at the top of `acts.tsx`.
 * No request leaves the page.
 *
 * What runs the clock
 * -------------------
 * A CSS animation on the progress bar, not a `setTimeout`. The bar has to
 * agree with the advance at every moment, and two independent clocks drift
 * the instant anything pauses them: a timeout that is cleared and restarted
 * loses its elapsed time, so resuming either jumped the stage or replayed a
 * bar that was nearly full. With one animation driving both — `onAnimationEnd`
 * advances the stage — pausing is `animation-play-state: paused`, which the
 * browser resumes from exactly where it stopped, and the bar *is* the timer
 * rather than a picture of one.
 *
 * Pausing
 * -------
 * Three things pause it, and they are not the same thing. Hover and focus
 * pause it because a reader who has stopped on the frame is reading it, and
 * having the screen change underneath them is the most irritating thing this
 * component could do. The button is for touch, where there is no hover, and
 * for anyone who wants it held still on purpose — so the button's state is
 * kept separately and survives the pointer leaving.
 *
 * Reduced motion
 * --------------
 * No clock at all: no auto-advance, no bar, and each act renders finished.
 * The stage rail becomes the only way through, which is why it is a real
 * tablist of buttons rather than decoration with a click handler.
 */

const EASE = [0.16, 1, 0.3, 1] as const;

const STAGES = [
  {
    id: "submit",
    icon: FileUp,
    title: "Submit",
    meta: "Requestor · minutes",
    body: "An architect drops in the documents, the diagrams and the requirements, then picks an assessment type.",
    // Each `hold` is the dwell for that stage, and every delay inside the act
    // is tuned to finish inside it with a beat left over to be looked at.
    // Shortening a hold without shortening the act strands the last thing to
    // arrive — a verdict chip that appears as the frame fades — so the two
    // move together.
    hold: 3500,
    Act: SubmitAct,
  },
  {
    id: "extract",
    icon: ScanText,
    title: "Extract",
    meta: "Parsing · seconds",
    body: "Every upload is read: technologies and integration points come out on their own, and diagrams become a component graph.",
    hold: 3800,
    Act: ExtractAct,
  },
  {
    id: "retrieve",
    icon: Library,
    title: "Retrieve",
    meta: "Your knowledge base",
    body: "Your own principles, standards and prior decisions are pulled in — only the ones that bear on this submission.",
    hold: 3700,
    Act: RetrieveAct,
  },
  {
    id: "assess",
    icon: ShieldCheck,
    title: "Assess",
    meta: "Compliance + risk",
    body: "Compliance and risk run clause by clause, and every finding lands cited to the sentence it came from.",
    hold: 5400,
    Act: AssessAct,
  },
] as const;

function subscribeToHash(onChange: () => void) {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

const readHash = () => window.location.hash.slice(1);

export function WorkflowPlayer() {
  const reduced = useReducedMotion();
  const [held, setHeld] = useState(false); // the button
  const [hovered, setHovered] = useState(false); // pointer or keyboard focus

  /**
   * Where the player opens: /#assess starts the player on Assess.
   *
   * The hash decides where someone comes in, not where they stay — the first
   * advance or click sets `picked`, and the hash is not consulted again. A
   * link sent to a colleague means "look at this stage", not "freeze the page
   * here", and the player carrying on from it is the point of it.
   *
   * `useSyncExternalStore` rather than reading `location` inside an effect:
   * it has a server snapshot, so the first paint matches what was rendered
   * and the real hash arrives on the commit after hydration without a second
   * state write. Reading it in an effect would render stage one and then jump
   * — a wasted pass, a flash, and a `setState` in an effect besides.
   */
  const hash = useSyncExternalStore(subscribeToHash, readHash, () => "");
  const fromHash = STAGES.findIndex((item) => item.id === hash);
  const [picked, setPicked] = useState<number | null>(null);
  const active = picked ?? (fromHash >= 0 ? fromHash : 0);

  const stage = STAGES[active];
  const running = !reduced && !held && !hovered;

  const goTo = (index: number) => setPicked(index);
  const advance = () => setPicked((active + 1) % STAGES.length);

  return (
    <div className="mx-auto w-full max-w-[1120px] px-5 sm:px-6">
      {/* The rail. Each stage is a tab; the current one carries the clock. */}
      <div
        role="tablist"
        aria-label="Assessment stages"
        className="grid grid-cols-2 gap-2 sm:grid-cols-4"
      >
        {STAGES.map((item, i) => {
          const current = i === active;
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              id={`stage-tab-${item.id}`}
              aria-selected={current}
              aria-controls={`stage-panel-${item.id}`}
              onClick={() => goTo(i)}
              className={`group relative overflow-hidden rounded-[13px] border px-3.5 py-3 text-left transition-colors duration-300 ${
                current
                  ? "border-royal/30 bg-card shadow-[0_1px_2px_-1px_rgba(4,42,65,0.1),0_10px_26px_-16px_rgba(4,42,65,0.4)]"
                  : "border-line-soft bg-card/55 hover:border-line hover:bg-card"
              }`}
            >
              <span className="flex items-center gap-2.5">
                <span
                  className={`grid size-7 shrink-0 place-items-center rounded-[8px] transition-colors duration-200 ${
                    current ? "bg-royal text-white" : "bg-canvas-sunk text-ink/45"
                  }`}
                >
                  <Icon size={14} strokeWidth={1.9} />
                </span>
                <span className="min-w-0">
                  <span
                    className={`block text-[13.5px] font-medium transition-colors duration-300 ${
                      current ? "text-ink" : "text-ink/62"
                    }`}
                  >
                    {item.title}
                  </span>
                  <span className="block truncate text-[11px] text-ink/45">{item.meta}</span>
                </span>
              </span>

              {/* The clock. Keyed on the stage so it restarts with it, and
                  `onAnimationEnd` is what moves the player on. */}
              <span className="absolute inset-x-0 bottom-0 block h-[2.5px] bg-transparent">
                {current && !reduced ? (
                  <span
                    key={`${item.id}-${active}`}
                    onAnimationEnd={advance}
                    className="block h-full origin-left bg-[linear-gradient(90deg,#0a6ea8,#004671)] motion-safe:animate-[wf-sweep_linear_forwards]"
                    style={{
                      animationDuration: `${item.hold}ms`,
                      animationPlayState: running ? "running" : "paused",
                    }}
                  />
                ) : null}
              </span>
            </button>
          );
        })}
      </div>

      {/* The frame. A mat, as the product shot on the home page uses, so the
          two read as the same object seen twice — once still, once running. */}
      <div
        className="relative mt-4 rounded-[20px] bg-line-soft p-1.5 shadow-[0_0_0_1px_rgba(4,42,65,0.07),0_2px_10px_-4px_rgba(4,42,65,0.14),0_34px_80px_-32px_rgba(4,42,65,0.42)] sm:rounded-[24px] sm:p-2"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocusCapture={() => setHovered(true)}
        onBlurCapture={() => setHovered(false)}
      >
        <div className="overflow-hidden rounded-[15px] bg-card sm:rounded-[18px]">
          {/* Product chrome: enough of the shell to place the picture, not so
              much that it competes with what is happening inside it. */}
          <div className="flex h-11 items-center gap-3 border-b border-line-soft bg-canvas/60 px-4">
            <span className="flex gap-1.5">
              <span className="size-2 rounded-full bg-line-strong" />
              <span className="size-2 rounded-full bg-line-strong" />
              <span className="size-2 rounded-full bg-line-strong" />
            </span>
            <span className="truncate text-[11.5px] text-ink/50">
              Meridian HIE · architecture assessment
            </span>
            <span className="ml-auto hidden rounded-full border border-line bg-card px-2 py-0.5 text-[10.5px] font-medium text-ink/45 sm:block">
              Illustration
            </span>
          </div>

          {/* A fixed height, so the frame does not resize between acts — four
              panels of different natural heights would make the page jump
              under the reader four times a pass. */}
          {/* Tall enough for the tallest act — Assess, once its contradiction
              has opened its quote — so that the one act with something to
              say is never the one that gets clipped. The others carry the
              slack as air, which is cheaper than a frame that resizes. */}
          <div className="relative h-[492px] sm:h-[446px]">
            {/* The acts are stacked and crossfade, rather than `mode="wait"`
                taking one out before the next goes in. Waiting emptied a
                400px frame for the length of two transitions, four times a
                pass — a white flash in the middle of the page, which is the
                one thing a loop like this cannot afford. Both layers are
                absolute so the outgoing act cannot push the page about on its
                way out. */}
            <AnimatePresence initial={false}>
              <motion.div
                key={stage.id}
                id={`stage-panel-${stage.id}`}
                role="tabpanel"
                aria-labelledby={`stage-tab-${stage.id}`}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: reduced ? 0 : 0.24, ease: "easeOut" }}
                className="absolute inset-0 p-4 sm:p-6"
              >
                <stage.Act reduced={reduced} />
              </motion.div>
            </AnimatePresence>
          </div>
        </div>
      </div>

      {/* Under the frame: what the current stage is, in words, and the hold
          control. The copy changes with the act rather than listing all four,
          because four paragraphs under a player is a wall nobody reads. */}
      <div className="mt-5 flex flex-col gap-4 sm:flex-row sm:items-start">
        {/* Keyed, so React remounts it and Framer replays the entrance. No
            `AnimatePresence`: there is nothing to animate out, and waiting for
            an exit would blank the line for a third of a second every time
            the stage turned over. `min-h` holds the two-line case so the
            Pause button does not step up and down the page. */}
        <motion.p
          key={stage.id}
          initial={{ opacity: 0, y: reduced ? 0 : 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: reduced ? 0 : 0.28, ease: EASE }}
          className="max-w-[620px] min-h-[46px] flex-1 text-[14.5px] leading-[1.6] text-ink/62"
        >
          <b className="font-medium text-ink/84">{stage.title}.</b> {stage.body}
        </motion.p>

        {!reduced ? (
          <button
            type="button"
            onClick={() => setHeld((v) => !v)}
            aria-pressed={held}
            className="inline-flex h-9 shrink-0 items-center gap-2 self-start rounded-full border border-line bg-card px-3.5 text-[12.5px] font-medium text-ink/62 transition-colors hover:border-line-strong hover:text-ink"
          >
            {held ? <Play size={13} strokeWidth={2.2} /> : <Pause size={13} strokeWidth={2.2} />}
            {held ? "Play" : "Pause"}
          </button>
        ) : null}
      </div>
    </div>
  );
}
