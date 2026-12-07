import type { Metadata } from "next";
import { requireOwnerWorkspace } from "@/lib/access/gate";
import { load } from "@/lib/access/profile";
import { load as loadCredential } from "@/lib/access/credentials";
import { secretsConfigured } from "@/lib/access/secrets";
import { openrouterModels } from "@/lib/access/model-catalogue";
import { loadBranding } from "@/lib/branding-store";
import { ProfileForm } from "./ProfileForm";
import { Branding } from "./Branding";
import { ModelKey } from "./ModelKey";
import { PageHeader } from "@/components/ui/PageHeader";

export const metadata: Metadata = {
  title: "Profile",
  description: "Your company's details.",
};

/**
 * The company's own record.
 *
 * `requireOwnerWorkspace` is the check that matters — the nav link is hidden
 * from a member as well, but that is cosmetic, and the Server Action behind the
 * form repeats the check for itself because it accepts a direct POST.
 */
export default async function ProfilePage() {
  const access = await requireOwnerWorkspace();
  // Alongside the two database reads rather than after them: the catalogue is a
  // third-party fetch, cached for an hour, and it never rejects — see
  // model-catalogue.ts. An empty list leaves the form with a text box.
  const [profile, credential, models, branding] = await Promise.all([
    load(access.organisation.id),
    loadCredential(access.organisation.id),
    openrouterModels(),
    loadBranding(access.organisation.id),
  ]);

  return (
    <>
      <PageHeader
        title="Profile"
        lede={
          <>
            Your company&rsquo;s details, how the product is branded for your staff, and
            the model key your assessments run on. Only administrators can change
            these.
          </>
        }
      />

      <ProfileForm profile={profile} />

      {/* `named` rather than the name itself: the form needs to know whether
          they have set one, so a blank box reads as "not set" instead of
          looking as though somebody typed "AIDP" into it. */}
      <Branding
        name={branding.named ? branding.name : ""}
        logoSrc={branding.logoSrc}
      />

      <ModelKey
        credential={credential}
        storageReady={secretsConfigured()}
        openrouterModels={models}
      />

      <p className="mt-4 text-[12px] text-ink/62">
        Workspace created{" "}
        {profile.createdAt.toLocaleDateString(undefined, {
          day: "numeric",
          month: "long",
          year: "numeric",
        })}
        {" · "}
        handle <code className="text-ink/70">{profile.slug}</code>, which never changes
      </p>
    </>
  );
}
