import "server-only";
import { createTranslator } from "next-intl";
import type { DocumentStatus } from "@/generated/prisma/enums";
import type { TeamGoalDelivery } from "@/domain/team-goal";
import { LOCALES } from "@/i18n/config";
import en from "../../../messages/en.json";
import pl from "../../../messages/pl.json";
import { mailMessageSchema, readAppUrl, type MailMessage } from "./mailer";
import { enqueueNotifications, type OutboxMessage, type OutboxWriter } from "./outbox";
import { displayName, type WorkflowMailOptions } from "./workflow-mail";

// N5 (plan v2 section 3, card v2-15): N+1 assigned a team goal - one mail to each ticked person,
// never to N+1 for their own copy ("Me too"). Queued in the assignment's transaction like the
// WF-07 mails (src/server/mail/outbox.ts), sent after the commit and retried until delivered.
// A package the assignment sent back to the employee (DO_WALIDACJI / ZATWIERDZONY) gets no N4 mail
// as well: this one says so, so the person still gets one mail.
// Data minimisation as in WF-07: who assigned it, the year, the plan's weight total when it needs
// adjusting and the status - never the goal's content. Polish first, then English (NFR-01).

export const TEAM_GOAL_MAIL_KIND = "n5.teamGoal";

export interface TeamGoalMailRecipient {
  employeeId: number;
  email: string;
  delivery: TeamGoalDelivery;
  /** The package's status after the assignment. */
  status: DocumentStatus;
  /** Weight total of the person's plan with the team goal in it. */
  weightTotal: number;
}

export interface TeamGoalMailEvent {
  /** performance_goal.cascade_group_id of the assignment: one assignment, one mail per person. */
  cascadeGroupId: string;
  managerName: string;
  cycleYear: number;
  requiredWeightSum: number;
  recipients: readonly TeamGoalMailRecipient[];
}

type Translator = ReturnType<typeof createTranslator<typeof pl>>;
const CATALOGS = { pl, en: en as typeof pl } as const;
const LANGUAGE_SEPARATOR = "\n\n----------------------------------------\n\n";

export interface TeamGoalMailContent {
  managerName: string;
  cycleYear: number;
  requiredWeightSum: number;
  recipient: Pick<TeamGoalMailRecipient, "delivery" | "status" | "weightTotal">;
  link: string;
}

/** Subject and plain-text body in Polish, then English. */
export function composeTeamGoalMail(content: TeamGoalMailContent): Pick<MailMessage, "subject" | "text"> {
  const { recipient } = content;
  const parts = LOCALES.map((locale) => {
    const t: Translator = createTranslator({ locale, messages: CATALOGS[locale] });
    // The year as a string, so ICU does not group the digits ("2,027").
    const values = { managerName: displayName(content.managerName), year: String(content.cycleYear) };
    const body = [
      t("mail.teamGoal.body", values),
      recipient.delivery === "SENT_TO_EMPLOYEE" ? t("mail.teamGoal.sentBackLine") : null,
      recipient.weightTotal === content.requiredWeightSum
        ? null
        : t("mail.teamGoal.weightLine", { total: recipient.weightTotal, required: content.requiredWeightSum }),
      t("mail.workflow.statusLine", { status: t(`glossary.documentStatus.${recipient.status}`) }),
      t("mail.workflow.linkLine", { link: content.link }),
      t("mail.workflow.footer", { appName: t("common.appName") }),
    ].filter((part): part is string => part !== null);
    return { subject: t("mail.teamGoal.subject", values), body: body.join("\n\n") };
  });
  return {
    subject: parts.map((part) => part.subject).join(" | "),
    text: parts.map((part) => part.body).join(LANGUAGE_SEPARATOR),
  };
}

/**
 * One outbox row per recipient with a deliverable address; returns the ids to flush after the
 * commit. An address no transport would take is logged (ids only) and left out, as in WF-07: one
 * bad imported e-mail must not block the assignment for everyone.
 */
export async function enqueueTeamGoalMail(
  tx: OutboxWriter,
  event: TeamGoalMailEvent,
  options: WorkflowMailOptions = {},
): Promise<bigint[]> {
  const deliverable = event.recipients.filter((recipient) => {
    if (mailMessageSchema.shape.to.safeParse(recipient.email).success) return true;
    console.warn(`[mail] N5 team goal: employee ${recipient.employeeId} has no valid address, skipped`);
    return false;
  });
  if (deliverable.length === 0) return [];
  const link = `${readAppUrl(options.env ?? process.env)}/goal-centre`;
  const messages: OutboxMessage[] = deliverable.map((recipient) => ({
    kind: TEAM_GOAL_MAIL_KIND,
    recipientEmployeeId: recipient.employeeId,
    to: recipient.email,
    ...composeTeamGoalMail({
      managerName: event.managerName,
      cycleYear: event.cycleYear,
      requiredWeightSum: event.requiredWeightSum,
      recipient,
      link,
    }),
    dedupeKey: `n5:${event.cascadeGroupId}:${recipient.employeeId}`,
  }));
  return enqueueNotifications(tx, messages);
}
