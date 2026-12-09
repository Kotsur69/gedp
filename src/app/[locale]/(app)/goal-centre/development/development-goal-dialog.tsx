"use client";

import { useEffect, useRef, useState, useTransition, type ReactNode, type RefObject, type SyntheticEvent } from "react";
import { useLocale, useTranslations } from "next-intl";
import { CorrectionReasonField } from "@/components/goals/correction-reason-field";
import {
  developmentGoalFieldErrors,
  developmentGoalSchema,
  type DevelopmentGoalContext,
  type DevelopmentGoalField,
  type GoalSaveMode,
} from "@/domain/development-goal";
import {
  isHrCorrectionReasonErrorCode,
  parseHrCorrectionReason,
  type GoalEditor,
  type HrCorrectionReasonErrorCode,
} from "@/domain/hr-correction";
import type { GoalDraftReason } from "@/domain/performance-goal";
import type { Locale } from "@/i18n/config";
import {
  cancelDevelopmentGoalAction,
  cancelDevelopmentGoalAsHrAction,
  correctDevelopmentGoalAsHrAction,
  createDevelopmentGoalAction,
  createDevelopmentGoalAsHrAction,
  createDevelopmentGoalAsValidatorAction,
  deleteDevelopmentGoalAction,
  deleteDevelopmentGoalAsHrAction,
  updateDevelopmentGoalAction,
  updateDevelopmentGoalAsValidatorAction,
  type DevelopmentGoalActionErrorCode,
  type DevelopmentGoalActionResult,
} from "./actions";
import {
  DevelopmentGoalFields,
  errorFocusId,
  FIELD_ORDER,
  fieldId,
  toFormValues,
  toPayload,
  type GoalFieldErrors,
  type GoalFormValues,
} from "./development-goal-form";
import { catalogName, competencyName, type DevelopmentGoalItem } from "./goal-format";
import { GoalSummary, StateBadges } from "./goal-summary";

// Part 3 goal window (G3-21, IMG17 layout), a right-side drawer (v2-08, .goal-drawer in globals.css):
// summary with "Anuluj cel" / "Zamknij" / "Edytuj", the form for a new or edited goal, and the
// delete / cancel / discard confirmations (in the window, not window.confirm). Display and input only: every rule is enforced again by the server, which
// refreshes the page after a change.

export type DialogTarget = { kind: "create" } | { kind: "view" | "edit" | "confirmDelete"; goalId: number };
type Mode = "view" | "edit" | "confirmDelete" | "confirmCancel" | "confirmDiscard";

const TITLE_ID = "development-goal-dialog-title";
const ERROR_ID = "development-goal-dialog-error";
const CONFIRM_NO_ID = "development-goal-dialog-no";
const REASON_ID = "development-goal-dialog-reason";

/** Asked on Escape; returns true when the body handled it (unsaved edits -> discard question). */
type CancelRequest = () => boolean;

type DialogProps = {
  target: DialogTarget | null;
  goals: readonly DevelopmentGoalItem[];
  context: DevelopmentGoalContext;
  documentId: number | null;
  canChange: boolean;
  wasSent: boolean;
  /**
   * WF-04 "validator" and HR-07 "hr" edit content only (no plan or cancel buttons); "hr" also asks
   * for the required correction reason. v2-16: "validator" also adds goals (target kind "create").
   */
  editor?: GoalEditor;
  /** v2-08: the owner's (or N+1's new goal's) save kept a draft; the list shows why. */
  onDraftSaved?: (notice: string) => void;
  onClosed: () => void;
};

type GoalPayload = ReturnType<typeof toPayload>;

/** The form label each field is named by in the "saved as a draft" notice (the dates share one). */
const NOTICE_LABEL: Readonly<
  Record<DevelopmentGoalField, "competency" | "developmentArea" | "actionTitle" | "actionDescription" | "period" | "progress">
> = {
  competencyId: "competency",
  competencyCustom: "competency",
  developmentAreaId: "developmentArea",
  actionTitle: "actionTitle",
  actionDescription: "actionDescription",
  startDate: "period",
  endDate: "period",
  progress: "progress",
};

export function DevelopmentGoalDialog({ target, onClosed, ...rest }: DialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRequestRef = useRef<CancelRequest | null>(null);
  // A goal that disappeared (deleted, refreshed from another tab) closes the window instead of
  // leaving an empty modal open.
  const activeTarget =
    target && (target.kind === "create" || rest.goals.some((goal) => goal.id === target.goalId)) ? target : null;

  // Syncs the native <dialog> (an external DOM API) with the target chosen by the list.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (activeTarget && !dialog.open) dialog.showModal();
    if (!activeTarget && dialog.open) dialog.close();
  }, [activeTarget]);

  const handleCancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    if (cancelRequestRef.current?.()) event.preventDefault();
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
      onCancel={handleCancel}
      onClose={onClosed}
      className="goal-drawer w-[min(100%,44rem)] overflow-hidden border-l border-line bg-surface p-0 text-ink shadow-card backdrop:bg-scrim backdrop:backdrop-blur-sm sm:rounded-l-3xl"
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
  const t = useTranslations("developmentGoals");
  const tCentre = useTranslations("goalCentre");
  const tCommon = useTranslations("common");
  const locale = useLocale() as Locale;
  const goal = target.kind === "create" ? null : (goals.find((candidate) => candidate.id === target.goalId) ?? null);
  const [mode, setMode] = useState<Mode>(target.kind === "create" ? "edit" : target.kind);
  const [initialValues, setInitialValues] = useState(() => toFormValues(goal));
  const [values, setValues] = useState<GoalFormValues>(initialValues);
  const [fieldErrors, setFieldErrors] = useState<GoalFieldErrors>({});
  const [actionError, setActionError] = useState<DevelopmentGoalActionErrorCode | null>(null);
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState<HrCorrectionReasonErrorCode | null>(null);
  const [isPending, startTransition] = useTransition();
  // Element to focus after the next commit in which nothing is pending (fields are disabled while a
  // save runs, and focusing a disabled control does nothing).
  const focusRequestRef = useRef<string | null>(null);

  // Compared as payloads: text typed for "own competency" and left behind by switching back to the
  // catalogue is not sent, so it is not an unsaved change either (v2-07).
  const isDirty =
    mode === "edit" &&
    (JSON.stringify(toPayload(values)) !== JSON.stringify(toPayload(initialValues)) || reason.trim() !== "");

  useEffect(() => {
    if (isPending || !focusRequestRef.current) return;
    document.getElementById(focusRequestRef.current)?.focus();
    focusRequestRef.current = null;
  });

  // Escape with unsaved edits asks inside the window (goalCentre.unsavedChanges); v2-17: on HR's
  // cancel / delete confirmation it goes back to the form.
  useEffect(() => {
    cancelRequestRef.current = () => {
      if (isHr && (mode === "confirmCancel" || mode === "confirmDelete")) {
        focusRequestRef.current = fieldId(FIELD_ORDER[0]);
        setMode("edit");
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
  }, [isDirty, isHr, mode, cancelRequestRef]);

  const switchMode = (next: Mode, focusId: string) => {
    focusRequestRef.current = focusId;
    setMode(next);
  };

  const showErrors = (errors: GoalFieldErrors, hasBanner: boolean) => {
    setFieldErrors(errors);
    const first = FIELD_ORDER.find((field) => errors[field] !== undefined);
    focusRequestRef.current = first ? errorFocusId(first, values) : hasBanner ? ERROR_ID : null;
  };

  /** `noticeName`: the goal's name for the "saved as a draft" notice (owner saves only). */
  const run = (action: () => Promise<DevelopmentGoalActionResult>, noticeName?: string) => {
    setActionError(null);
    startTransition(async () => {
      let result: DevelopmentGoalActionResult;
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
      showErrors(result.fieldErrors, true);
    });
  };

  /**
   * v2-08: the "saved as a draft" notice, from the reason the server gave (fresh limits, not the
   * page's). v2-16: N+1 cannot move a goal into the plan, so their notice says the employee can.
   */
  const draftNoticeText = (name: string, reason: GoalDraftReason<DevelopmentGoalField>): string => {
    const missing = FIELD_ORDER.filter((field) => reason.fields.includes(field));
    const labels = [...new Set(missing.map((field) => t(`fields.${NOTICE_LABEL[field]}`)))].join(", ");
    const parts = isValidator
      ? [
          t("validatorDraftSaved", { name }),
          labels ? t("validatorDraftMissingFields", { fields: labels }) : null,
          reason.isPlanFull ? t("validatorDraftPlanFull") : null,
        ]
      : [
          tCentre("savedAsDraft", { name }),
          labels ? tCentre("draftMissingFields", { fields: labels }) : null,
          reason.isPlanFull ? tCentre("draftPlanFull") : null,
        ];
    return parts.filter((part): part is string => part !== null).join(" ");
  };

  /** The name the notice uses: the competency the payload names (typed or from the catalogue). */
  const noticeNameOf = (payload: GoalPayload): string => {
    const competency = { competencyId: payload.competencyId, competencyCustom: payload.competencyCustom?.trim() || null };
    return competencyName(competency, context.competencies, locale) ?? t("noCompetency");
  };

  // v2-08: one "Zapisz i zamknij". A goal already in the plan stays there, so it is checked like the
  // plan; any other goal only needs to be a valid draft, and the server puts it into the plan when
  // every plan rule passes and the plan has room (AUTO).
  const handleSave = () => {
    if (documentId === null || isPending) return;
    const checkMode: GoalSaveMode = goal?.state === "W_PLANIE" ? "PLAN" : "DRAFT";
    const payload = toPayload(values);
    // Quick feedback with the same schema the server runs again.
    const parsed = developmentGoalSchema(checkMode, context).safeParse(payload);
    // HR-07: the reason is checked in the same pass, so both kinds of errors show at once.
    const parsedReason = isHr ? parseHrCorrectionReason(reason) : null;
    setReasonError(parsedReason && !parsedReason.ok ? parsedReason.code : null);
    if (!parsed.success) return showErrors(developmentGoalFieldErrors(parsed.error), false);
    setFieldErrors({});
    if (parsedReason && !parsedReason.ok) {
      focusRequestRef.current = REASON_ID;
      return;
    }
    run(() => {
      // HR-07 / v2-17: a correction or a new goal (AUTO like the owner), with the required reason.
      if (parsedReason?.ok) {
        const reason = parsedReason.reason;
        return goal
          ? correctDevelopmentGoalAsHrAction({ goalId: goal.id, goal: payload, reason })
          : createDevelopmentGoalAsHrAction({ documentId, mode: "AUTO", goal: payload, reason });
      }
      // WF-04: the validator's save never changes the goal's state, so it sends no mode.
      if (goal && isValidator) return updateDevelopmentGoalAsValidatorAction({ goalId: goal.id, goal: payload });
      // v2-16: N+1's new goal goes into the plan like the owner's (AUTO), applied at once (O1).
      if (isValidator) return createDevelopmentGoalAsValidatorAction({ documentId, mode: "AUTO", goal: payload });
      return goal
        ? updateDevelopmentGoalAction({ goalId: goal.id, mode: "AUTO", goal: payload })
        : createDevelopmentGoalAction({ documentId, mode: "AUTO", goal: payload });
    }, editor === "owner" || !goal ? noticeNameOf(payload) : undefined);
  };

  // Edit starts from the goal as it is now, not as it was when the window opened.
  const handleEdit = () => {
    const fresh = toFormValues(goal);
    setInitialValues(fresh);
    setValues(fresh);
    switchMode("edit", fieldId(FIELD_ORDER[0]));
  };

  const handleCancelEdit = () => {
    if (isPending) return;
    if (!goal) return requestClose();
    setValues(initialValues);
    setFieldErrors({});
    setActionError(null);
    switchMode("view", TITLE_ID);
  };

  /** v2-17: HR's cancel or delete, with the reason asked in the confirmation. */
  const confirmAsHr = (goalId: number) => {
    const parsedReason = parseHrCorrectionReason(reason);
    setReasonError(parsedReason.ok ? null : parsedReason.code);
    if (!parsedReason.ok) return document.getElementById(REASON_ID)?.focus();
    const input = { goalId, reason: parsedReason.reason };
    run(() => (mode === "confirmDelete" ? deleteDevelopmentGoalAsHrAction(input) : cancelDevelopmentGoalAsHrAction(input)));
  };

  const handleConfirm = () => {
    if (!goal || isPending) return;
    if (isHr) return confirmAsHr(goal.id);
    run(() =>
      mode === "confirmDelete"
        ? deleteDevelopmentGoalAction({ goalId: goal.id })
        : cancelDevelopmentGoalAction({ goalId: goal.id }),
    );
  };

  const handleConfirmNo = () => {
    if (isPending) return;
    // HR asks to cancel or delete from the edit view, so "Nie" goes back there.
    if (mode === "confirmDiscard" || isHr) return switchMode("edit", fieldId(FIELD_ORDER[0]));
    if (mode === "confirmDelete") return requestClose();
    switchMode("view", TITLE_ID);
  };

  const competency = goal ? competencyName(goal, context.competencies, locale) : null;
  const area = goal ? catalogName(context.developmentAreas, goal.developmentAreaId, locale) : null;
  const heading = goal ? (competency ?? t("noCompetency")) : t("newGoal");
  const errorKey: ActionErrorKey = actionError && isActionErrorKey(actionError) ? actionError : "INVALID_INPUT";
  const mayChange = canChange && documentId !== null && goal?.state !== "ANULOWANY";
  // The validator and HR only change content: no "Anuluj cel", and their saves keep the goal's state.
  const isContentOnly = editor !== "owner";
  // v2-17: HR cancels or (before the document was sent) deletes from the edit view.
  const mayHrRemove = isHr && mayChange && goal !== null;
  const hrRemoveMode: Mode = wasSent ? "confirmCancel" : "confirmDelete";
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
        <h2 id={TITLE_ID} tabIndex={-1} className="text-xl font-semibold text-balance focus:outline-none sm:text-2xl">
          {heading}
        </h2>
        {goal && <StateBadges goal={goal} />}
      </header>

      <div className="flex-1 overflow-y-auto px-6 py-5 sm:px-8">
        {mode === "edit" && (
          <DevelopmentGoalFields
            values={values}
            onChange={setValues}
            errors={fieldErrors}
            context={context}
            isPending={isPending}
          />
        )}
        {mode === "edit" && isHr && reasonField}
        {mode !== "edit" && goal && <GoalSummary goal={goal} competency={competency} area={area} locale={locale} />}
        {mode !== "view" && mode !== "edit" && <Confirmation>{confirmText[mode]}</Confirmation>}
        {isHr && (mode === "confirmCancel" || mode === "confirmDelete") && reasonField}
        {actionError && (
          <p id={ERROR_ID} role="alert" tabIndex={-1} className="mt-4 text-sm font-semibold text-danger focus:outline-none">
            {isValidator && actionError === "NOT_EDITABLE"
              ? t("actionErrors.VALIDATOR_NOT_EDITABLE")
              : t(`actionErrors.${errorKey}`)}
          </p>
        )}
      </div>

      <footer className="flex flex-wrap items-center justify-end gap-3 border-t border-line px-6 py-4 sm:px-8">
        {mode === "view" && (
          <>
            {mayChange && wasSent && !isContentOnly && (
              <ActionButton variant="danger" onClick={() => switchMode("confirmCancel", CONFIRM_NO_ID)}>
                {tCentre("cancelGoal")}
              </ActionButton>
            )}
            <ActionButton variant="secondary" onClick={requestClose}>
              {tCommon("close")}
            </ActionButton>
            {mayChange && <ActionButton onClick={handleEdit}>{tCommon("edit")}</ActionButton>}
          </>
        )}
        {mode === "edit" && (
          <>
            {mayHrRemove && (
              <div className="mr-auto">
                <ActionButton variant="danger" onClick={() => switchMode(hrRemoveMode, CONFIRM_NO_ID)} isBusy={isPending}>
                  {hrRemoveMode === "confirmDelete" ? tCentre("deleteGoal") : tCentre("cancelGoal")}
                </ActionButton>
              </div>
            )}
            <ActionButton variant="secondary" onClick={handleCancelEdit} isBusy={isPending}>
              {tCommon("cancel")}
            </ActionButton>
            <ActionButton onClick={handleSave} isBusy={isPending}>
              {isPending ? t("saving") : tCentre("saveAndClose")}
            </ActionButton>
          </>
        )}
        {mode !== "view" && mode !== "edit" && (
          <>
            <ActionButton id={CONFIRM_NO_ID} variant="secondary" onClick={handleConfirmNo} isBusy={isPending}>
              {tCommon("no")}
            </ActionButton>
            <ActionButton
              variant="danger"
              onClick={mode === "confirmDiscard" ? requestClose : handleConfirm}
              isBusy={isPending}
            >
              {confirmYes[mode]}
            </ActionButton>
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
  "INVALID_INPUT",
  "FORBIDDEN",
  "FAILED",
] as const;
type ActionErrorKey = (typeof ACTION_ERROR_KEYS)[number];

/** Field-level codes are shown under the fields; the banner then says "correct the highlighted fields". */
function isActionErrorKey(code: DevelopmentGoalActionErrorCode): code is ActionErrorKey {
  return (ACTION_ERROR_KEYS as readonly string[]).includes(code);
}

function Confirmation({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="mt-6 rounded-xl bg-notice-surface px-4 py-3 text-sm font-semibold text-notice">
      {children}
    </p>
  );
}

type ActionButtonProps = {
  children: ReactNode;
  onClick: () => void;
  /** A save is running: the button keeps focus (aria-disabled, not disabled) but does nothing. */
  isBusy?: boolean;
  variant?: "primary" | "secondary" | "danger";
  id?: string;
};

const BUTTON_CLASSES = {
  primary: "bg-(image:--am-gradient) tracking-[0.04em] text-on-brand hover:opacity-90",
  secondary: "border border-line-strong bg-surface text-ink hover:border-accent hover:text-accent",
  danger: "border border-danger/60 bg-surface text-danger hover:bg-danger hover:text-on-solid",
} as const;

function ActionButton({ children, onClick, isBusy = false, variant = "primary", id }: ActionButtonProps) {
  return (
    <button
      id={id}
      type="button"
      onClick={isBusy ? undefined : onClick}
      aria-disabled={isBusy || undefined}
      aria-busy={isBusy || undefined}
      className={`min-h-11 cursor-pointer rounded-xl px-5 font-semibold transition duration-200 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent aria-disabled:cursor-wait aria-disabled:opacity-60 motion-reduce:transition-none ${BUTTON_CLASSES[variant]}`}
    >
      {children}
    </button>
  );
}
