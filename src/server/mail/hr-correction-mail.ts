import "server-only";
import { createTranslator } from "next-intl";
import type { Prisma } from "@/generated/prisma/client";
import type { DocumentStatus } from "@/generated/prisma/enums";
import type { HrCorrectionPart } from "@/domain/hr-correction";
import { LOCALES } from "@/i18n/config";
import en from "../../../messages/en.json";
import pl from "../../../messages/pl.json";
import { mailMessageSchema, readAppUrl, type MailMessage } from "./mailer";
import { enqueueNotifications, type OutboxMessage, type OutboxWriter } from "./outbox";
import { displayName, type WorkflowMailOptions } from "./workflow-mail";

// N7 (card v2-17): HR corrected a document's goals. One mail per save to the owner ("HR corrected
// your goals") and one to their current N+1 ("... your report's goals"), with HR's reason - never to
// HR themselves (an HR admin correcting a report's or their own document). Inactive people and
// addresses no transport would take get nothing (logged with ids only, as in WF-07). Queued in the
// correction's transaction (src/server/mail/outbox.ts), sent after the commit, retried until
// delivered. Data minimisation as in WF-07: the corrected part, the year, the status and the reason -
// never goal contents. Polish first, then English (NFR-01).

export const HR_CORRECTION_MAIL_KIND = "n7.hrCorrection";

export type HrCorrectionMailWriter = Pick<Prisma.TransactionClient, "employee"> & OutboxWriter;

export interface HrCorrectionMailEvent {
  /** One correction save: one mail per recipient (the dedupe key). */
  saveId: string;
  documentId: number;
  /** Owner of the document. */
  employeeId: number;
  /** The HR admin who saved the correction. */
  actorId: number;
  cycleYear: number;
  /** Unchanged by the correction. */
  status: DocumentStatus;
  part: HrCorrectionPart;
  reason: string;
}

/** OWNER: "your goals"; MANAGER: "your report's goals", naming the employee. */
export type HrCorrectionAudience = "OWNER" | "MANAGER";

export interface HrCorrectionMailContent {
  audience: HrCorrectionAudience;
  employeeName: string;
  cycleYear: number;
  status: DocumentStatus;
  part: HrCorrectionPart;
  reason: string;
  link: string;
}

type Translator = ReturnType<typeof createTranslator<typeof pl>>;
const CATALOGS = { pl, en: en as typeof pl } as const;
const LANGUAGE_SEPARATOR = "\n\n----------------------------------------\n\n";

/** Section title of each part, as the Goal Centre names it. */
const PART_TITLE = {
  GROUP: "groupGoals.sectionTitle",
  PERFORMANCE: "performanceGoals.sectionTitle",
  DEVELOPMENT: "developmentGoals.sectionTitle",
  RATING: "document.ratings",
} as const satisfies Record<HrCorrectionPart, string>;

const AUDIENCE_KEY = { OWNER: "owner", MANAGER: "manager" } as const satisfies Record<HrCorrectionAudience, string>;

/** Subject and plain-text body in Polish, then English. */
export function composeHrCorrectionMail(content: HrCorrectionMailContent): Pick<MailMessage, "subject" | "text"> {
  const key = AUDIENCE_KEY[content.audience];
  const parts = LOCALES.map((locale) => {
    const t: Translator = createTranslator({ locale, messages: CATALOGS[locale] });
    // The year as a string, so ICU does not group the digits ("2,027").
    const values = { employeeName: displayName(content.employeeName), year: String(content.cycleYear) };
    const body = [
      t(`mail.hrCorrection.${key}.body`, values),
      t("mail.hrCorrection.partLine", { part: t(PART_TITLE[content.part]) }),
      t("mail.workflow.hrReason", { comment: content.reason }),
      t("mail.workflow.statusLine", { status: t(`glossary.documentStatus.${content.status}`) }),
      t("mail.workflow.linkLine", { link: content.link }),
      t("mail.workflow.footer", { appName: t("common.appName") }),
    ];
    return { subject: t(`mail.hrCorrection.${key}.subject`, values), body: body.join("\n\n") };
  });
  return {
    subject: parts.map((part) => part.subject).join(" | "),
    text: parts.map((part) => part.body).join(LANGUAGE_SEPARATOR),
  };
}

const CONTACT = { select: { id: true, email: true, isActive: true } } as const;

interface Recipient {
  audience: HrCorrectionAudience;
  employeeId: number;
  email: string;
}

/** The owner and their live N+1 (never the owner twice, never the actor), active only. */
async function resolveRecipients(
  tx: Pick<Prisma.TransactionClient, "employee">,
  event: HrCorrectionMailEvent,
): Promise<{ employeeName: string; recipients: Recipient[] } | null> {
  const employee = await tx.employee.findUnique({
    where: { id: event.employeeId },
    select: { firstName: true, lastName: true, email: true, isActive: true, manager: CONTACT },
  });
  if (!employee) return null;
  const candidates: Recipient[] = [];
  if (employee.isActive) candidates.push({ audience: "OWNER", employeeId: event.employeeId, email: employee.email });
  const { manager } = employee;
  if (manager && manager.isActive && manager.id !== event.employeeId) {
    candidates.push({ audience: "MANAGER", employeeId: manager.id, email: manager.email });
  }
  const recipients = candidates.filter((recipient) => {
    if (recipient.employeeId === event.actorId) return false;
    if (mailMessageSchema.shape.to.safeParse(recipient.email).success) return true;
    console.warn(`[mail] N7 for document ${event.documentId}: employee ${recipient.employeeId} has no valid address, skipped`);
    return false;
  });
  return { employeeName: `${employee.firstName} ${employee.lastName}`, recipients };
}

/** Where the link leads: the owner's Goal Centre, or N+1's review page of the document. */
export function hrCorrectionMailLink(appUrl: string, audience: HrCorrectionAudience, documentId: number): string {
  return audience === "MANAGER" ? `${appUrl}/goal-centre/team/${documentId}` : `${appUrl}/goal-centre`;
}

/**
 * Queues the N7 mails with the correction's transaction client; returns the ids to flush after the
 * commit. Throws only on a database or configuration error, which rolls the correction back.
 */
export async function enqueueHrCorrectionMail(
  tx: HrCorrectionMailWriter,
  event: HrCorrectionMailEvent,
  options: WorkflowMailOptions = {},
): Promise<bigint[]> {
  const people = await resolveRecipients(tx, event);
  if (!people || people.recipients.length === 0) return [];
  const appUrl = readAppUrl(options.env ?? process.env);
  const messages: OutboxMessage[] = people.recipients.map((recipient) => ({
    kind: HR_CORRECTION_MAIL_KIND,
    recipientEmployeeId: recipient.employeeId,
    to: recipient.email,
    ...composeHrCorrectionMail({
      audience: recipient.audience,
      employeeName: people.employeeName,
      cycleYear: event.cycleYear,
      status: event.status,
      part: event.part,
      reason: event.reason,
      link: hrCorrectionMailLink(appUrl, recipient.audience, event.documentId),
    }),
    dedupeKey: `n7:${event.saveId}:${recipient.employeeId}`,
  }));
  return enqueueNotifications(tx, messages);
}
