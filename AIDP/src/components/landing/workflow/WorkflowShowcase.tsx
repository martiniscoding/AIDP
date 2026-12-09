import { WorkflowPlayer } from "./WorkflowPlayer";

/**
 * The "how it works" band on the landing page: the four stages, playing.
 *
 * It replaced a row of four cards that said what the stages were. The cards
 * were dealt in on a scroll-pinned timeline and read well, but they described
 * the product in the abstract — four icons and four paragraphs — and the one
 * thing this product has to establish on a first visit is that a finding
 * comes back with the sentence that caused it. A drawing of that happening
 * does the work four paragraphs could not.
 *
 * The section is a server component. Everything that moves is inside the
 * player, which is the only client boundary on the landing page below the
 * hero.
 *
 * The ground is the old section's, kept deliberately: this page runs hero blue
 * → white product shot → *here* → deep footer, and with a white band in this
 * slot the middle of the page went blank. Static, though — the original drove
 * three blooms off scroll progress to give a 340vh pinned frame something to
 * do, and there is no pinned frame any more.
 */
export function WorkflowShowcase() {
  return (
    <section id="how-it-works" className="relative bg-white">
      <div className="relative px-0 pt-4 pb-24 sm:pb-32">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 overflow-hidden"
          style={{
            maskImage:
              "linear-gradient(180deg, transparent 0%, #000 11%, #000 89%, transparent 100%)",
            WebkitMaskImage:
              "linear-gradient(180deg, transparent 0%, #000 11%, #000 89%, transparent 100%)",
          }}
        >
          <div className="absolute inset-0 bg-[linear-gradient(180deg,#f6fcff_0%,#e4f4fe_34%,#d9eefc_62%,#eef9ff_100%)]" />
          <div className="absolute -top-28 left-[4%] size-[540px] rounded-full bg-[radial-gradient(closest-side,rgba(10,110,168,0.28),rgba(10,110,168,0))]" />
          <div className="absolute -right-24 bottom-[-18%] size-[600px] rounded-full bg-[radial-gradient(closest-side,rgba(62,146,192,0.30),rgba(62,146,192,0))]" />
          <div
            className="absolute inset-0"
            style={{
              backgroundImage:
                "linear-gradient(90deg, rgba(4,42,65,0.055) 1px, transparent 1px), linear-gradient(180deg, rgba(4,42,65,0.055) 1px, transparent 1px)",
              backgroundSize: "72px 72px",
              maskImage:
                "radial-gradient(130% 90% at 50% 45%, #000 20%, transparent 78%)",
              WebkitMaskImage:
                "radial-gradient(130% 90% at 50% 45%, #000 20%, transparent 78%)",
            }}
          />
        </div>

        <div className="relative">
          <div className="mx-auto flex w-full max-w-[1120px] flex-col items-center px-5 pt-16 pb-10 text-center sm:px-6 sm:pt-20">
            <span className="inline-flex items-center gap-2 rounded-full border border-white/70 bg-white/55 py-1.5 pr-3.5 pl-3 text-[11.5px] font-medium tracking-[0.02em] text-[#005c92] shadow-[inset_0_1px_0_0_rgba(255,255,255,0.9),0_2px_10px_-4px_rgba(4,42,65,0.2)] backdrop-blur-md">
              <span className="block size-[6px] rounded-full bg-[#0a6ea8]" />
              How it works
            </span>

            <h2 className="mt-6 max-w-[760px] font-display text-[clamp(1.75rem,4.1vw,2.85rem)] leading-[1.1] font-semibold tracking-[-0.038em] text-[#02151f]">
              Four stages, from upload to cited report.
            </h2>

            <p className="mt-5 max-w-[540px] text-[15px] leading-[1.6] tracking-[-0.005em] text-ink/65 text-pretty">
              Watch one run. Nothing here is live — the screens are the
              product&rsquo;s, the submission below is invented.
            </p>
          </div>

          <WorkflowPlayer />
        </div>
      </div>
    </section>
  );
}
