import { Download } from "lucide-react";
import { cn } from "@/lib/cn";

/**
 * Take the library away as a workbook.
 *
 * A plain anchor rather than a `Link` or a button: the href is a route handler
 * that answers with a file, and a client-side navigation to one either does
 * nothing or replaces the page with a download. `download` is a hint only —
 * the route sets the filename in `content-disposition`, which is what both
 * the browser and a mail client actually read.
 *
 * Offered to members as well as administrators. The library is what their
 * designs are judged against, so reading it is not a privilege; curating it
 * is, and that control stays where it was.
 */
export function ExportStandards({
  /** A single standard's id, or nothing for the whole library. */
  documentId,
  label = "Export",
  title,
}: {
  documentId?: string;
  label?: string;
  title: string;
}) {
  const href = documentId
    ? `/api/documents/export?document=${encodeURIComponent(documentId)}`
    : "/api/documents/export";

  return (
    <a
      href={href}
      download
      title={title}
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-line bg-card px-2.5 py-1.5",
        "text-[12px] text-ink/72 transition-[border-color,color] duration-200",
        "hover:border-line-strong hover:text-ink/92",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-royal-mid",
      )}
    >
      <Download size={13} strokeWidth={1.9} aria-hidden="true" />
      {label}
    </a>
  );
}
