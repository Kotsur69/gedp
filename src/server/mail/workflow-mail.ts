import "server-only";
import { createTranslator } from "next-intl";
import type { Prisma } from "@/generated/prisma/client";
import type { DocumentStatus } from "@/generated/prisma/enums";
import { LOCALES, type Locale } from "@/i18n/config";
import en from "../../../messages/en.json";
import pl from "../../../messages/pl.json";
import { mailMessageSchema, readAppUrl, type MailMessage } from "./mailer";
import { enqueueNotifications, type OutboxMessage, type OutboxWriter } from "./outbox";

// WF-07 e-mail notifications of the document workflow:
//   -> DO_WALIDACJI : every active validator - the N+1 and the HR-designated override (WF-09)
//   -> ZATWIERDZONY : the employee
//   -> ZWROCONY     : the employee, with the return comment
// Queued INSIDE the status transaction (v2-10, src/server/mail/outbox.ts): the mail exists exactly
// when the status change committed, and is sent after the commit and retried until delivered.
// Content and recipients are fixed at that moment, from the live structure under the same snapshot.
// Data minimisation: the mail names the document, its year, its status and (for a return) the
// validator's comment - never goal contents. Both languages in one message, Polish first (NFR-01),
// since the recipient's UI language lives in their browser cookie, not in the database.

export type WorkflowMailWriter = Pick<Prisma.TransactionClient, "employee"> & OutboxWriter;

export interface WorkflowMailEvent {
  documentId: number;
  /** The document_status_history row of this transition: one transition, one mail per recipient. */
  historyId: number;
  /** Owner of the document. */
  employeeId: number;
  to: DocumentStatus;
  cycleYear: number;
  /** The return comment (ZWROCONY); null otherwise. */
  comment: string | null;
}

export type WorkflowMailKind = "toValidate" | "approved" | "returned";

const KIND_BY_STATUS: Partial<Record<DocumentStatus, WorkflowMailKind>> = {
  DO_WALIDACJI: "toValidate",
  ZATWIERDZONY: "approved",
  ZWROCONY: "returned",
};

const CATALOGS: Readonly<Record<Locale, typeof pl>> = { pl, en: en as typeof pl };
const LANGUAGE_SEPARATOR = "\n\n----------------------------------------\n\n";

export interface WorkflowMailContent {
  kind: WorkflowMailKind;
  employeeName: string;
  cycleYear: number;
  status: DocumentStatus;
  comment: string | null;
  link: string;
}

/** Keeps the PL | EN subject well under the transport limit even for a very long imported name. */
const MAX_NAME_LENGTH = 80;
// Control characters (CR/LF included: header injection) and bidi overrides (a misleading subject).
const UNSAFE_NAME_CHARS = /[\p{Cc}‎‏‪-‮⁦-⁩]+/gu;

function displayName(name: string): string {
  return name.replace(UNSAFE_NAME_CHARS, " ").replace(/\s+/g, " ").trim().slice(0, MAX_NAME_LENGTH);
}

/** Subject and plain-text body in Polish, then English. */
export function composeWorkflowMail(content: WorkflowMailContent): Pick<MailMessage, "subject" | "text"> {
  const parts = LOCALES.map((locale) => {
    const t = createTranslator({ locale, messages: CATALOGS[locale] });
    const values = {
      employeeName: displayName(content.employeeName),
      // A string, so ICU does not group the digits ("2,027").
      year: String(content.cycleYear),
      comment: content.comment ?? "",
    };
    const status = t(`glossary.documentStatus.${content.status}`);
    const body = [
      t(`mail.workflow.${content.kind}.body`, values),
      t("mail.workflow.statusLine", { status }),
      t("mail.workflow.linkLine", { link: content.link }),
      t("mail.workflow.footer", { appName: t("common.appName") }),
    ].join("\n\n");
    return { subject: t(`mail.workflow.${content.kind}.subject`, values), body };
  });
  return {
    subject: parts.map((part) => part.subject).join(" | "),
    text: parts.map((part) => part.body).join(LANGUAGE_SEPARATOR),
  };
}

/** Where the link in the mail leads: the validator's review page, or the employee's goal centre. */
export function workflowMailLink(appUrl: string, kind: WorkflowMailKind, documentId: number): string {
  return kind === "toValidate" ? `${appUrl}/goal-centre/team/${documentId}` : `${appUrl}/goal-centre`;
}

const CONTACT = { select: { id: true, email: true, isActive: true } } as const;

interface Recipient {
  employeeId: number;
  email: string;
}

interface Recipients {
  employeeName: string;
  /** Distinct addresses; empty when nobody active should get this mail. */
  to: Recipient[];
}

/**
 * Live structure after the commit; inactive people get nothing. "To validate" goes to everyone the
 * permission module lets validate (permissions.ts: the N+1 AND the WF-09 override), never to the
 * owner themselves, even if misconfigured as their own manager or override.
 */
async function resolveRecipients(
  db: Pick<Prisma.TransactionClient, "employee">,
  event: WorkflowMailEvent,
  kind: WorkflowMailKind,
): Promise<Recipients | null> {
  const employee = await db.employee.findUnique({
    where: { id: event.employeeId },
    select: {
      firstName: true,
      lastName: true,
      email: true,
      isActive: true,
      manager: CONTACT,
      validatorOverride: CONTACT,
    },
  });
  if (!employee) return null;
  const employeeName = `${employee.firstName} ${employee.lastName}`;
  if (kind !== "toValidate") {
    const own = employee.isActive ? [{ employeeId: event.employeeId, email: employee.email }] : [];
    return { employeeName, to: deliverable(own, event.documentId) };
  }
  const validators = [employee.validatorOverride, employee.manager].filter(
    (contact): contact is NonNullable<typeof contact> =>
      contact !== null && contact.isActive && contact.id !== event.employeeId,
  );
  const byEmail = new Map(validators.map((contact) => [contact.email, { employeeId: contact.id, email: contact.email }]));
  return { employeeName, to: deliverable([...byEmail.values()], event.documentId) };
}

/**
 * Drops an address no transport would take (one bad imported e-mail must not block the workflow for
 * everyone), logging the document and employee ids only. The mail could never be delivered anyway.
 */
function deliverable(recipients: readonly Recipient[], documentId: number): Recipient[] {
  return recipients.filter((recipient) => {
    if (mailMessageSchema.shape.to.safeParse(recipient.email).success) return true;
    console.warn(`[mail] WF-07 for document ${documentId}: employee ${recipient.employeeId} has no valid address, skipped`);
    return false;
  });
}

export interface WorkflowMailOptions {
  env?: Readonly<Record<string, string | undefined>>;
}

/** Outbox kind of a WF-07 mail, e.g. "wf07.toValidate". */
export const workflowMailKind = (kind: WorkflowMailKind): string => `wf07.${kind}`;

/**
 * Queues the WF-07 mail of a transition with the transaction client `tx`, one outbox row per
 * recipient. Returns the ids to flush after the commit (empty when the status sends no mail or
 * nobody active should get it). Throws only on a database or configuration error, which rolls the
 * transition back: a status change that needs a mail never commits without it.
 */
export async function enqueueWorkflowMail(
  tx: WorkflowMailWriter,
  event: WorkflowMailEvent,
  options: WorkflowMailOptions = {},
): Promise<bigint[]> {
  const kind = KIND_BY_STATUS[event.to];
  if (!kind) return [];
  const recipients = await resolveRecipients(tx, event, kind);
  if (!recipients || recipients.to.length === 0) {
    console.warn(`[mail] WF-07 ${kind} for document ${event.documentId}: no active recipient, not queued`);
    return [];
  }
  const content = composeWorkflowMail({
    kind,
    employeeName: recipients.employeeName,
    cycleYear: event.cycleYear,
    status: event.to,
    comment: kind === "returned" ? event.comment : null,
    link: workflowMailLink(readAppUrl(options.env ?? process.env), kind, event.documentId),
  });
  const messages: OutboxMessage[] = recipients.to.map((recipient) => ({
    kind: workflowMailKind(kind),
    recipientEmployeeId: recipient.employeeId,
    to: recipient.email,
    subject: content.subject,
    text: content.text,
    dedupeKey: `wf07:${event.historyId}:${recipient.employeeId}`,
  }));
  return enqueueNotifications(tx, messages);
}
