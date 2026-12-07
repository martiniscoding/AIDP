"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Info, Trash2, Upload } from "lucide-react";
import { cn } from "@/lib/cn";
import { LogoMark } from "@/components/ui/Logo";
import { BRAND_NAME_LIMIT, MAX_LOGO_BYTES, PRODUCT_NAME } from "@/lib/branding";
import { clearBrandLogo, saveBranding } from "./actions";

/**
 * What the product is called inside this company, and the mark it wears.
 *
 * ## Why this shows a preview of the rail
 *
 * Branding is the one setting whose whole purpose is how something looks, and
 * the thing it changes is four hundred pixels away in the corner of the
 * screen. Typing a name into a text box and hunting for the result is a poor
 * way to find out that it does not fit. So the row above the fields is the
 * lockup as the rail will draw it — the chosen logo, or ours, beside the name
 * being typed — and it updates as they type, before anything is saved.
 *
 * The preview reads from a local object URL rather than waiting for the upload
 * to land, so somebody who picked the wrong file sees that immediately instead
 * of after a round trip.
 *
 * ## Why the logo is not uploaded on its own
 *
 * It travels with the name, through the same Server Action, because they are
 * one decision. The alternative — upload on change — means a half-branded
 * shell for everybody else in the company between the two saves.
 */
export function Branding({
  name,
  logoSrc,
}: {
  /** What they have set, or "" if they have never set one. */
  name: string;
  /** The current logo's URL, or null if they are on our mark. */
  logoSrc: string | null;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [typed, setTyped] = useState(name);
  const [picked, setPicked] = useState<{ url: string; label: string } | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);

  // Blank is not an error — it is how somebody puts the product back to our
  // name — so the preview falls back the same way the rail does.
  const shown = typed.trim() || PRODUCT_NAME;
  const preview = picked?.url ?? logoSrc;
  const tooLong = typed.trim().length > BRAND_NAME_LIMIT;

  function choose(file: File | undefined) {
    setMessage(null);
    if (!file) {
      setPicked(null);
      return;
    }
    if (file.size > MAX_LOGO_BYTES) {
      setPicked(null);
      if (fileInput.current) fileInput.current.value = "";
      setMessage({
        ok: false,
        text: `That file is ${Math.ceil(file.size / 1024)}KB. The limit is ${
          MAX_LOGO_BYTES / 1024
        }KB.`,
      });
      return;
    }
    // Revoked when it is replaced, so a run of attempts does not leak one
    // blob per try.
    if (picked) URL.revokeObjectURL(picked.url);
    setPicked({ url: URL.createObjectURL(file), label: file.name });
  }

  return (
    <form
      action={(formData) =>
        startTransition(async () => {
          const result = await saveBranding(formData);
          setMessage({ ok: result.ok, text: result.message });
          if (result.ok) {
            if (picked) URL.revokeObjectURL(picked.url);
            setPicked(null);
            if (fileInput.current) fileInput.current.value = "";
            // The rail and the tab title are the layout's, so this has to be a
            // refresh rather than a local state change.
            router.refresh();
          }
        })
      }
      className="mt-4 rounded-2xl border border-line bg-card p-5 shadow-card sm:p-6"
    >
      <h2 className="font-display text-[15px] font-semibold tracking-[-0.01em] text-ink">
        Branding
      </h2>
      <p className="mt-1 text-[12.5px] leading-relaxed text-ink/62">
        Your own name and logo, shown to everyone in your company wherever they are
        signed in. Sign-in and email keep {PRODUCT_NAME}&rsquo;s name — those reach
        people before we know which company they belong to.
      </p>

      {/* The lockup as the rail draws it: deep ground, because that is what it
          will be sitting on, and a logo that only works on white is worth
          finding out about here rather than from an employee. */}
      <div className="mt-4 flex items-center gap-3 rounded-xl bg-[#0b2b42] px-4 py-3.5">
        {preview ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={preview}
            alt=""
            className="h-7 w-auto max-w-[128px] object-contain"
          />
        ) : (
          <LogoMark tone="light" />
        )}
        <span className="font-display text-[17px] font-semibold tracking-tight text-white">
          {shown}
        </span>
        <span className="ml-auto text-[11px] uppercase tracking-[0.13em] text-white/45">
          Preview
        </span>
      </div>

      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <label className="block">
          <span className="mb-1 block text-[11px] font-medium uppercase tracking-[0.12em] text-ink/62">
            Product name
          </span>
          <input
            name="brandName"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            placeholder={PRODUCT_NAME}
            className="w-full rounded-lg border border-line bg-card px-2.5 py-1.5 text-[13px] text-ink placeholder:text-ink/58 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-royal-mid"
          />
          <span
            className={cn(
              "mt-1.5 flex items-start gap-1.5 text-[11.5px] leading-relaxed",
              tooLong ? "text-warn" : "text-ink/58",
            )}
          >
            {tooLong && <Info size={12} className="mt-0.5 shrink-0" />}
            {tooLong
              ? `${typed.trim().length} characters — keep it to ${BRAND_NAME_LIMIT} or fewer so it fits beside the logo.`
              : `Leave it blank to stay ${PRODUCT_NAME}.`}
          </span>
        </label>

        <div className="block">
          <span className="mb-1 block text-[11px] font-medium uppercase tracking-[0.12em] text-ink/62">
            Logo
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <label
              className={cn(
                "inline-flex cursor-pointer items-center gap-2 rounded-full border border-line px-3 py-1.5",
                "text-[12.5px] font-medium text-ink transition-colors hover:border-line-strong",
              )}
            >
              <Upload size={13} aria-hidden="true" />
              {preview ? "Replace" : "Choose a file"}
              <input
                ref={fileInput}
                type="file"
                name="brandLogo"
                accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
                onChange={(event) => choose(event.target.files?.[0])}
                className="sr-only"
              />
            </label>

            {logoSrc && !picked && (
              <button
                type="button"
                disabled={pending}
                onClick={() =>
                  startTransition(async () => {
                    const result = await clearBrandLogo();
                    setMessage({ ok: result.ok, text: result.message });
                    if (result.ok) router.refresh();
                  })
                }
                className="inline-flex items-center gap-1.5 rounded-full border border-line px-3 py-1.5 text-[12.5px] font-medium text-ink/70 transition-colors hover:border-warn/50 hover:text-warn disabled:opacity-40"
              >
                <Trash2 size={13} aria-hidden="true" />
                Remove
              </button>
            )}
          </div>
          <span className="mt-1.5 block text-[11.5px] leading-relaxed text-ink/58">
            {picked
              ? `${picked.label} — not saved yet.`
              : `PNG, JPEG, WebP, GIF or SVG, up to ${MAX_LOGO_BYTES / 1024}KB. It is drawn
                 28px tall, so a wide lockup reads better than a square badge.`}
          </span>
        </div>
      </div>

      <div className="mt-5 flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={pending || tooLong}
          className="rounded-full bg-royal px-4 py-1.5 text-[12.5px] font-medium text-white transition-colors hover:bg-royal-mid disabled:opacity-40"
        >
          {pending ? "Saving…" : "Save branding"}
        </button>

        {message && (
          <p
            role="status"
            className={cn("text-[12.5px]", message.ok ? "text-ok" : "text-warn")}
          >
            {message.text}
          </p>
        )}
      </div>
    </form>
  );
}
