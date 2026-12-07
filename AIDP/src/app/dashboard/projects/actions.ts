"use server";

import { revalidatePath } from "next/cache";
import { NoAccess, requireAccess } from "@/lib/access/gate";
import {
  ACTIVE,
  ARCHIVED,
  ProjectRefused,
  createProject,
  setProjectStatus,
  startProjectRun,
  updateProject,
} from "@/lib/ingest/projects";
import { setCollaborators } from "@/lib/ingest/collaborators";

/**
 * Server Actions accept direct POSTs, so `requireAccess` in each of these is
 * the access control. Any member may open a project — that is the work they are
 * here to do — but only an administrator or whoever opened one may change it,
 * and that check lives in the library beside the rule it enforces.
 */

export type ProjectResult = { ok: boolean; message: string; id?: string; runId?: string };

async function run(work: (access: Awaited<ReturnType<typeof requireAccess>>) => Promise<ProjectResult>) {
  try {
    const access = await requireAccess();
    const result = await work(access);
    revalidatePath("/dashboard");
    return result;
  } catch (error) {
    if (error instanceof ProjectRefused) return { ok: false, message: error.message };
    if (error instanceof NoAccess) return { ok: false, message: error.message };
    return { ok: false, message: "That did not work. Try again." };
  }
}

export async function newProject(form: FormData): Promise<ProjectResult> {
  return run(async (access) => {
    const project = await createProject(access, {
      name: String(form.get("name") ?? ""),
      description: String(form.get("description") ?? ""),
      designRelationship:
        form.get("designRelationship") == null
          ? undefined
          : String(form.get("designRelationship")),
    });
    return { ok: true, message: `Opened “${project.name}”.`, id: project.id };
  });
}

export async function renameProject(id: string, form: FormData): Promise<ProjectResult> {
  return run(async (access) => {
    await updateProject(access, id, {
      name: String(form.get("name") ?? ""),
      description: String(form.get("description") ?? ""),
      designRelationship:
        form.get("designRelationship") == null
          ? undefined
          : String(form.get("designRelationship")),
    });
    revalidatePath(`/dashboard/projects/${id}`);
    return { ok: true, message: "Saved." };
  });
}

export async function archiveProject(id: string, archived: boolean): Promise<ProjectResult> {
  return run(async (access) => {
    await setProjectStatus(access, id, archived ? ARCHIVED : ACTIVE);
    revalidatePath(`/dashboard/projects/${id}`);
    return {
      ok: true,
      message: archived
        ? "Archived. Nothing is deleted — reopen it to add designs again."
        : "Reopened.",
    };
  });
}

/**
 * Assess every design in the project at once.
 *
 * Any member may start one: assessing is the work, not an administrative
 * change. The rules — the project is open, a design has finished indexing,
 * there are standards to measure against — live in the library beside the
 * tables they read.
 */
export async function startProjectAssessment(id: string): Promise<ProjectResult> {
  return run(async (access) => {
    const { runId, scope } = await startProjectRun(access, id);
    revalidatePath(`/dashboard/projects/${id}`);
    revalidatePath(`/dashboard/projects/${id}/assessment`);
    return { ok: true, message: `Assessing ${scope}.`, runId };
  });
}

/**
 * Set who else is kept informed about this project.
 *
 * The form is a set of checkboxes, so what arrives is the whole list and not a
 * change to it — see `setCollaborators`, which reconciles it and holds the
 * permission check. Every id is verified against this organisation's members
 * there; a Server Action accepts direct POSTs and the ids in one of these came
 * from a browser.
 */
export async function setProjectCollaborators(
  id: string,
  form: FormData,
): Promise<ProjectResult> {
  return run(async (access) => {
    const chosen = form.getAll("collaborator").map((value) => String(value));
    const { added, removed, total } = await setCollaborators(access, id, chosen);
    revalidatePath(`/dashboard/projects/${id}`);
    return { ok: true, message: describe(added, removed, total) };
  });
}

/** What changed, in the words somebody would use about it. */
function describe(added: number, removed: number, total: number): string {
  if (added === 0 && removed === 0) {
    return total === 0
      ? "Nobody is on the list. Mail about this project goes to whoever submits the work and to the architects reviewing it."
      : "No change.";
  }
  const parts: string[] = [];
  if (added > 0) parts.push(`Added ${added}`);
  if (removed > 0) parts.push(`removed ${removed}`);
  const people = total === 1 ? "1 colleague" : `${total} colleagues`;
  return `${parts.join(", ")}. Mail about this project now also goes to ${people}.`;
}
