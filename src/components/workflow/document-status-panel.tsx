import { NextIntlClientProvider } from "next-intl";
import { getLocale, getMessages, getTranslations } from "next-intl/server";
import type { MissingCondition } from "@/domain/closing-conditions";
import { submitActionOf, WORKFLOW_COMMENT_MAX_LENGTH } from "@/domain/document-status";
import type { Locale } from "@/i18n/config";
import { formatDate } from "@/i18n/format";
import type { DocumentWorkflowView, StatusHistoryEntry } from "@/server/workflow";
import { DOCUMENT_STATUS_TONE } from "./status-tone";
import { WorkflowControls } from "./workflow-controls";

// "Status dokumentu" (WF-01..06, WF-09): current status, what it means for the viewer, the workflow
// buttons with the missing closing conditions next to "Wyślij do walidacji" - or "Zamknij dokument"
// for an owner nobody validates (slide 5) - and the status history (WF-06). Used by the owner's
// Goal Centre and by the validator's document view.

type Props = { workflow: DocumentWorkflowView; titleId: string };

type Translate = Awaited<ReturnType<typeof getTranslations<"workflow">>>;
type TranslateAny = Awaited<ReturnType<typeof getTranslations<never>>>;
type DocumentStatus = DocumentWorkflowView["status"];

/**
 * checkClosingConditions (closing-conditions.ts) hands over the message key and its arguments. One
 * branch per key keeps next-intl's typed keys and arguments checked.
 */
function missingText(t: TranslateAny, condition: MissingCondition): string {
  switch (condition.key) {
    case "workflow.conditions.leadershipAcknowledged":
    case "workflow.conditions.valuesAcknowledged":
    case "workflow.conditions.safetyCommitment":
      return t(condition.key);
    case "workflow.conditions.minPerformanceGoals":
    case "workflow.conditions.minDevelopmentGoals":
      return t(condition.key, condition.params);
    case "workflow.conditions.maxPerformanceGoals":
    case "workflow.conditions.maxDevelopmentGoals":
      return t(condition.key, condition.params);
    case "workflow.conditions.weightSum":
      return t(condition.key, condition.params);
    case "workflow.conditions.minGoalWeight":
      return t(condition.key, condition.params);
  }
}

/** The latest return comment, shown to the owner while the document is ZWROCONY. */
function lastReturnComment(history: readonly StatusHistoryEntry[]): string | null {
  return history.findLast((entry) => entry.toStatus === "ZWROCONY")?.comment ?? null;
}

type OwnerNotice = "sentNotice" | "sentNoticeNoValidator" | "approvedNotice" | "returnedNotice" | "returnedNoticeClose";

const OWNER_NOTICE: Partial<Record<DocumentStatus, OwnerNotice>> = {
  DO_WALIDACJI: "sentNotice",
  ZATWIERDZONY: "approvedNotice",
  ZWROCONY: "returnedNotice",
};

/**
 * WF-09: without a validator a returned document is closed again, not sent; and a document sent
 * before the owner lost their last validator waits for nobody - only an HR revert frees it.
 */
function ownerNoticeFor(status: DocumentStatus, ownerHasValidator: boolean): OwnerNotice | undefined {
  const notice = OWNER_NOTICE[status];
  if (ownerHasValidator) return notice;
  if (notice === "returnedNotice") return "returnedNoticeClose";
  if (notice === "sentNotice") return "sentNoticeNoValidator";
  return notice;
}

/** Texts around the submit button: send for validation, or close without one (WF-09). */
const SUBMIT_TEXT = {
  SEND: { hint: "sendHint", ready: "readyToSend", drafts: "draftsWarning" },
  CLOSE: { hint: "closeHint", ready: "readyToClose", drafts: "draftsWarningClose" },
} as const;

export async function DocumentStatusPanel({ workflow, titleId }: Props) {
  const [t, tRoot, tGlossary, locale, messages] = await Promise.all([
    getTranslations("workflow"),
    getTranslations(),
    getTranslations("glossary"),
    getLocale(),
    getMessages(),
  ]);
  const { status, isOwner, ownerHasValidator, actions, missing, unfinishedDrafts, history } = workflow;
  const submitAction = submitActionOf(actions);
  const missingListId = `${titleId}-missing`;
  const draftWarningId = `${titleId}-drafts`;
  const draftItems = [
    unfinishedDrafts.performance > 0 && t("draftsPerformance", { count: unfinishedDrafts.performance }),
    unfinishedDrafts.development > 0 && t("draftsDevelopment", { count: unfinishedDrafts.development }),
  ].filter((item): item is string => typeof item === "string");
  const hasDraftWarning = submitAction !== null && missing.length === 0 && draftItems.length > 0;
  const ownerNotice = isOwner ? ownerNoticeFor(status, ownerHasValidator) : undefined;
  const returnComment = isOwner && status === "ZWROCONY" ? lastReturnComment(history) : null;
  const statusLabel = (value: DocumentStatus) => tGlossary(`documentStatus.${value}`);
  const clientMessages = { workflow: messages.workflow, common: { cancel: messages.common.cancel } };

  return (
    <section
      aria-labelledby={titleId}
      className="rounded-3xl border border-surface/90 bg-surface/75 p-6 shadow-card backdrop-blur-xl sm:p-8"
    >
      <div className="flex flex-wrap items-center gap-3">
        <h2 id={titleId} className="text-2xl font-semibold text-ink">
          {t("panelTitle")}
        </h2>
        <p className={`rounded-lg border px-2.5 py-0.5 text-sm font-semibold ${DOCUMENT_STATUS_TONE[status]}`}>
          {statusLabel(status)}
        </p>
      </div>

      {ownerNotice && (
        <p className="mt-3 max-w-3xl rounded-xl bg-notice-surface px-4 py-3 text-sm font-semibold text-notice">
          {t(ownerNotice)}
        </p>
      )}
      {returnComment && (
        <blockquote className="mt-3 max-w-3xl rounded-xl border border-line bg-canvas px-4 py-3 leading-relaxed whitespace-pre-line text-ink">
          {t("returnedComment", { comment: returnComment })}
        </blockquote>
      )}
      {actions.includes("APPROVE") && <p className="mt-3 max-w-3xl leading-relaxed text-ink-soft">{t("validatorIntro")}</p>}

      {submitAction && (
        <div className="mt-4 max-w-3xl">
          <p className="leading-relaxed text-ink-soft">{t(SUBMIT_TEXT[submitAction].hint)}</p>
          {missing.length === 0 ? (
            <>
              <p className="mt-3 text-sm font-semibold text-accent">{t(SUBMIT_TEXT[submitAction].ready)}</p>
              {/* Drafts never block sending or closing, but both lock them: warn and ask to confirm. */}
              {hasDraftWarning && (
                <p id={draftWarningId} className="mt-3 rounded-xl bg-notice-surface px-4 py-3 text-sm leading-relaxed text-notice">
                  {t(SUBMIT_TEXT[submitAction].drafts, { items: draftItems.join(", ") })}
                </p>
              )}
            </>
          ) : (
            // Slide 5: "Brakuje: ..." next to the blocked send / close button, described by it.
            <div id={missingListId} className="mt-3 rounded-xl bg-notice-surface px-4 py-3 text-sm text-notice">
              <p className="font-semibold">{t("missing", { items: "" }).trim()}</p>
              <ul className="mt-1.5 list-disc space-y-1 pl-5">
                {missing.map((condition) => (
                  <li key={condition.key}>{missingText(tRoot, condition)}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* Mounted even without buttons: after a send / close / approve / return the refreshed page has none,
          and the controls' live region must survive to announce the outcome. */}
      <NextIntlClientProvider messages={clientMessages}>
        <WorkflowControls
          documentId={workflow.documentId}
          actions={actions}
          isSubmitBlocked={missing.length > 0}
          missingListId={missing.length > 0 ? missingListId : undefined}
          draftWarningId={hasDraftWarning ? draftWarningId : undefined}
          commentMaxLength={WORKFLOW_COMMENT_MAX_LENGTH}
        />
      </NextIntlClientProvider>

      <StatusHistory history={history} t={t} statusLabel={statusLabel} locale={locale as Locale} headingId={`${titleId}-history`} />
    </section>
  );
}

type HistoryProps = {
  history: readonly StatusHistoryEntry[];
  t: Translate;
  statusLabel: (status: DocumentStatus) => string;
  locale: Locale;
  headingId: string;
};

/** WF-06: every status change with its author, date and comment, newest first. */
function StatusHistory({ history, t, statusLabel, locale, headingId }: HistoryProps) {
  const newestFirst = [...history].reverse();
  return (
    <section aria-labelledby={headingId} className="mt-6 border-t border-line pt-5">
      <h3 id={headingId} className="text-xs font-semibold tracking-wider text-accent uppercase">
        {t("statusHistory")}
      </h3>
      {newestFirst.length === 0 ? (
        <p className="mt-3 text-sm text-ink-soft">{t("historyEmpty")}</p>
      ) : (
        <ol className="mt-3 space-y-4">
          {newestFirst.map((entry) => (
            <li key={entry.id} className="relative border-l-2 border-line-strong pl-4">
              <span aria-hidden="true" className="absolute top-1.5 -left-[5px] size-2 rounded-full bg-accent" />
              <p className="font-semibold text-ink">
                {entry.fromStatus === null
                  ? t("created")
                  : t("transition", { from: statusLabel(entry.fromStatus), to: statusLabel(entry.toStatus) })}
              </p>
              <p className="mt-0.5 text-sm text-ink-soft">
                {t("changedBy", { name: entry.authorName })} ·{" "}
                <span className="tabular-nums">{t("changedOn", { date: formatDate(entry.createdAt, locale) })}</span>
              </p>
              {entry.comment && (
                <p className="mt-1.5 max-w-3xl text-sm leading-relaxed whitespace-pre-line text-ink">
                  <span className="font-semibold">{t("comment")}:</span> {entry.comment}
                </p>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
