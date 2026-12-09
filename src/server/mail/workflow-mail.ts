import "server-only";
import { createTranslator } from "next-intl";
import type { Prisma } from "@/generated/prisma/client";
import type { DocumentStatus } from "@/generated/prisma/enums";
import type { DiffSummary } from "@/domain/document-revision";
import { LOCALES, type Locale } from "@/i18n/config";
import en from "../../../messages/en.json";
import pl from "../../../messages/pl.json";
import { mailMessageSchema, readAppUrl, type MailMessage } from "./mailer";
import { enqueueNotifications, type OutboxMessage, type OutboxWriter } from "./outbox";

// E-mail notifications of the document workflow (WF-07, plan v2 section 3):
//   N1 -> DO_WALIDACJI       : every active validator - the N+1 and the HR-designated override
//                              (WF-09); "re-sent" wording when it comes back from ZMIENIONY_PRZEZ_N1
//   N2 -> ZATWIERDZONY       : the employee (a self-close, WF-09, sends nothing: workflow.ts)
//   N3 -> ZWROCONY           : the employee, with the return comment
//   N4 -> ZMIENIONY_PRZEZ_N1 : the employee, with counts of N+1's changes and N+1's comment
//   N6    HR status revert   : the employee and their validators, with HR's reason (WF-08)
// One mail per recipient per status change, never per goal edit. The person who acted never gets one.
// Queued INSIDE the status transaction (v2-10, src/server/mail/outbox.ts): the mail exists exactly
// when the status change committed, and is sent after the commit and retried until delivered.
// Content and recipients are fixed at that moment, from the live structure under the same snapshot.
// Data minimisation: the mail names the document, its year, its status, counts of changed goals and
// the comment or reason - never goal contents. Both languages in one message, Polish first (NFR-01),
// since the recipient's UI language lives in their browser cookie, not in the database.

export type WorkflowMailWriter = Pick<Prisma.TransactionClient, "employee"> & OutboxWriter;

export interface WorkflowMailEvent {
  documentId: number;
  /** The document_status_history row of this change: one change, one mail per recipient. */
  historyId: number;
  /** Owner of the document. */
  employeeId: number;
  /** Who made the change; never mailed about their own action. */
  actorId: number;
  /** ACTION: a workflow button (transitionDocument); HR_REVERT: "Cofnij status" (WF-08). */
  cause: "ACTION" | "HR_REVERT";
  from: DocumentStatus;
  to: DocumentStatus;
  cycleYear: number;
  /** The comment of the change (return, changes sent back) or HR's revert reason; null when none. */
  comment: string | null;
  /** N+1's changes handed to the owner, counted against the owner's version; null when none. */
  changes: DiffSummary | null;
}

export type WorkflowMailKind =
  | "toValidate"
  | "resubmitted"
  | "approved"
  | "returned"
  | "changedByManager"
  | "revertedOwner"
  | "revertedValidator";

/** OWNER: the document's employee; VALIDATORS: everyone who validates them. */
type Audience = "OWNER" | "VALIDATORS";

interface KindRules {
  audience: Audience;
  /** The message key that labels the comment; null when the kind carries none. */
  commentLabel: "validatorComment" | "hrReason" | null;
}

const KIND_RULES: Readonly<Record<WorkflowMailKind, KindRules>> = {
  toValidate: { audience: "VALIDATORS", commentLabel: null },
  resubmitted: { audience: "VALIDATORS", commentLabel: null },
  approved: { audience: "OWNER", commentLabel: null },
  returned: { audience: "OWNER", commentLabel: "validatorComment" },
  changedByManager: { audience: "OWNER", commentLabel: "validatorComment" },
  revertedOwner: { audience: "OWNER", commentLabel: "hrReason" },
  revertedValidator: { audience: "VALIDATORS", commentLabel: "hrReason" },
};

/** The mails a status change sends, one kind per audience; empty when it sends none. */
export function workflowMailKinds(event: Pick<WorkflowMailEvent, "cause" | "from" | "to">): WorkflowMailKind[] {
  if (event.cause === "HR_REVERT") return ["revertedOwner", "revertedValidator"];
  switch (event.to) {
    case "DO_WALIDACJI":
      return [event.from === "ZMIENIONY_PRZEZ_N1" ? "resubmitted" : "toValidate"];
    case "ZATWIERDZONY":
      return ["approved"];
    case "ZWROCONY":
      return ["returned"];
    case "ZMIENIONY_PRZEZ_N1":
      return ["changedByManager"];
    case "SZKIC":
      return [];
  }
}

const CATALOGS: Readonly<Record<Locale, typeof pl>> = { pl, en: en as typeof pl };
const LANGUAGE_SEPARATOR = "\n\n----------------------------------------\n\n";
/** The order the counts are listed in ("2 goals changed, 1 new, 1 cancelled"). */
const CHANGE_COUNTS = ["changed", "added", "cancelled", "removed"] as const satisfies readonly (keyof DiffSummary)[];

export interface WorkflowMailContent {
  kind: WorkflowMailKind;
  employeeName: string;
  cycleYear: number;
  /** The status before the change (named by the revert mails). */
  fromStatus: DocumentStatus;
  status: DocumentStatus;
  comment: string | null;
  changes: DiffSummary | null;
  link: string;
}

/** Keeps the PL | EN subject well under the transport limit even for a very long imported name. */
const MAX_NAME_LENGTH = 80;
// Control characters (CR/LF included: header injection) and bidi overrides (a misleading subject).
const UNSAFE_NAME_CHARS = /[\p{Cc}‎‏‪-‮⁦-⁩]+/gu;

/** A person's name as it goes into a subject or body: no control or bidi characters, at most 80 chars. */
export function displayName(name: string): string {
  return name.replace(UNSAFE_NAME_CHARS, " ").replace(/\s+/g, " ").trim().slice(0, MAX_NAME_LENGTH);
}

type Translator = ReturnType<typeof createTranslator<typeof pl>>;

/** "Zmiany ...: 2 cele zmienione, 1 nowy." - counts only; a line saying so when nothing differs. */
function changesLine(t: Translator, changes: DiffSummary): string {
  const counts = CHANGE_COUNTS.filter((key) => changes[key] > 0).map((key) =>
    t(`mail.workflow.changeCount.${key}`, { count: changes[key] }),
  );
  return counts.length > 0 ? t("mail.workflow.changesLine", { list: counts.join(", ") }) : t("mail.workflow.noChangesLine");
}

/** Subject and plain-text body in Polish, then English. */
export function composeWorkflowMail(content: WorkflowMailContent): Pick<MailMessage, "subject" | "text"> {
  const { commentLabel } = KIND_RULES[content.kind];
  const parts = LOCALES.map((locale) => {
    const t: Translator = createTranslator({ locale, messages: CATALOGS[locale] });
    const values = {
      employeeName: displayName(content.employeeName),
      // A string, so ICU does not group the digits ("2,027").
      year: String(content.cycleYear),
      fromStatus: t(`glossary.documentStatus.${content.fromStatus}`),
    };
    const body = [
      t(`mail.workflow.${content.kind}.body`, values),
      content.changes ? changesLine(t, content.changes) : null,
      commentLabel && content.comment ? t(`mail.workflow.${commentLabel}`, { comment: content.comment }) : null,
      t("mail.workflow.statusLine", { status: t(`glossary.documentStatus.${content.status}`) }),
      t("mail.workflow.linkLine", { link: content.link }),
      t("mail.workflow.footer", { appName: t("common.appName") }),
    ].filter((part): part is string => part !== null);
    return { subject: t(`mail.workflow.${content.kind}.subject`, values), body: body.join("\n\n") };
  });
  return {
    subject: parts.map((part) => part.subject).join(" | "),
    text: parts.map((part) => part.body).join(LANGUAGE_SEPARATOR),
  };
}

/** Where the link in the mail leads: the validator's review page, or the employee's goal centre. */
export function workflowMailLink(appUrl: string, kind: WorkflowMailKind, documentId: number): string {
  return KIND_RULES[kind].audience === "VALIDATORS" ? `${appUrl}/goal-centre/team/${documentId}` : `${appUrl}/goal-centre`;
}

const CONTACT = { select: { id: true, email: true, isActive: true } } as const;

interface Recipient {
  employeeId: number;
  email: string;
}

interface People {
  employeeName: string;
  /** Active and deliverable, without the actor; empty when nobody should get the mail. */
  byAudience: Record<Audience, Recipient[]>;
}

/**
 * Live structure inside the transaction; inactive people get nothing. Validators are everyone the
 * permission module lets validate (permissions.ts: the N+1 AND the WF-09 override), never the owner
 * themselves, even if misconfigured as their own manager or override. Nobody is mailed about their
 * own action (an HR person reverting a document of someone they manage, or their own).
 */
async function resolvePeople(db: Pick<Prisma.TransactionClient, "employee">, event: WorkflowMailEvent): Promise<People | null> {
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
  const notActor = (recipient: Recipient) => recipient.employeeId !== event.actorId;
  const owner = employee.isActive ? [{ employeeId: event.employeeId, email: employee.email }] : [];
  const validators = [employee.validatorOverride, employee.manager].filter(
    (contact): contact is NonNullable<typeof contact> =>
      contact !== null && contact.isActive && contact.id !== event.employeeId,
  );
  const byEmail = new Map(validators.map((contact) => [contact.email, { employeeId: contact.id, email: contact.email }]));
  return {
    employeeName: `${employee.firstName} ${employee.lastName}`,
    byAudience: {
      OWNER: deliverable(owner.filter(notActor), event.documentId),
      VALIDATORS: deliverable([...byEmail.values()].filter(notActor), event.documentId),
    },
  };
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

/** Outbox kind of a workflow mail, e.g. "wf07.toValidate". */
export const workflowMailKind = (kind: WorkflowMailKind): string => `wf07.${kind}`;

/**
 * Queues the mails of a status change with the transaction client `tx`, one outbox row per
 * recipient. Returns the ids to flush after the commit (empty when the change sends no mail or
 * nobody active should get it). Throws only on a database or configuration error, which rolls the
 * change back: a status change that needs a mail never commits without it.
 */
export async function enqueueWorkflowMail(
  tx: WorkflowMailWriter,
  event: WorkflowMailEvent,
  options: WorkflowMailOptions = {},
): Promise<bigint[]> {
  const kinds = workflowMailKinds(event);
  if (kinds.length === 0) return [];
  const people = await resolvePeople(tx, event);
  // Read only once a mail is built: a change that mails nobody never depends on the link setting.
  let appUrl: string | undefined;
  const link = (kind: WorkflowMailKind) =>
    workflowMailLink((appUrl ??= readAppUrl(options.env ?? process.env)), kind, event.documentId);
  const messages: OutboxMessage[] = kinds.flatMap((kind) => {
    const recipients = people?.byAudience[KIND_RULES[kind].audience] ?? [];
    if (!people || recipients.length === 0) {
      console.warn(`[mail] WF-07 ${kind} for document ${event.documentId}: no active recipient, not queued`);
      return [];
    }
    const content = composeWorkflowMail({
      kind,
      employeeName: people.employeeName,
      cycleYear: event.cycleYear,
      fromStatus: event.from,
      status: event.to,
      comment: event.comment,
      changes: KIND_RULES[kind].audience === "OWNER" ? event.changes : null,
      link: link(kind),
    });
    return recipients.map((recipient) => ({
      kind: workflowMailKind(kind),
      recipientEmployeeId: recipient.employeeId,
      to: recipient.email,
      subject: content.subject,
      text: content.text,
      dedupeKey: `wf07:${event.historyId}:${recipient.employeeId}`,
    }));
  });
  return messages.length > 0 ? enqueueNotifications(tx, messages) : [];
}
