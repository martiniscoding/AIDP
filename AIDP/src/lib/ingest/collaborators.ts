import { prisma } from "@/lib/prisma";
import type { Access } from "@/lib/access/gate";
import { ROLE_LABEL, toRole } from "@/lib/access/roles";
import { canEditProject, ProjectRefused } from "./projects";

/**
 * Who else is kept informed about a piece of work.
 *
 * ## What this is for
 *
 * Mail about a submission used to reach two kinds of person: whoever filed it,
 * and the architects who had to rule on it. The people actually delivering the
 * thing — the project's own team — heard nothing unless one of them happened to
 * be the requestor. This is the list that fixes that, and it is read in exactly
 * one place: `projectRecipients` in src/lib/notifications/events.ts.
 *
 * ## It grants nothing
 *
 * Every member of an organisation can already open every project; see the note
 * at the top of projects.ts. So being a collaborator adds no sight of anything
 * and takes none away — it is a cc list, and the model note says why that
 * separation is deliberate rather than incidental.
 *
 * ## Who may change it
 *
 * `canEditProject`: the administrator, or whoever opened the project. The same
 * answer as renaming it, and for the same reason — a project is somebody's
 * piece of work, and one employee should not be able to redirect another's
 * mail. Checked here rather than in the Server Action, because a Server Action
 * is not the only caller a `"use server"` export can have.
 */

export type Collaborator = {
  userId: string;
  name: string;
  email: string;
  /** Their standing in the organisation, so the list reads as people and not ids. */
  roleLabel: string;
  addedByName: string;
  addedAt: Date;
};

/** Somebody who could be put on a project's list. */
export type CollaboratorCandidate = {
  userId: string;
  name: string;
  email: string;
  roleLabel: string;
};

/** The people on one project's list, in the order they were added. */
export async function listCollaborators(
  organisationId: string,
  projectId: string,
): Promise<Collaborator[]> {
  const rows = await prisma.projectCollaborator.findMany({
    where: { projectId, project: { organisationId } },
    orderBy: { createdAt: "asc" },
    select: {
      userId: true,
      addedByName: true,
      createdAt: true,
      user: { select: { name: true, email: true } },
    },
  });

  // One query for the roles rather than a join through membership on every
  // row: a collaborator is a person in this organisation, and their standing
  // there is what the list wants to show beside their name.
  const roles = await memberRoles(
    organisationId,
    rows.map((row) => row.userId),
  );

  return rows.map((row) => ({
    userId: row.userId,
    name: row.user.name,
    email: row.user.email,
    roleLabel: roles.get(row.userId) ?? "",
    addedByName: row.addedByName,
    addedAt: row.createdAt,
  }));
}

/**
 * Everyone in the company who could be added — which is everyone with an
 * account in this organisation.
 *
 * Read from `Membership` and not from the roster: the roster holds people who
 * have been imported and never admitted, and sometimes a whole payroll of them
 * (see the note on RosterEntry). A name on a mailing list has to be somebody
 * with an address and a way in, or the mail goes to a person who cannot open
 * the link in it.
 *
 * The acting user is included. They are frequently the one person who most
 * wants to stay on the list — opening a project does not put you on it, and a
 * creator who hands the work over should be able to take themselves off.
 */
export async function collaboratorCandidates(
  organisationId: string,
): Promise<CollaboratorCandidate[]> {
  const members = await prisma.membership.findMany({
    where: { organisationId },
    select: { userId: true, role: true, user: { select: { name: true, email: true } } },
  });

  return members
    .map((member) => ({
      userId: member.userId,
      name: member.user.name,
      email: member.user.email,
      roleLabel: ROLE_LABEL[toRole(member.role)],
    }))
    // By name, because this is a list a person reads and picks from. Falls back
    // to the address for an account whose name was never filled in.
    .sort((a, b) =>
      (a.name || a.email).localeCompare(b.name || b.email, undefined, { sensitivity: "base" }),
    );
}

/** Each of these people's role in the organisation, labelled. */
async function memberRoles(
  organisationId: string,
  userIds: string[],
): Promise<Map<string, string>> {
  if (userIds.length === 0) return new Map();
  const members = await prisma.membership.findMany({
    where: { organisationId, userId: { in: userIds } },
    select: { userId: true, role: true },
  });
  return new Map(members.map((member) => [member.userId, ROLE_LABEL[toRole(member.role)]]));
}

/**
 * Set the list to exactly these people.
 *
 * Replace rather than add-and-remove, because that is what the form submits: a
 * set of checkboxes is a statement about the whole list, and reconciling it
 * here means a resubmitted form is idempotent instead of doubling anybody's
 * mail.
 *
 * Only accounts that are members of this organisation survive the filter. The
 * ids arrive from a form, which means they arrive from anywhere, and a stray
 * one must not be able to subscribe an outsider to a customer's submissions.
 * Unknown ids are dropped silently rather than refused: the list ends up saying
 * what it was asked to say, minus the part that was never legitimate.
 */
export async function setCollaborators(
  access: Access,
  projectId: string,
  userIds: string[],
): Promise<{ added: number; removed: number; total: number }> {
  const project = await prisma.project.findFirst({
    where: { id: projectId, organisationId: access.organisation.id },
    select: { id: true, createdById: true },
  });
  if (!project) throw new ProjectRefused("That project no longer exists.");
  if (!canEditProject(access, project)) {
    throw new ProjectRefused(
      "Only an administrator, or whoever opened it, can change who is kept informed about this project.",
    );
  }

  const wanted = new Set(userIds.map((id) => id.trim()).filter(Boolean));
  const eligible =
    wanted.size === 0
      ? []
      : await prisma.membership.findMany({
          where: { organisationId: access.organisation.id, userId: { in: [...wanted] } },
          select: { userId: true },
        });
  const allowed = new Set(eligible.map((member) => member.userId));

  const existing = await prisma.projectCollaborator.findMany({
    where: { projectId },
    select: { userId: true },
  });
  const current = new Set(existing.map((row) => row.userId));

  const toAdd = [...allowed].filter((userId) => !current.has(userId));
  const toRemove = [...current].filter((userId) => !allowed.has(userId));

  // One transaction: a half-applied list is a list that mails the wrong people,
  // and there is no screen on which that reads as anything but a bug.
  await prisma.$transaction(async (tx) => {
    if (toRemove.length > 0) {
      await tx.projectCollaborator.deleteMany({
        where: { projectId, userId: { in: toRemove } },
      });
    }
    if (toAdd.length > 0) {
      await tx.projectCollaborator.createMany({
        data: toAdd.map((userId) => ({
          projectId,
          userId,
          addedById: access.user.id,
          addedByName: access.user.name || access.user.email,
        })),
        // Two people pressing Save at once is one list, not a crash.
        skipDuplicates: true,
      });
    }
  });

  return { added: toAdd.length, removed: toRemove.length, total: allowed.size };
}
