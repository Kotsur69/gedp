"use client";

import { useEffect, useRef, useState, useTransition, type KeyboardEvent, type RefObject, type SyntheticEvent } from "react";
import { useTranslations } from "next-intl";
import { ESCAPE_OWNER_ATTRIBUTE } from "@/components/goals/date-picker";
import { GoalActionButton } from "@/components/goals/goal-action-button";
import { ChevronLeftIcon, TeamIcon } from "@/components/shell/icons";
import type { PerformanceGoalContext } from "@/domain/performance-goal";
import type { TeamGoalRefusal } from "@/domain/team-goal";
import type { TeamGoalRecipient } from "@/server/team";
import { FIELD_ORDER, fieldId, PerformanceGoalFields } from "../performance/performance-goal-form";
import { useGoalForm } from "../performance/use-goal-form";
import { assignTeamGoalAction, type TeamGoalActionErrorCode } from "./actions";
import { RECIPIENTS_FIRST_ID, TeamGoalRecipients } from "./team-goal-recipients";

// v2-15 "Nowy cel zespołowy" on the team view: the Part 2 goal form in the same right-side drawer
// (v2-08, .goal-drawer) plus "Przypisz do". A team goal goes straight into the plans, so the form is
// checked like "Dodaj do planu"; the plan weight total is left out (it differs per person and may go
// over 100%, D7). Display and input only: the server re-checks scope, cycle, limits and every field.

const TITLE_ID = "team-goal-dialog-title";
const ERROR_ID = "team-goal-dialog-error";
const CONFIRM_NO_ID = "team-goal-dialog-no";
/** The drawer closes and focus returns to its button first; the notice follows, so it is read after it. */
const NOTICE_DELAY_MS = 150;

type CancelRequest = () => boolean;

type Props = {
  cycleId: number;
  /** The signed-in N+1 ("Me too" refusals carry this id). */
  viewerId: number;
  context: PerformanceGoalContext;
  recipients: readonly TeamGoalRecipient[];
};

export function NewTeamGoal(props: Props) {
  const t = useTranslations("teamGoal");
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRequestRef = useRef<CancelRequest | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Syncs the native <dialog> (an external DOM API) with the open state.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isOpen && !dialog.open) {
      dialog.showModal();
      dialog.querySelector<HTMLElement>("[data-initial-focus]")?.focus();
    }
    if (!isOpen && dialog.open) dialog.close();
  }, [isOpen]);

  const open = () => {
    setNotice(null);
    setIsOpen(true);
  };
  // Escape asks the body first (unsaved changes, a save in flight); popups stop their own.
  const handleKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    if (!cancelRequestRef.current?.()) dialogRef.current?.close();
  };
  const handleCancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    const isInPopup = document.activeElement?.closest(`[${ESCAPE_OWNER_ATTRIBUTE}]`);
    if (isInPopup || cancelRequestRef.current?.()) event.preventDefault();
  };

  return (
    <>
      <button
        type="button"
        onClick={open}
        aria-haspopup="dialog"
        className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl bg-(image:--am-gradient) px-5 font-semibold tracking-[0.04em] text-on-brand shadow-card transition duration-200 hover:opacity-90 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent active:scale-[0.98] motion-reduce:transition-none"
      >
        <TeamIcon className="size-5" />
        {t("newTeamGoal")}
      </button>
      {/* Always rendered, so screen readers announce the new text. */}
      <p role="status" className={notice ? "mt-3 rounded-xl bg-accent/10 px-4 py-3 text-sm font-semibold text-accent" : "sr-only"}>
        {notice}
      </p>
      <dialog
        ref={dialogRef}
        aria-labelledby={TITLE_ID}
        onKeyDown={handleKeyDown}
        onCancel={handleCancel}
        onClose={() => setIsOpen(false)}
        className="goal-drawer w-[min(100%,52rem)] overflow-hidden border-l border-line bg-surface p-0 text-ink shadow-card backdrop:bg-scrim backdrop:backdrop-blur-sm sm:rounded-l-3xl"
      >
        {/* Unmounted on close, so every opening starts from an empty form. */}
        {isOpen && (
          <TeamGoalBody
            {...props}
            cancelRequestRef={cancelRequestRef}
            requestClose={() => dialogRef.current?.close()}
            onAssigned={(count) => window.setTimeout(() => setNotice(t("assigned", { count })), NOTICE_DELAY_MS)}
          />
        )}
      </dialog>
    </>
  );
}

type BodyProps = Props & {
  cancelRequestRef: RefObject<CancelRequest | null>;
  requestClose: () => void;
  onAssigned: (count: number) => void;
};

function TeamGoalBody({ cycleId, viewerId, context, recipients, cancelRequestRef, requestClose, onAssigned }: BodyProps) {
  const t = useTranslations("teamGoal");
  const tPerformance = useTranslations("performanceGoals");
  const tCentre = useTranslations("goalCentre");
  const form = useGoalForm(null, [], context);
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [includeSelf, setIncludeSelf] = useState(false);
  const [isConfirmingDiscard, setIsConfirmingDiscard] = useState(false);
  const [hasNoRecipientError, setHasNoRecipientError] = useState(false);
  const [refusals, setRefusals] = useState<readonly TeamGoalRefusal[]>([]);
  const [actionError, setActionError] = useState<TeamGoalActionErrorCode | null>(null);
  const [isPending, startTransition] = useTransition();
  const focusRequestRef = useRef<string | null>(null);
  // Only people who can still receive it: a refresh may have made a ticked person inactive.
  const recipientIds = recipients
    .filter((recipient) => recipient.canReceive && selected.has(recipient.employeeId))
    .map((recipient) => recipient.employeeId);
  const isDirty = form.isDirty || recipientIds.length > 0 || includeSelf;

  // Focus moves only once nothing is pending (a disabled control cannot take it).
  useEffect(() => {
    if (isPending || !focusRequestRef.current) return;
    document.getElementById(focusRequestRef.current)?.focus();
    focusRequestRef.current = null;
  });

  const askToDiscard = () => {
    focusRequestRef.current = CONFIRM_NO_ID;
    setIsConfirmingDiscard(true);
  };
  const keepEditing = () => {
    focusRequestRef.current = fieldId(FIELD_ORDER[0]);
    setIsConfirmingDiscard(false);
  };

  // Escape: never while a save runs (its result must be shown); unsaved edits ask first.
  useEffect(() => {
    cancelRequestRef.current = () => {
      if (isPending) return true;
      if (isConfirmingDiscard) {
        keepEditing();
        return true;
      }
      if (!isDirty) return false;
      askToDiscard();
      return true;
    };
    return () => {
      cancelRequestRef.current = null;
    };
  });

  // Unticking a refused person (or "Me too") clears their reason: the next save may pass.
  const changeSelected = (next: ReadonlySet<number>) => {
    setSelected(next);
    setHasNoRecipientError(false);
    setRefusals((previous) => previous.filter((refusal) => refusal.employeeId === viewerId || next.has(refusal.employeeId)));
  };
  const changeIncludeSelf = (next: boolean) => {
    setIncludeSelf(next);
    if (!next) setRefusals((previous) => previous.filter((refusal) => refusal.employeeId !== viewerId));
  };

  const handleSave = () => {
    if (isPending) return;
    const firstInvalid = form.checkSave("PLAN");
    const hasNobody = recipientIds.length === 0;
    setHasNoRecipientError(hasNobody);
    if (firstInvalid || hasNobody) {
      document.getElementById(firstInvalid ? fieldId(firstInvalid) : RECIPIENTS_FIRST_ID)?.focus();
      return;
    }
    const input = { cycleId, recipientIds, includeSelf, goal: form.payload };
    setActionError(null);
    startTransition(async () => {
      try {
        const result = await assignTeamGoalAction(input);
        if (result.ok) {
          requestClose();
          onAssigned(result.count);
          return;
        }
        setActionError(result.code);
        setRefusals(result.refusals);
        const first = form.showServerErrors(result.fieldErrors);
        focusRequestRef.current = first ? fieldId(first) : ERROR_ID;
      } catch {
        // Network failure or a server error outside the action's own handling: show it inline.
        setActionError("FAILED");
        focusRequestRef.current = ERROR_ID;
      }
    });
  };

  const handleClose = () => {
    if (isPending) return;
    if (isDirty) askToDiscard();
    else requestClose();
  };

  const nameOf = (employeeId: number) =>
    employeeId === viewerId ? t("you") : (recipients.find((r) => r.employeeId === employeeId)?.name ?? String(employeeId));

  return (
    <div className="flex h-full flex-col">
      <header className="border-b border-line px-6 pt-6 pb-4 sm:px-8">
        <p className="text-xs font-semibold tracking-wider text-accent uppercase">{tPerformance("sectionTitle")}</p>
        <h2 id={TITLE_ID} className="mt-1 flex items-center gap-2 text-xl font-semibold text-balance sm:text-2xl">
          <TeamIcon className="size-6 shrink-0 text-accent" />
          {t("newTeamGoal")}
        </h2>
        <p className="mt-2 max-w-2xl text-sm text-ink-soft">{t("intro")}</p>
      </header>

      <div className="flex-1 overflow-y-auto px-6 py-6 sm:px-8">
        <PerformanceGoalFields
          values={form.values}
          onChange={form.change}
          onBlurField={form.touch}
          errors={form.errors}
          context={context}
          planWeight={null}
          isPending={isPending}
        />
        <TeamGoalRecipients
          viewerId={viewerId}
          recipients={recipients}
          selected={selected}
          includeSelf={includeSelf}
          refusals={refusals}
          hasNoRecipientError={hasNoRecipientError}
          isPending={isPending}
          onChange={changeSelected}
          onIncludeSelfChange={changeIncludeSelf}
        />
        {isConfirmingDiscard && (
          <p role="alert" className="mt-6 rounded-xl bg-notice-surface px-4 py-3 text-sm font-semibold text-notice">
            {tCentre("unsavedChanges")}
          </p>
        )}
        {actionError && <SaveError code={actionError} refusals={refusals} nameOf={nameOf} />}
      </div>

      <DrawerFooter
        isConfirmingDiscard={isConfirmingDiscard}
        isPending={isPending}
        onSave={handleSave}
        onClose={handleClose}
        onKeepEditing={keepEditing}
        onDiscard={requestClose}
      />
    </div>
  );
}

type SaveErrorProps = {
  code: TeamGoalActionErrorCode;
  refusals: readonly TeamGoalRefusal[];
  nameOf: (employeeId: number) => string;
};

/** The refused save: every refused person with the reason, or what else went wrong. */
function SaveError({ code, refusals, nameOf }: SaveErrorProps) {
  const t = useTranslations("teamGoal");
  return (
    <div id={ERROR_ID} role="alert" tabIndex={-1} className="mt-4 text-sm font-semibold text-danger focus:outline-none">
      {code === "RECIPIENTS_REFUSED" ? (
        <>
          <p>{t("refusedTitle")}</p>
          <ul className="mt-1 list-disc pl-5">
            {refusals.map((refusal) => (
              <li key={refusal.employeeId}>
                {nameOf(refusal.employeeId)}: {t(`refusal.${refusal.reason}`)}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p>{t(`errors.${code}`)}</p>
      )}
    </div>
  );
}

type FooterProps = {
  isConfirmingDiscard: boolean;
  isPending: boolean;
  onSave: () => void;
  onClose: () => void;
  onKeepEditing: () => void;
  onDiscard: () => void;
};

/** "Zamknij" / "Przypisz cel", or the discard question's "Nie" / "Tak" (both idle while a save runs). */
function DrawerFooter({ isConfirmingDiscard, isPending, onSave, onClose, onKeepEditing, onDiscard }: FooterProps) {
  const t = useTranslations("teamGoal");
  const tCommon = useTranslations("common");
  return (
    <footer className="flex flex-wrap items-center justify-end gap-3 border-t border-line px-6 py-4 sm:px-8">
      {isConfirmingDiscard ? (
        <>
          <GoalActionButton id={CONFIRM_NO_ID} variant="secondary" onClick={onKeepEditing} isBusy={isPending}>
            {tCommon("no")}
          </GoalActionButton>
          <GoalActionButton variant="danger" onClick={onDiscard} isBusy={isPending}>
            {tCommon("yes")}
          </GoalActionButton>
        </>
      ) : (
        <>
          <GoalActionButton variant="secondary" onClick={onClose} isBusy={isPending}>
            <ChevronLeftIcon className="size-4" />
            {tCommon("close")}
          </GoalActionButton>
          <GoalActionButton onClick={onSave} isBusy={isPending}>
            {isPending ? t("saving") : t("save")}
          </GoalActionButton>
        </>
      )}
    </footer>
  );
}
