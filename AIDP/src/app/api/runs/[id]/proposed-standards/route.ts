import { NextResponse } from "next/server";
import { NoAccess, requireAccess } from "@/lib/access/gate";
import { NotAMember } from "@/lib/ingest/org";
import {
  NoSuchProposal,
  proposalExport,
  proposalFileName,
  proposalWorkbook,
} from "@/lib/ingest/library-proposal";

/**
 * A proposed standards library, as the register the customer fills in.
 *
 * A workbook rather than a PDF, for the reason the library export is one: what
 * people do with a list of rules is sort it, filter it and mark it up. But this
 * file has a second job the library export does not — it is meant to come back.
 *
 * The columns are the ones `Workers/aidp/parsing/registers.py` reads:
 * `Standard ID`, `Standard Name`, `Category`, `Statement`, `Rationale`,
 * `Requirements`, `Status`, `Owner`, `Notes`. So the round trip is: download,
 * fill in the Requirements, upload as a *Reference standard*. From there the
 * ordinary ingest path turns one row into one standard with nothing inferred —
 * which is exactly why the register is the input shape this product trusts
 * most, and why the proposal is handed back in it rather than in a format that
 * would need a parser of its own.
 *
 * ## Why one sheet and not six
 *
 * The customer's own library is six workbooks, one per discipline, and a
 * proposal in the same six parts was the obvious thing to write. It does not
 * round-trip: `registers.read` takes "the first grid in the workbook that is a
 * register, read whole" and returns there. Six sheets in one file means five of
 * them silently never arrive, and the customer would have no way to tell — the
 * upload would succeed and their library would be a sixth of what they filled
 * in. That is the worst available failure, because it looks like success.
 *
 * So everything goes on one sheet and the discipline travels in `Category`,
 * which is what that column is for and how their own registers use it. One
 * upload, every standard, nothing lost. Splitting the sheet into six files
 * afterwards is theirs to do if they want their own structure back, and the
 * read-me says so.
 *
 * Two constraints from the parser shape this sheet, both worth knowing before
 * changing it. The header must be the first row, because that is where column
 * names are read from. And a register needs at least three rows carrying an
 * identifier (`_MIN_ROWS`) before the grid is recognised as one at all, so a
 * proposal of one or two standards will not ingest — stated on the read-me
 * rather than left to be discovered.
 *
 * Access is checked here in full: a route handler takes a direct GET and the
 * dashboard layout's guard does not run in front of one. Any member may
 * download it. The proposal is about their own organisation's designs, and a
 * library nobody may read is a library nobody will write.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  let access;
  try {
    access = await requireAccess();
  } catch (error) {
    if (error instanceof NoAccess) {
      return NextResponse.json({ error: error.denial.message }, { status: 403 });
    }
    throw error;
  }

  const { id } = await params;

  let proposal;
  try {
    proposal = await proposalExport(access.user.id, access.organisation.id, id);
  } catch (error) {
    // A run in another customer is indistinguishable from one that does not
    // exist, and is answered the same way.
    if (error instanceof NoSuchProposal || error instanceof NotAMember) {
      return NextResponse.json({ error: "not found" }, { status: 404 });
    }
    throw error;
  }

  const body = await proposalWorkbook(proposal);

  return new NextResponse(body as ArrayBuffer, {
    headers: {
      "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "content-disposition": `attachment; filename="${proposalFileName(proposal.organisation)}"`,
      // The next run over these designs replaces the proposal whole, so a
      // cached copy would be a different library under the same name.
      "cache-control": "no-store",
    },
  });
}
