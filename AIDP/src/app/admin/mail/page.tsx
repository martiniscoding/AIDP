import type { Metadata } from "next";
import { AlertTriangle, CheckCircle2, Clock, MailX } from "lucide-react";
import { STALE_MINUTES, mailHealth } from "@/lib/access/mail-health";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatCard } from "@/components/ui/StatCard";

export const metadata: Metadata = {
  title: "Mail",
  description: "Whether the platform's notifications are actually being delivered.",
};

/** Sends and writes nothing, but a cached answer about what is stuck is worse
 *  than useless — it is reassuring and wrong. */
export const dynamic = "force-dynamic";

/**
 * Is the mail getting out?
 *
 * ## Why this page exists
 *
 * The outbox has always known when a message failed — the row goes `dead`,
 * keeps the provider's complaint and stops being claimed. Nothing read it. The
 * mail worker logged the failure into a container's stdout, and the first sign
 * of broken mail was a customer saying they never heard anything, which is the
 * silence the outbox was built to end reappearing one level up.
 *
 * ## The two numbers that matter are different faults
 *
 * **Dead** means the sender tried and gave up: an unverified sending domain, a
 * spent quota, an address the provider will not take. Something is wrong with
 * the configuration or the recipient, and the row says which.
 *
 * **Waiting too long** means nobody tried at all. A healthy outbox empties in
 * seconds, so a message due for a quarter of an hour is not a slow provider —
 * it is the mail worker not running. That is a different person doing a
 * different thing, which is why it is counted separately rather than folded
 * into one "unhealthy" figure.
 *
 * ## What is deliberately absent
 *
 * The message. A notification row carries the composed subject and body, and
 * those are the customer's — a design's title, what the assessment found, an
 * architect's reason for a rejection. The console says plainly that customer
 * documents and assessment results are not visible here, so
 * src/lib/access/mail-health.ts selects the delivery and never the message, and
 * there is nothing on this page to render even if somebody wanted to.
 */
export default async function AdminMailPage() {
  const health = await mailHealth();

  const unhealthy = health.dead + health.stale;

  return (
    <>
      <PageHeader
        title="Mail"
        lede="Whether the notifications the platform owes people are actually leaving."
        meta={
          unhealthy === 0
            ? "Nothing is stuck."
            : `${unhealthy} ${unhealthy === 1 ? "message needs" : "messages need"} a look.`
        }
      />

      <div className="mb-8 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          icon={<CheckCircle2 size={16} strokeWidth={1.9} />}
          label="Sent"
          value={health.sent.toLocaleString()}
          hint="delivered to the provider"
        />
        <StatCard
          icon={<Clock size={16} strokeWidth={1.9} />}
          label="Waiting"
          value={health.queued.toLocaleString()}
          hint={health.queued === 0 ? "outbox empty" : "queued or backing off"}
        />
        <StatCard
          icon={<MailX size={16} strokeWidth={1.9} />}
          label="Given up on"
          value={health.dead.toLocaleString()}
          hint={health.dead === 0 ? "none" : "the sender tried and stopped"}
        />
        <StatCard
          icon={<AlertTriangle size={16} strokeWidth={1.9} />}
          label={`Due over ${STALE_MINUTES}m`}
          value={health.stale.toLocaleString()}
          hint={health.stale === 0 ? "none" : "nothing is collecting the post"}
        />
      </div>

      {health.stale > 0 && (
        // Stated rather than left to be inferred from a number: an operator
        // seeing this for the first time should not have to know that the mail
        // worker is a separate container to act on it.
        <p className="mb-6 rounded-xl border border-warn-line bg-warn-tint px-4 py-3 text-[13px] text-ink/78">
          <strong className="font-medium text-ink">
            {health.stale} {health.stale === 1 ? "message has" : "messages have"} been due for
            over {STALE_MINUTES} minutes.
          </strong>{" "}
          A healthy outbox empties in seconds, so this usually means the mail worker is not
          running. Start it with{" "}
          <code className="rounded bg-canvas-sunk px-1.5 py-0.5 text-[12px]">
            cd Workers &amp;&amp; docker compose up -d mail
          </code>
          . It refuses to start without <code className="text-[12px]">RESEND_API_KEY</code> and{" "}
          <code className="text-[12px]">MAIL_FROM</code>, so check its logs if it will not stay up.
        </p>
      )}

      {health.stuck.length === 0 ? (
        <p className="rounded-2xl border border-line p-10 text-center text-[13.5px] text-ink/62">
          {health.sent === 0
            ? "No notifications have been sent yet."
            : "Every message the platform owed has been delivered."}
        </p>
      ) : (
        <div className="overflow-hidden rounded-2xl border border-line bg-card shadow-card">
          <table className="w-full text-left text-[13px]">
            <thead>
              <tr className="border-b border-line text-[11px] uppercase tracking-[0.13em] text-ink/58">
                <th className="px-4 py-3 font-medium">Company</th>
                <th className="px-4 py-3 font-medium">Message</th>
                <th className="px-4 py-3 font-medium">To</th>
                <th className="px-4 py-3 font-medium">Tries</th>
                <th className="px-4 py-3 font-medium">What happened</th>
              </tr>
            </thead>
            <tbody>
              {health.stuck.map((message) => (
                <tr key={message.id} className="border-b border-line/60 last:border-0 align-top">
                  <td className="px-4 py-3 text-ink">{message.organisationName}</td>
                  <td className="px-4 py-3">
                    <span className="font-mono text-[12px] text-ink/78">{message.kind}</span>
                    <span
                      className={
                        message.state === "dead"
                          ? "ml-2 rounded-full border border-danger-line bg-danger-tint px-2 py-0.5 text-[10.5px] text-danger"
                          : "ml-2 rounded-full border border-warn-line bg-warn-tint px-2 py-0.5 text-[10.5px] text-warn"
                      }
                    >
                      {message.state === "dead" ? "given up" : "waiting"}
                    </span>
                    <div className="mt-1 text-[11.5px] text-ink/58">
                      {message.createdAt.toISOString().slice(0, 16).replace("T", " ")}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-ink/78">{message.toEmail ?? "—"}</td>
                  <td className="px-4 py-3 tabular-nums text-ink/78">
                    {message.attempts}/{message.maxAttempts}
                  </td>
                  <td className="px-4 py-3 text-ink/70">
                    {message.lastError ?? (
                      <span className="text-ink/50">Nothing has tried to send it.</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
