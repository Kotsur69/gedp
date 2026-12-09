"use client";

import { useId, useRef, useState, useTransition, type ReactNode, type RefObject } from "react";
import { useTranslations } from "next-intl";
import { transitionDocumentAction, type WorkflowActionErrorCode } from "@/app/[locale]/(app)/goal-centre/workflow-actions";
import { useDiffSummaryText } from "@/app/[locale]/(app)/goal-centre/performance/goal-change";
import { GoalActionButton } from "@/components/goals/goal-action-button";
import type { DiffSummary } from "@/domain/document-revision";
import { submitActionOf, type SubmitAction, type WorkflowAction } from "@/domain/document-status";

// Buttons of the document workflow (WF-01, WF-03, WF-09, v2-13): "Wyślij do walidacji" for the
// owner - or "Zamknij dokument" for an owner nobody validates - and "Zatwierdź" / "Zwróć do poprawy"
// / "Wyślij zmiany do pracownika" for the validator. The server decides; these only ask. Blocked
// buttons stay reachable (aria-disabled + described by the reason next to them), so keyboard and
// screen-reader users hear why: the submit button by the missing-conditions list, "Zatwierdź" (v2-13,
// D2) by the pending-changes reason. A return opens an inline form whose comment is required here
// AND on the server; "Wyślij zmiany do pracownika" opens one that states the change count and takes
// an optional comment. With unfinished drafts left, sending or closing first asks for confirmation,
// because both lock the drafts.

type Props = {
  documentId: number;
  actions: readonly WorkflowAction[];
  /** Closing conditions not met: the send / close button explains itself instead of acting. */
  isSubmitBlocked: boolean;
  /** id of the missing-conditions list next to the button. */
  missingListId?: string;
  /** id of the unfinished-drafts warning; when set, sending or closing asks for confirmation first. */
  draftWarningId?: string;
  /** v2-13 (D2): id of the reason "Zatwierdź" is shown disabled (N+1's changes are unsent). */
  approveBlockedReasonId?: string;
  /** v2-13: N+1's unsent changes, counted in the "Wyślij zmiany do pracownika" confirmation. */
  pendingChanges?: DiffSummary | null;
  commentMaxLength: number;
};

type Outcome = { kind: "done"; action: WorkflowAction } | { kind: "error"; code: WorkflowActionErrorCode } | null;
type CommentErrorCode = "COMMENT_REQUIRED" | "COMMENT_TOO_LONG";
type CommentAction = Extract<WorkflowAction, "RETURN" | "SEND_TO_EMPLOYEE">;

const SUBMIT_LABELS = {
  SEND: { button: "sendForValidation", confirm: "confirmSendWithDrafts", anyway: "sendAnyway" },
  CLOSE: { button: "closeDocument", confirm: "confirmCloseWithDrafts", anyway: "closeAnyway" },
} as const satisfies Record<SubmitAction, Record<string, string>>;

const SECONDARY_TOGGLE =
  "inline-flex min-h-11 cursor-pointer items-center rounded-xl border border-line-strong bg-surface px-5 font-semibold text-ink transition duration-200 hover:border-accent hover:text-accent focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent motion-reduce:transition-none";

export function WorkflowControls({
  documentId,
  actions,
  isSubmitBlocked,
  missingListId,
  draftWarningId,
  approveBlockedReasonId,
  pendingChanges = null,
  commentMaxLength,
}: Props) {
  const t = useTranslations("workflow");
  const tCommon = useTranslations("common");
  const summaryText = useDiffSummaryText();
  const [isPending, startTransition] = useTransition();
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [openForm, setOpenForm] = useState<CommentAction | null>(null);
  const [isSendConfirmOpen, setIsSendConfirmOpen] = useState(false);
  const sendConfirmRef = useRef<HTMLDivElement>(null);
  const [comment, setComment] = useState("");
  const [commentError, setCommentError] = useState<CommentErrorCode | null>(null);
  const commentRef = useRef<HTMLTextAreaElement>(null);
  const returnToggleRef = useRef<HTMLButtonElement>(null);
  const sendToEmployeeToggleRef = useRef<HTMLButtonElement>(null);
  const formId = useId();
  const submitAction = submitActionOf(actions);
  const isApproveBlocked = approveBlockedReasonId !== undefined;
  const hasButtons = actions.length > 0 || isApproveBlocked;

  function showCommentError(code: CommentErrorCode) {
    setCommentError(code);
    commentRef.current?.focus();
  }

  function submit(action: WorkflowAction, text?: string) {
    setOutcome(null);
    startTransition(async () => {
      const result = await transitionDocumentAction({ documentId, action, comment: text });
      setIsSendConfirmOpen(false);
      if (result.ok) {
        setOutcome({ kind: "done", action });
        setOpenForm(null);
        setComment("");
        return;
      }
      if (result.code === "COMMENT_REQUIRED" || result.code === "COMMENT_TOO_LONG") {
        showCommentError(result.code);
        return;
      }
      setOutcome({ kind: "error", code: result.code });
    });
  }

  function handleCommentSubmit(action: CommentAction) {
    const trimmed = comment.trim();
    if (action === "RETURN" && trimmed === "") return showCommentError("COMMENT_REQUIRED");
    if (trimmed.length > commentMaxLength) return showCommentError("COMMENT_TOO_LONG");
    setCommentError(null);
    // An empty optional comment is left out, not sent as "".
    submit(action, trimmed === "" ? undefined : trimmed);
  }

  function toggleForm(action: CommentAction) {
    if (openForm === action) return closeForm();
    setOpenForm(action);
    setComment("");
    setCommentError(null);
  }

  function closeForm() {
    const closing = openForm;
    setOpenForm(null);
    setCommentError(null);
    (closing === "RETURN" ? returnToggleRef : sendToEmployeeToggleRef).current?.focus();
  }

  function handleSubmitClick(action: SubmitAction) {
    if (isSubmitBlocked) return;
    if (draftWarningId === undefined) return submit(action);
    setIsSendConfirmOpen(true);
    // Focus moves to the question, which reads the warning; nothing moves until "... mimo to".
    requestAnimationFrame(() => sendConfirmRef.current?.focus());
  }

  function handleApproveClick() {
    if (isApproveBlocked) return;
    submit("APPROVE");
  }

  // Without a count (no stored base to compare with) the question stays general, never "no changes".
  const sendToEmployeeQuestion =
    pendingChanges && Object.values(pendingChanges).some((count) => count > 0)
      ? t("sendToEmployeeConfirm", { summary: summaryText(pendingChanges) })
      : t("sendToEmployeeConfirmGeneric");

  const commentForm = (action: CommentAction): ReactNode => (
    // Keyed by action: switching from one form to the other remounts it, so the comment field takes focus.
    <CommentForm
      key={action}
      id={formId}
      textareaRef={commentRef}
      label={action === "RETURN" ? t("returnComment") : t("sendToEmployeeComment")}
      isRequired={action === "RETURN"}
      intro={action === "SEND_TO_EMPLOYEE" ? sendToEmployeeQuestion : null}
      value={comment}
      onChange={setComment}
      error={commentError}
      maxLength={commentMaxLength}
      submitLabel={action === "RETURN" ? t("returnSubmit") : t("sendToEmployeeSubmit")}
      submitVariant={action === "RETURN" ? "danger" : "primary"}
      onSubmit={() => handleCommentSubmit(action)}
      onCancel={closeForm}
      isPending={isPending}
    />
  );

  return (
    <div className={`flex flex-col gap-4 ${hasButtons || outcome ? "mt-5" : ""}`}>
      <div className={`flex flex-wrap gap-3 ${hasButtons ? "" : "hidden"}`}>
        {submitAction && (
          <GoalActionButton
            onClick={() => handleSubmitClick(submitAction)}
            isBusy={isPending}
            isDisabled={isSubmitBlocked}
            describedBy={isSubmitBlocked ? missingListId : draftWarningId}
          >
            {t(SUBMIT_LABELS[submitAction].button)}
          </GoalActionButton>
        )}
        {(actions.includes("APPROVE") || isApproveBlocked) && (
          <GoalActionButton
            onClick={handleApproveClick}
            isBusy={isPending}
            isDisabled={isApproveBlocked}
            describedBy={approveBlockedReasonId}
          >
            {t("approve")}
          </GoalActionButton>
        )}
        {actions.includes("SEND_TO_EMPLOYEE") && (
          <button
            ref={sendToEmployeeToggleRef}
            type="button"
            onClick={() => toggleForm("SEND_TO_EMPLOYEE")}
            aria-expanded={openForm === "SEND_TO_EMPLOYEE"}
            aria-controls={formId}
            className={SECONDARY_TOGGLE}
          >
            {t("sendToEmployee")}
          </button>
        )}
        {actions.includes("RETURN") && (
          <button
            ref={returnToggleRef}
            type="button"
            onClick={() => toggleForm("RETURN")}
            aria-expanded={openForm === "RETURN"}
            aria-controls={formId}
            className={SECONDARY_TOGGLE}
          >
            {t("returnForCorrection")}
          </button>
        )}
      </div>

      {isSendConfirmOpen && draftWarningId && submitAction && (
        <div
          ref={sendConfirmRef}
          role="group"
          tabIndex={-1}
          aria-labelledby={`${formId}-send-confirm`}
          aria-describedby={draftWarningId}
          className="max-w-2xl rounded-2xl border border-line bg-canvas p-4 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent sm:p-5"
        >
          <p id={`${formId}-send-confirm`} className="font-semibold text-ink">
            {t(SUBMIT_LABELS[submitAction].confirm)}
          </p>
          <div className="mt-4 flex flex-wrap gap-3">
            <GoalActionButton onClick={() => submit(submitAction)} isBusy={isPending}>
              {t(SUBMIT_LABELS[submitAction].anyway)}
            </GoalActionButton>
            <GoalActionButton variant="secondary" onClick={() => setIsSendConfirmOpen(false)}>
              {tCommon("cancel")}
            </GoalActionButton>
          </div>
        </div>
      )}

      {openForm && commentForm(openForm)}

      {/* One live region for the outcome, so a send / close / approve / return is announced once. */}
      <p role="status" className={`text-sm font-semibold ${outcome ? "min-h-6" : ""}`}>
        {outcome?.kind === "done" && <span className="text-accent">{t(`done.${outcome.action}`)}</span>}
        {outcome?.kind === "error" && (
          <span className="text-danger">{t(`errors.${outcome.code}`, { max: commentMaxLength })}</span>
        )}
      </p>
    </div>
  );
}

type CommentFormProps = {
  id: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  label: string;
  isRequired: boolean;
  /** v2-13: the question the form answers ("Wysłać pracownikowi zmiany: ...?"), read with the form. */
  intro: string | null;
  value: string;
  onChange: (value: string) => void;
  error: CommentErrorCode | null;
  maxLength: number;
  submitLabel: string;
  submitVariant: "primary" | "danger";
  onSubmit: () => void;
  onCancel: () => void;
  isPending: boolean;
};

/** Inline comment form of "Zwróć do poprawy" (required) and "Wyślij zmiany do pracownika" (optional). */
function CommentForm(props: CommentFormProps) {
  const { id, textareaRef, label, isRequired, intro, value, onChange, error, maxLength } = props;
  const t = useTranslations("workflow");
  const tCommon = useTranslations("common");
  const commentId = `${id}-comment`;
  const helpId = `${id}-help`;
  const errorId = `${id}-error`;
  const introId = `${id}-intro`;
  const describedBy = [intro ? introId : null, helpId, error ? errorId : null].filter(Boolean).join(" ");
  return (
    <div id={id} className="max-w-2xl rounded-2xl border border-line bg-canvas p-4 sm:p-5">
      {intro && (
        <p id={introId} className="mb-4 font-semibold text-ink">
          {intro}
        </p>
      )}
      <label htmlFor={commentId} className="font-semibold text-ink">
        {label} {isRequired && <span aria-hidden="true">*</span>}
      </label>
      <textarea
        ref={textareaRef}
        id={commentId}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        required={isRequired}
        aria-invalid={error !== null}
        aria-describedby={describedBy}
        rows={4}
        maxLength={maxLength}
        autoFocus
        className="mt-2 block w-full rounded-xl border border-line-strong bg-surface px-3 py-2.5 text-base leading-relaxed text-ink focus-visible:border-accent focus-visible:outline-3 focus-visible:outline-offset-1 focus-visible:outline-accent/40 aria-invalid:border-danger"
      />
      <div className="mt-1.5 flex justify-between gap-3 text-sm text-ink-soft">
        <p id={helpId}>{t("commentHelp")}</p>
        <p aria-hidden="true" className="shrink-0 tabular-nums">
          {t("commentCount", { count: value.length, max: maxLength })}
        </p>
      </div>
      {error && (
        <p id={errorId} role="alert" className="mt-2 text-sm font-semibold text-danger">
          {t(`errors.${error}`, { max: maxLength })}
        </p>
      )}
      <div className="mt-4 flex flex-wrap gap-3">
        <GoalActionButton variant={props.submitVariant} onClick={props.onSubmit} isBusy={props.isPending}>
          {props.submitLabel}
        </GoalActionButton>
        <GoalActionButton variant="secondary" onClick={props.onCancel}>
          {tCommon("cancel")}
        </GoalActionButton>
      </div>
    </div>
  );
}
