"use server";

import { revalidatePath } from "next/cache";
import { NoAccess, requireAccess } from "@/lib/access/gate";
import { AssignmentRefused, assign, unassign } from "@/lib/ingest/assignments";
import {
  RequestRefused,
  createRequest,
  markDiagram,
  startAssessment,
  submitRequest,
  updateRequest,
  type UpdateInput,
} from "@/lib/ingest/requests";
import { advanceSubmitted } from "@/lib/ingest/requests";
import {
  ReadingRefused,
  acceptProposals,
  discardReading,
  startReading,
} from "@/lib/ingest/reading";

/**
 * Server Actions accept direct POSTs, so `requireAccess` in each of these is
 * the access control — the layout's check does not run in front of one.
 * Everything else about who may do what lives in the library beside the rule
 * it enforces, exactly as it does for projects.
 */

export type RequestResult = { ok: boolean; message: string; id?: string };

async function run(
  work: (access: Awaited<ReturnType<typeof requireAccess>>) => Promise<RequestResult>,
): Promise<RequestResult> {
  try {
    const access = await requireAccess();
    const result = await work(access);
    revalidatePath("/dashboard/requests");
    return result;
  } catch (error) {
    if (error instanceof RequestRefused) return { ok: false, message: error.message };
    if (error instanceof ReadingRefused) return { ok: false, message: error.message };
    if (error instanceof AssignmentRefused) return { ok: false, message: error.message };
    if (error instanceof NoAccess) return { ok: false, message: error.message };
    return { ok: false, message: "That did not work. Try again." };
  }
}

export async function newRequest(form: FormData): Promise<RequestResult> {
  return run(async (access) => {
    const created = await createRequest(access, {
      title: String(form.get("title") ?? ""),
      summary: String(form.get("summary") ?? ""),
    });
    return {
      ok: true,
      id: created.id,
      message: `${created.reference} opened. Fill it in and submit it when it is ready.`,
    };
  });
}

/**
 * Save one step of the wizard.
 *
 * Takes the fields that step carries and nothing else. A field the step does
 * not mention is left alone rather than blanked — see `updateRequest`, which is
 * where that rule is enforced and tested.
 */
export async function saveRequest(id: string, input: UpdateInput): Promise<RequestResult> {
  return run(async (access) => {
    await updateRequest(access, id, input);
    revalidatePath(`/dashboard/requests/${id}`);
    return { ok: true, message: "Saved." };
  });
}

/**
 * Submit it: render the answers, take the document in, and let it index.
 *
 * The assessment is not started here, and no longer starts by itself once the
 * indexing finishes either — somebody presses "Start assessing". What this
 * owes the person watching the screen is an honest account of where their
 * request now is, which is "being read".
 *
 * `advanceSubmitted` is called once anyway, for the case that would otherwise
 * look broken: a resubmission whose documents were already indexed by an
 * earlier attempt, which would sit in "submitted" with no button until the
 * next sweep came past.
 */
export async function submit(id: string): Promise<RequestResult> {
  return run(async (access) => {
    const { reference } = await submitRequest(access, id);
    await advanceSubmitted({ organisationId: access.organisation.id });

    // Nothing here sends the mail this submission just owed. The row is in the
    // outbox and the mail worker carries it off within a second or two —
    // see Workers/aidp/stages/mail.py. Submitting must not wait on a provider,
    // and more to the point it must not be the only thing that empties the
    // outbox: that is what left a message enqueued on a quiet Friday sitting
    // there until somebody happened to open a page.
    revalidatePath(`/dashboard/requests/${id}`);
    return {
      ok: true,
      message: `${reference} submitted. It can be assessed once its documents have been read.`,
    };
  });
}

/**
 * Open the assessment, because somebody pressed the button.
 *
 * Separate from `submit` on purpose. Submitting says "these are my answers and
 * these are my designs"; this says "read them now". They were one step while
 * the only thing assessed was the rendered form, and came apart when the
 * designs moved inside the request — see `startAssessment`, which holds the
 * reasoning and every refusal.
 */
export async function startAssessing(id: string): Promise<RequestResult> {
  return run(async (access) => {
    const { scope } = await startAssessment(access, id);
    revalidatePath(`/dashboard/requests/${id}`);
    return { ok: true, message: `Assessing ${scope}.` };
  });
}

/**
 * Nominate one of the attached designs as the architecture diagram, or clear it.
 *
 * The brief's Group B, and the answer the Group C rule turns on. A nomination
 * rather than a guess: see `markDiagram`.
 */
export async function setDiagram(
  id: string,
  documentId: string | null,
): Promise<RequestResult> {
  return run(async (access) => {
    await markDiagram(access, id, documentId);
    revalidatePath(`/dashboard/requests/${id}`);
    return {
      ok: true,
      message: documentId
        ? "Marked as the architecture diagram."
        : "No longer marked as the architecture diagram.",
    };
  });
}

/**
 * Read the attached designs for the answers this form is about to ask for.
 *
 * Queues the work and returns; the wizard polls the request page for the
 * result, as the document library polls a parse. Nothing is written to the
 * request here — see reading.ts for why a reading proposes and a person
 * accepts.
 */
export async function readDesigns(id: string): Promise<RequestResult> {
  return run(async (access) => {
    const { designs } = await startReading(access, id);
    revalidatePath(`/dashboard/requests/${id}`);
    return {
      ok: true,
      message:
        designs === 1
          ? "Reading your design for the answers below."
          : `Reading your ${designs} designs for the answers below.`,
    };
  });
}

/** Write the proposals the requestor agreed with onto the request. */
export async function acceptAnswers(
  id: string,
  fields: string[],
): Promise<RequestResult> {
  return run(async (access) => {
    const { accepted } = await acceptProposals(access, id, fields);
    revalidatePath(`/dashboard/requests/${id}`);
    return {
      ok: true,
      message:
        accepted.length === 1 ? "Answer filled in." : `${accepted.length} answers filled in.`,
    };
  });
}

/** Throw the reading away and answer the questions by hand. */
export async function dismissReading(id: string): Promise<RequestResult> {
  return run(async (access) => {
    await discardReading(access, id);
    revalidatePath(`/dashboard/requests/${id}`);
    return { ok: true, message: "Reading discarded." };
  });
}

/**
 * Hand this review to one architect.
 *
 * Every rule about it — who may route, who may be routed to, and in which
 * states routing means anything — is in `assign`. Nothing is checked here,
 * deliberately: this function is a POST endpoint that anybody with a session
 * can call directly, and a check in the action is a check in front of one of
 * several doors.
 *
 * The home page is revalidated as well as the request, because an assignment
 * changes what two people see there: it arrives on one person's "Assigned to
 * you" band and, on a reassignment, leaves another's.
 */
export async function assignReview(
  id: string,
  assignedToId: string,
  note = "",
): Promise<RequestResult> {
  return run(async (access) => {
    const { assignedToName, reassigned, unchanged } = await assign(
      access,
      id,
      assignedToId,
      note,
    );
    revalidatePath(`/dashboard/requests/${id}`);
    revalidatePath("/dashboard");
    if (unchanged) {
      return { ok: true, message: `${assignedToName} already has this review.` };
    }
    return {
      ok: true,
      message: reassigned
        ? `Reassigned to ${assignedToName}. They have been emailed.`
        : `Assigned to ${assignedToName}. They have been emailed.`,
    };
  });
}

/**
 * Take it off whoever has it, without naming anybody else.
 *
 * What that leaves behind depends on whether the report has landed, so the
 * message says which. Before it lands, the request falls back to the old
 * behaviour and every architect is asked when it does. Afterwards nobody is:
 * `review_requested` went out once, to the person who has just been
 * unassigned, and nothing fires it again. Telling somebody their colleagues
 * would be asked when they will not is how a submission sits unreviewed while
 * everyone believes it is in hand.
 */
export async function clearReview(id: string): Promise<RequestResult> {
  return run(async (access) => {
    const { wasAssignedToName, reportLanded } = await unassign(access, id);
    revalidatePath(`/dashboard/requests/${id}`);
    revalidatePath("/dashboard");
    return {
      ok: true,
      message: reportLanded
        ? `${wasAssignedToName} is no longer assigned. The report has already gone out, so nobody else will be asked — name another architect if it still needs a decision.`
        : `${wasAssignedToName} is no longer assigned. Every architect will be asked when the report lands.`,
    };
  });
}
