import "server-only";
import { createTranslator } from "next-intl";
import type { Prisma } from "@/generated/prisma/client";
import type { DocumentStatus } from "@/generated/prisma/enums";
import { LOCALES } from "@/i18n/config";
import en from "../../../messages/en.json";
import pl from "../../../messages/pl.json";
import { mailMessageSchema, readAppUrl, type MailMessage } from "./mailer";
import { enqueueNotification, type OutboxWriter } from "./outbox";
import { displayName, type WorkflowMailOptions } from "./workflow-mail";

// v2-16 (N4-style): N+1 added a development goal to a report's plan. Development goals are outside
// the package (O1), so the goal applies at once and the status does not change - this mail is the
// only notice the employee gets. One mail per save, to the employee only, never to the actor.
// Queued in the goal's transaction like the WF-07 mails (src/server/mail/outbox.ts), sent after the
// commit and retried until delivered.
// Whether the goal went into the plan or stayed a draft (AUTO: incomplete fields or a full plan)
// decides one line: a draft is for the employee to complete.
// Data minimisation as in WF-07: who added it, the year and the status - never the goal's content.
// Polish first, then English (NFR-01).

/** Its own kind, not "n4.*": the WF-07 N4 mail (ZMIENIONY_PRZEZ_N1) is a different notification. */
export const DEVELOPMENT_GOAL_MAIL_KIND = "devgoal.byManager";

export type DevelopmentGoalMailReader = Pick<Prisma.TransactionClient, "employee"> & OutboxWriter;

export interface DevelopmentGoalMailEvent {
  /** The new goal: one goal, one mail. */
  goalId: number;
  /** Owner of the document. */
  employeeId: number;
  /** N+1 (or the WF-09 override) who added the goal. */
  actorId: number;
  cycleYear: number;
  /** The document's status, unchanged by the add. */
  status: DocumentStatus;
  /** W_PLANIE: applies at once; false: saved as a draft for the employee to complete. */
  isInPlan: boolean;
}

export interface DevelopmentGoalMailContent {
  managerName: string;
  cycleYear: number;
  status: DocumentStatus;
  isInPlan: boolean;
  link: string;
}

type Translator = ReturnType<typeof createTranslator<typeof pl>>;
const CATALOGS = { pl, en: en as typeof pl } as const;
const LANGUAGE_SEPARATOR = "\n\n----------------------------------------\n\n";

/** Subject and plain-text body in Polish, then English. */
export function composeDevelopmentGoalMail(content: DevelopmentGoalMailContent): Pick<MailMessage, "subject" | "text"> {
  const parts = LOCALES.map((locale) => {
    const t: Translator = createTranslator({ locale, messages: CATALOGS[locale] });
    // The year as a string, so ICU does not group the digits ("2,027").
    const values = { managerName: displayName(content.managerName), year: String(content.cycleYear) };
    const body = [
      t("mail.developmentGoal.body", values),
      t(content.isInPlan ? "mail.developmentGoal.inPlanLine" : "mail.developmentGoal.draftLine"),
      t("mail.workflow.statusLine", { status: t(`glossary.documentStatus.${content.status}`) }),
      t("mail.workflow.linkLine", { link: content.link }),
      t("mail.workflow.footer", { appName: t("common.appName") }),
    ];
    return { subject: t("mail.developmentGoal.subject", values), body: body.join("\n\n") };
  });
  return {
    subject: parts.map((part) => part.subject).join(" | "),
    text: parts.map((part) => part.body).join(LANGUAGE_SEPARATOR),
  };
}

const NAME = { select: { firstName: true, lastName: true } } as const;

/**
 * Queues the mail with the transaction client `tx`; returns the ids to flush after the commit.
 * Nothing is queued for an inactive employee, for the actor themselves, or for an address no
 * transport would take (logged with ids only, as in WF-07: a bad imported e-mail must not block the
 * save). Throws only on a database or configuration error, which rolls the goal back.
 */
export async function enqueueDevelopmentGoalMail(
  tx: DevelopmentGoalMailReader,
  event: DevelopmentGoalMailEvent,
  options: WorkflowMailOptions = {},
): Promise<bigint[]> {
  if (event.employeeId === event.actorId) return [];
  const [owner, actor] = await Promise.all([
    tx.employee.findUnique({ where: { id: event.employeeId }, select: { email: true, isActive: true } }),
    tx.employee.findUnique({ where: { id: event.actorId }, ...NAME }),
  ]);
  if (!owner?.isActive || !actor) return [];
  if (!mailMessageSchema.shape.to.safeParse(owner.email).success) {
    console.warn(`[mail] v2-16 development goal ${event.goalId}: employee ${event.employeeId} has no valid address, skipped`);
    return [];
  }
  const content = composeDevelopmentGoalMail({
    managerName: `${actor.firstName} ${actor.lastName}`,
    cycleYear: event.cycleYear,
    status: event.status,
    isInPlan: event.isInPlan,
    link: `${readAppUrl(options.env ?? process.env)}/goal-centre`,
  });
  const id = await enqueueNotification(tx, {
    kind: DEVELOPMENT_GOAL_MAIL_KIND,
    recipientEmployeeId: event.employeeId,
    to: owner.email,
    ...content,
    dedupeKey: `devgoal:${event.goalId}`,
  });
  return id === null ? [] : [id];
}
