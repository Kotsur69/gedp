import { cronAuthFailure, NO_STORE } from "@/server/cron-auth";
import { db } from "@/server/db";
import { isDemoMode } from "@/server/demo-config";
import { purgeExpiredDemoSandboxes } from "@/server/demo-sandbox";
import { drainDueNotifications, mailErrorCode, purgeExpiredNotifications } from "@/server/mail/outbox";

// Outbox retry (v2-10a): sends the notification_outbox rows still due after the send that follows
// each workflow action failed. Called by Vercel Cron (vercel.json) or, on the company server, by a
// systemd timer with curl (README "Notification outbox"). Only the bearer CRON_SECRET opens it:
// the proxy skips /api/cron, so no session is involved.
// No `runtime` / `dynamic` exports: Cache Components refuses them. The route runs on Node.js by
// default and is dynamic because it reads the request headers.
// Each run also purges SENT / FAILED rows past OUTBOX_RETENTION_DAYS (outbox retention, Q-12 interim).

/** Seconds; Vercel Hobby's function limit. Literal, because Next reads it at build time. */
export const maxDuration = 300;

const MS_PER_SECOND = 1_000;

export async function GET(request: Request): Promise<Response> {
  const refused = cronAuthFailure(request);
  if (refused) return refused;
  try {
    // Public demo mode never sends outgoing SMTP mail; skip outbox dispatch so the cron works
    // even when MAIL_TRANSPORT is unset and still cleans up expired sandboxes.
    if (isDemoMode()) {
      const purgedSandboxes = await purgeExpiredDemoSandboxes(db());
      return Response.json(
        { claimed: 0, sent: 0, retrying: 0, failed: 0, fenced: 0, batches: 0, purged: 0, purgedSandboxes },
        { headers: NO_STORE },
      );
    }
    const { claimed, sent, retrying, failed, fenced, batches } = await drainDueNotifications(db(), {
      maxDurationMs: maxDuration * MS_PER_SECOND,
    });
    // After the sends, which are the time-critical part; a few batched DELETEs fit the run's margin.
    const purged = await purgeExpiredNotifications(db());
    // Counts only: never an address, a subject or an error message.
    return Response.json({ claimed, sent, retrying, failed, fenced, batches, purged }, { headers: NO_STORE });
  } catch (error: unknown) {
    const code = mailErrorCode(error);
    console.error(`[cron] outbox run failed: ${code}`);
    return Response.json({ error: code }, { status: 500, headers: NO_STORE });
  }
}
