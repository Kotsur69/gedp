import "server-only";
import { createTranslator } from "next-intl";
import type { Prisma } from "@/generated/prisma/client";
import { LOCALES } from "@/i18n/config";
import en from "../../../messages/en.json";
import pl from "../../../messages/pl.json";
import { mailMessageSchema, readAppUrl, type MailMessage } from "./mailer";
import { enqueueNotification, type OutboxWriter } from "./outbox";
import { displayName, type WorkflowMailOptions } from "./workflow-mail";

// N8 (card v2-19): N+1 saved the employee's rating. One mail per save, to the employee only, never
// to the actor. Queued in the rating's transaction like the WF-07 mails (src/server/mail/outbox.ts),
// sent after the commit and retried until delivered. Data minimisation: who saved it and the year -
// never the ratings or the comments; the employee reads those on the document page.
// Polish first, then English (NFR-01).

export const RATING_MAIL_KIND = "n8.rating";

export type RatingMailWriter = Pick<Prisma.TransactionClient, "employee"> & OutboxWriter;

export interface RatingMailEvent {
  /** One rating save: one mail (the dedupe key). */
  saveId: string;
  documentId: number;
  /** Owner of the document. */
  employeeId: number;
  /** N+1 (or the WF-09 override) who saved the rating. */
  actorId: number;
  cycleYear: number;
}

export interface RatingMailContent {
  managerName: string;
  cycleYear: number;
  link: string;
}

type Translator = ReturnType<typeof createTranslator<typeof pl>>;
const CATALOGS = { pl, en: en as typeof pl } as const;
const LANGUAGE_SEPARATOR = "\n\n----------------------------------------\n\n";

/** Subject and plain-text body in Polish, then English. */
export function composeRatingMail(content: RatingMailContent): Pick<MailMessage, "subject" | "text"> {
  const parts = LOCALES.map((locale) => {
    const t: Translator = createTranslator({ locale, messages: CATALOGS[locale] });
    // The year as a string, so ICU does not group the digits ("2,027").
    const values = { managerName: displayName(content.managerName), year: String(content.cycleYear) };
    const body = [
      t("mail.rating.body", values),
      t("mail.workflow.linkLine", { link: content.link }),
      t("mail.workflow.footer", { appName: t("common.appName") }),
    ];
    return { subject: t("mail.rating.subject", values), body: body.join("\n\n") };
  });
  return {
    subject: parts.map((part) => part.subject).join(" | "),
    text: parts.map((part) => part.body).join(LANGUAGE_SEPARATOR),
  };
}

/**
 * Queues the mail with the transaction client `tx`; returns the ids to flush after the commit.
 * Nothing is queued for an inactive employee, for the actor themselves, or for an address no
 * transport would take (logged with ids only, as in WF-07: a bad imported e-mail must not block the
 * save). Throws only on a database or configuration error, which rolls the rating back.
 */
export async function enqueueRatingMail(
  tx: RatingMailWriter,
  event: RatingMailEvent,
  options: WorkflowMailOptions = {},
): Promise<bigint[]> {
  if (event.employeeId === event.actorId) return [];
  const [owner, actor] = await Promise.all([
    tx.employee.findUnique({ where: { id: event.employeeId }, select: { email: true, isActive: true } }),
    tx.employee.findUnique({ where: { id: event.actorId }, select: { firstName: true, lastName: true } }),
  ]);
  if (!owner?.isActive || !actor) return [];
  if (!mailMessageSchema.shape.to.safeParse(owner.email).success) {
    console.warn(`[mail] N8 for document ${event.documentId}: employee ${event.employeeId} has no valid address, skipped`);
    return [];
  }
  const content = composeRatingMail({
    managerName: `${actor.firstName} ${actor.lastName}`,
    cycleYear: event.cycleYear,
    link: `${readAppUrl(options.env ?? process.env)}/document/${event.documentId}`,
  });
  const id = await enqueueNotification(tx, {
    kind: RATING_MAIL_KIND,
    recipientEmployeeId: event.employeeId,
    to: owner.email,
    ...content,
    dedupeKey: `n8:${event.saveId}`,
  });
  return id === null ? [] : [id];
}
