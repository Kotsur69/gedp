"use client";

import {
  useEffect,
  useRef,
  useState,
  useTransition,
  type KeyboardEvent,
  type RefObject,
  type SyntheticEvent,
} from "react";
import { useTranslations } from "next-intl";
import { CorrectionReasonField } from "@/components/goals/correction-reason-field";
import { ESCAPE_OWNER_ATTRIBUTE } from "@/components/goals/date-picker";
import { GoalActionButton } from "@/components/goals/goal-action-button";
import { ChevronLeftIcon } from "@/components/shell/icons";
import {
  isHrCorrectionReasonErrorCode,
  parseHrCorrectionReason,
  type GoalEditor,
  type HrCorrectionReasonErrorCode,
} from "@/domain/hr-correction";
import type { GoalDraftReason, GoalField, GoalSaveMode, PerformanceGoalContext } from "@/domain/performance-goal";
import { StateBadges } from "../development/goal-summary";
import {
  cancelPerformanceGoalAction,
  cancelPerformanceGoalAsHrAction,
  cancelPerformanceGoalAsValidatorAction,
  correctPerformanceGoalAsHrAction,
  createPerformanceGoalAction,
  createPerformanceGoalAsHrAction,
  createPerformanceGoalAsValidatorAction,
  deletePerformanceGoalAction,
  deletePerformanceGoalAsHrAction,
  updatePerformanceGoalAction,
  updatePerformanceGoalAsValidatorAction,
  type PerformanceGoalActionErrorCode,
  type PerformanceGoalActionResult,
} from "./actions";
import type { PerformanceGoalItem } from "./goal-format";
import { FIELD_ORDER, fieldId, PerformanceGoalFields } from "./performance-goal-form";
import { PerformanceGoalSummary } from "./performance-goal-summary";
import { useGoalForm } from "./use-goal-form";

// Part 2 goal window (G2-20..22, G2-25), a right-side drawer (v2-08, .goal-drawer in globals.css):
// the form for a new or edited goal with "Zamknij" and "Zapisz i zamknij" (v2-08: one save button -
// the server puts a complete goal into the plan), the read-only view, and the delete / cancel /
// discard confirmations inside the window. Display and input only: the server checks every rule
// again and refreshes the page after a change. v2-13: the validator (N+1) also adds goals and cancels
// them from the edit view ("Anuluj cel" in the footer); both are pending changes until N+1 sends them.
// v2-17: HR does the same in any status (cancel once the document was sent, delete before), and every
// HR save, cancel or delete carries the required reason, asked in the form and in the confirmation.

export type DialogTarget = { kind: "create" } | { kind: "view" | "edit" | "confirmDelete"; goalId: number };
type Mode = "view" | "edit" | "confirmDelete" | "confirmCancel" | "confirmDiscard";

const TITLE_ID = "performance-goal-dialog-title";
const ERROR_ID = "performance-goal-dialog-error";
const CONFIRM_NO_ID = "performance-goal-dialog-no";
const REASON_ID = "performance-goal-dialog-reason";

/** First focus when the window opens: the form's title field, the view's heading, a confirmation's "Nie". */
export const INITIAL_FOCUS_ATTRIBUTE = "data-initial-focus";

/** Asked on Escape; returns true when the body handled it (discard question, back from a confirmation). */
type CancelRequest = () => boolean;

type DialogProps = {
  target: DialogTarget | null;
  goals: readonly PerformanceGoalItem[];
  context: PerformanceGoalContext;
  documentId: number | null;
  canChange: boolean;
  wasSent: boolean;
  /**
   * WF-04 "validator" and HR-07 "hr" edit content only and cancel from the edit view; "hr" also asks
   * for the required correction reason (v2-17: and deletes before the document was sent).
   */
  editor?: GoalEditor;
  /** v2-08: the owner's save kept a draft; the list shows why (missing fields or a full plan). */
  onDraftSaved?: (notice: string) => void;
  onClosed: () => void;
};

/** The form label each field is named by in the "saved as a draft" notice (the dates share one). */
const NOTICE_LABEL: Readonly<
  Record<GoalField, "title" | "description" | "targetType" | "target" | "measures" | "period" | "progress" | "weight">
> = {
  title: "title",
  description: "description",
  targetTypeId: "targetType",
  target: "target",
  measures: "measures",
  startDate: "period",
  dueDate: "period",
  progress: "progress",
  weight: "weight",
};

export function PerformanceGoalDialog({ target, onClosed, ...rest }: DialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRequestRef = useRef<CancelRequest | null>(null);
  // A goal that disappeared (deleted, refreshed from another tab) closes the window.
  const activeTarget =
    target && (target.kind === "create" || rest.goals.some((goal) => goal.id === target.goalId)) ? target : null;

  // Syncs the native <dialog> (an external DOM API) with the target chosen by the list.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (activeTarget && !dialog.open) {
      dialog.showModal();
      // showModal() picks its own first focus; the body marks the element it should start on.
      dialog.querySelector<HTMLElement>(`[${INITIAL_FOCUS_ATTRIBUTE}]`)?.focus();
    }
    if (!activeTarget && dialog.open) dialog.close();
  }, [activeTarget]);

  // Escape is handled here on keydown, so every mode decides what it means (a repeated Escape may
  // fire a "cancel" the page cannot prevent). Popups stop their own Escape before it gets here.
  const handleKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    if (!cancelRequestRef.current?.()) dialogRef.current?.close();
  };
  // Fallback for close requests that are not a key press (e.g. the Android back gesture).
  const handleCancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    const isInPopup = document.activeElement?.closest(`[${ESCAPE_OWNER_ATTRIBUTE}]`);
    if (isInPopup || cancelRequestRef.current?.()) event.preventDefault();
  };

  const targetKey = activeTarget
    ? activeTarget.kind === "create"
      ? "create"
      : `${activeTarget.kind}-${activeTarget.goalId}`
    : "none";
  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={TITLE_ID}
      onKeyDown={handleKeyDown}
      onCancel={handleCancel}
      onClose={onClosed}
      className="goal-drawer w-[min(100%,52rem)] overflow-hidden border-l border-line bg-surface p-0 text-ink shadow-card backdrop:bg-scrim backdrop:backdrop-blur-sm sm:rounded-l-3xl"
    >
      {activeTarget && (
        <DialogBody
          key={targetKey}
          target={activeTarget}
          cancelRequestRef={cancelRequestRef}
          requestClose={() => dialogRef.current?.close()}
          {...rest}
        />
      )}
    </dialog>
  );
}

type BodyProps = Omit<DialogProps, "target" | "onClosed"> & {
  target: DialogTarget;
  cancelRequestRef: RefObject<CancelRequest | null>;
  requestClose: () => void;
};

function DialogBody(props: BodyProps) {
  const { target, goals, context, documentId, canChange, wasSent, editor = "owner", cancelRequestRef, requestClose, onDraftSaved } =
    props;
  const isValidator = editor === "validator";
  const isHr = editor === "hr";
  // The validator and HR ask to cancel or delete from the edit view, so "Nie" goes back there.
  const confirmsFromEdit = editor !== "owner";
  const t = useTranslations("performanceGoals");
  const tCentre = useTranslations("goalCentre");
  const tCommon = useTranslations("common");
  const goal = target.kind === "create" ? null : (goals.find((candidate) => candidate.id === target.goalId) ?? null);
  const [mode, setMode] = useState<Mode>(target.kind === "create" ? "edit" : target.kind);
  const form = useGoalForm(goal, goals, context);
  const [actionError, setActionError] = useState<PerformanceGoalActionErrorCode | null>(null);
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState<HrCorrectionReasonErrorCode | null>(null);
  const [isPending, startTransition] = useTransition();
  // Element to focus after the next commit in which nothing is pending (fields are disabled while a
  // save runs, and focusing a disabled control does nothing).
  const focusRequestRef = useRef<string | null>(null);
  const isDirty = mode === "edit" && (form.isDirty || reason.trim() !== "");

  useEffect(() => {
    if (isPending || !focusRequestRef.current) return;
    document.getElementById(focusRequestRef.current)?.focus();
    focusRequestRef.current = null;
  });

  // Escape: unsaved edits ask first, like "Zamknij"; on a confirmation it means "Nie".
  useEffect(() => {
    cancelRequestRef.current = () => {
      if (mode === "confirmDiscard") {
        focusRequestRef.current = fieldId(FIELD_ORDER[0]);
        setMode("edit");
        return true;
      }
      if (mode === "confirmCancel" || (mode === "confirmDelete" && confirmsFromEdit)) {
        focusRequestRef.current = confirmsFromEdit ? fieldId(FIELD_ORDER[0]) : TITLE_ID;
        setMode(confirmsFromEdit ? "edit" : "view");
        return true;
      }
      if (!isDirty) return false;
      focusRequestRef.current = CONFIRM_NO_ID;
      setMode("confirmDiscard");
      return true;
    };
    return () => {
      cancelRequestRef.current = null;
    };
  }, [isDirty, mode, cancelRequestRef, confirmsFromEdit]);

  const switchMode = (next: Mode, focusId: string) => {
    focusRequestRef.current = focusId;
    setMode(next);
  };

  /** `noticeName`: the goal's name for the "saved as a draft" notice (owner saves only). */
  const run = (action: () => Promise<PerformanceGoalActionResult>, noticeName?: string) => {
    setActionError(null);
    startTransition(async () => {
      let result: PerformanceGoalActionResult;
      try {
        result = await action();
      } catch {
        // Network failure or a server error outside the action's own handling: show it inline.
        setActionError("FAILED");
        focusRequestRef.current = ERROR_ID;
        return;
      }
      if (result.ok) {
        // Close first, so focus is back on the opener before the list shows the notice.
        requestClose();
        if (noticeName !== undefined && result.draftReason) onDraftSaved?.(draftNoticeText(noticeName, result.draftReason));
        return;
      }
      if (isHrCorrectionReasonErrorCode(result.code)) {
        setReasonError(result.code);
        focusRequestRef.current = REASON_ID;
        return;
      }
      setActionError(result.code);
      const first = form.showServerErrors(result.fieldErrors);
      focusRequestRef.current = first ? fieldId(first) : ERROR_ID;
    });
  };

  /** v2-08: the "saved as a draft" notice, from the reason the server gave (fresh limits, not the page's). */
  const draftNoticeText = (name: string, reason: GoalDraftReason<GoalField>): string => {
    const missing = FIELD_ORDER.filter((field) => reason.fields.includes(field));
    const labels = [...new Set(missing.map((field) => t(`fields.${NOTICE_LABEL[field]}`)))];
    const parts = [tCentre("savedAsDraft", { name })];
    if (labels.length > 0) parts.push(tCentre("draftMissingFields", { fields: labels.join(", ") }));
    if (reason.isPlanFull) parts.push(tCentre("draftPlanFull"));
    return parts.join(" ");
  };

  // v2-08: one "Zapisz i zamknij". A goal already in the plan stays there, so it is checked like the
  // plan; any other goal only needs to be a valid draft, and the server puts it into the plan when
  // every plan rule passes and the plan has room (AUTO).
  const handleSave = () => {
    if (documentId === null || isPending) return;
    const checkMode: GoalSaveMode = goal?.state === "W_PLANIE" ? "PLAN" : "DRAFT";
    const firstInvalid = form.checkSave(checkMode);
    // HR-07: the reason is checked in the same pass, so both kinds of errors show at once.
    const parsedReason = isHr ? parseHrCorrectionReason(reason) : null;
    setReasonError(parsedReason && !parsedReason.ok ? parsedReason.code : null);
    const firstInvalidId = firstInvalid ? fieldId(firstInvalid) : parsedReason && !parsedReason.ok ? REASON_ID : null;
    if (firstInvalidId) {
      // Nothing is pending, so the control is enabled and can take focus right away.
      document.getElementById(firstInvalidId)?.focus();
      return;
    }
    const payload = form.payload;
    run(() => {
      // HR-07 / v2-17: a correction or a new goal (AUTO like the owner), with the required reason.
      if (parsedReason?.ok) {
        const reason = parsedReason.reason;
        return goal
          ? correctPerformanceGoalAsHrAction({ goalId: goal.id, goal: payload, reason })
          : createPerformanceGoalAsHrAction({ documentId, mode: "AUTO", goal: payload, reason });
      }
      // WF-04: the validator's save never changes the goal's state, so it sends no mode.
      if (goal && isValidator) return updatePerformanceGoalAsValidatorAction({ goalId: goal.id, goal: payload });
      // v2-13: N+1's new goal goes into the plan like the owner's (AUTO), as a pending change.
      if (isValidator) return createPerformanceGoalAsValidatorAction({ documentId, mode: "AUTO", goal: payload });
      return goal
        ? updatePerformanceGoalAction({ goalId: goal.id, mode: "AUTO", goal: payload })
        : createPerformanceGoalAction({ documentId, mode: "AUTO", goal: payload });
    }, editor === "owner" || !goal ? payload.title?.trim() || t("newGoal") : undefined);
  };

  /** "Zamknij": with unsaved changes it asks first (G2-20). */
  const handleClose = () => {
    if (isPending) return;
    if (isDirty) return switchMode("confirmDiscard", CONFIRM_NO_ID);
    requestClose();
  };

  // Edit starts from the goal as it is now, not as it was when the window opened.
  const handleEdit = () => {
    form.reset(goal);
    switchMode("edit", fieldId(FIELD_ORDER[0]));
  };

  const handleConfirm = () => {
    if (!goal || isPending) return;
    if (isHr) return confirmAsHr(goal.id);
    run(() => {
      if (mode === "confirmDelete") return deletePerformanceGoalAction({ goalId: goal.id });
      return isValidator
        ? cancelPerformanceGoalAsValidatorAction({ goalId: goal.id })
        : cancelPerformanceGoalAction({ goalId: goal.id });
    });
  };

  /** v2-17: HR's cancel or delete, with the reason asked in the confirmation. */
  const confirmAsHr = (goalId: number) => {
    const parsedReason = parseHrCorrectionReason(reason);
    setReasonError(parsedReason.ok ? null : parsedReason.code);
    if (!parsedReason.ok) return document.getElementById(REASON_ID)?.focus();
    const input = { goalId, reason: parsedReason.reason };
    run(() => (mode === "confirmDelete" ? deletePerformanceGoalAsHrAction(input) : cancelPerformanceGoalAsHrAction(input)));
  };

  const handleConfirmNo = () => {
    if (isPending) return;
    if (mode === "confirmDiscard" || confirmsFromEdit) return switchMode("edit", fieldId(FIELD_ORDER[0]));
    if (mode === "confirmDelete") return requestClose();
    switchMode("view", TITLE_ID);
  };

  const heading = goal ? goal.title : t("newGoal");
  const mayChange = canChange && documentId !== null && goal?.state !== "ANULOWANY";
  // The validator and HR only change content: their saves keep the goal's state, and the view mode
  // has no "Anuluj cel" for them. v2-13: the validator cancels from the edit view instead.
  const isContentOnly = editor !== "owner";
  const mayCancelInEdit = confirmsFromEdit && mayChange && goal !== null;
  // v2-17: HR deletes a goal of a document that was never sent (the server cancels it otherwise).
  const editViewConfirm: Mode = isHr && !wasSent ? "confirmDelete" : "confirmCancel";
  const reasonField = (
    <CorrectionReasonField id={REASON_ID} value={reason} onChange={setReason} error={reasonError} isPending={isPending} />
  );
  const confirmText = {
    confirmDelete: tCentre("deleteConfirm"),
    confirmCancel: tCentre("cancelConfirm"),
    confirmDiscard: tCentre("unsavedChanges"),
  };
  const confirmYes = {
    confirmDelete: tCentre("deleteGoal"),
    confirmCancel: tCentre("cancelGoal"),
    confirmDiscard: tCommon("yes"),
  };

  return (
    <div className="flex h-full flex-col">
      <header className="border-b border-line px-6 pt-6 pb-4 sm:px-8">
        <p className="text-xs font-semibold tracking-wider text-accent uppercase">{t("sectionTitle")}</p>
        <h2
          id={TITLE_ID}
          tabIndex={-1}
          {...(mode === "view" ? { [INITIAL_FOCUS_ATTRIBUTE]: "" } : {})}
          className="mt-1 text-xl font-semibold text-balance break-words focus:outline-none sm:text-2xl"
        >
          {heading}
        </h2>
        {goal && <StateBadges goal={goal} />}
      </header>

      <div className="flex-1 overflow-y-auto px-6 py-6 sm:px-8">
        {mode === "edit" && (
          <PerformanceGoalFields
            values={form.values}
            onChange={form.change}
            onBlurField={form.touch}
            errors={form.errors}
            context={context}
            planWeight={form.planWeight}
            isPending={isPending}
          />
        )}
        {mode === "edit" && isHr && reasonField}
        {mode !== "edit" && goal && <PerformanceGoalSummary goal={goal} context={context} />}
        {mode !== "view" && mode !== "edit" && (
          <p role="alert" className="mt-6 rounded-xl bg-notice-surface px-4 py-3 text-sm font-semibold text-notice">
            {confirmText[mode]}
          </p>
        )}
        {isHr && (mode === "confirmCancel" || mode === "confirmDelete") && reasonField}
        {actionError && (
          <p id={ERROR_ID} role="alert" tabIndex={-1} className="mt-4 text-sm font-semibold text-danger focus:outline-none">
            {isValidator && actionError === "NOT_EDITABLE"
              ? t("actionErrors.VALIDATOR_NOT_EDITABLE")
              : t(`actionErrors.${actionErrorKey(actionError)}`)}
          </p>
        )}
      </div>

      <footer className="flex flex-wrap items-center justify-end gap-3 border-t border-line px-6 py-4 sm:px-8">
        {mode === "view" && (
          <>
            {mayChange && wasSent && !isContentOnly && (
              <GoalActionButton variant="danger" onClick={() => switchMode("confirmCancel", CONFIRM_NO_ID)}>
                {tCentre("cancelGoal")}
              </GoalActionButton>
            )}
            <GoalActionButton variant="secondary" onClick={requestClose}>
              {tCommon("close")}
            </GoalActionButton>
            {mayChange && <GoalActionButton onClick={handleEdit}>{tCommon("edit")}</GoalActionButton>}
          </>
        )}
        {mode === "edit" && (
          <>
            {mayCancelInEdit && (
              <div className="mr-auto">
                <GoalActionButton variant="danger" onClick={() => switchMode(editViewConfirm, CONFIRM_NO_ID)} isBusy={isPending}>
                  {editViewConfirm === "confirmDelete" ? tCentre("deleteGoal") : tCentre("cancelGoal")}
                </GoalActionButton>
              </div>
            )}
            <GoalActionButton variant="secondary" onClick={handleClose} isBusy={isPending}>
              <ChevronLeftIcon className="size-4" />
              {tCommon("close")}
            </GoalActionButton>
            <GoalActionButton onClick={handleSave} isBusy={isPending}>
              {isPending ? t("saving") : tCentre("saveAndClose")}
            </GoalActionButton>
          </>
        )}
        {mode !== "view" && mode !== "edit" && (
          <>
            <GoalActionButton
              id={CONFIRM_NO_ID}
              variant="secondary"
              onClick={handleConfirmNo}
              isBusy={isPending}
              isInitialFocus
            >
              {tCommon("no")}
            </GoalActionButton>
            <GoalActionButton
              variant="danger"
              onClick={mode === "confirmDiscard" ? requestClose : handleConfirm}
              isBusy={isPending}
            >
              {confirmYes[mode]}
            </GoalActionButton>
          </>
        )}
      </footer>
    </div>
  );
}

const ACTION_ERROR_KEYS = [
  "NOT_EDITABLE",
  "GOAL_CANCELLED",
  "DOCUMENT_ALREADY_SENT",
  "DOCUMENT_NOT_SENT",
  "TOO_MANY_GOALS",
  "GOALS_MAX_REACHED",
  "NOTHING_TO_COPY",
  "DEFAULT_TARGET_TYPE_MISSING",
  "INVALID_INPUT",
  "FORBIDDEN",
  "FAILED",
] as const;
export type ActionErrorKey = (typeof ACTION_ERROR_KEYS)[number];

/** Field-level codes are shown under the fields; the banner then says "correct the highlighted fields". */
export function actionErrorKey(code: PerformanceGoalActionErrorCode): ActionErrorKey {
  return (ACTION_ERROR_KEYS as readonly string[]).includes(code) ? (code as ActionErrorKey) : "INVALID_INPUT";
}
