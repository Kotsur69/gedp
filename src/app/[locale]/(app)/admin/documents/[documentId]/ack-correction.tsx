"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { CorrectionReasonField } from "@/components/goals/correction-reason-field";
import { GoalActionButton } from "@/components/goals/goal-action-button";
import {
  isHrCorrectionReasonErrorCode,
  parseHrCorrectionReason,
  type HrCorrectionReasonErrorCode,
} from "@/domain/hr-correction";
import { setGroupGoalAcknowledgementAction, type BhpCorrectionErrorCode } from "./actions";

// v2-17, Part 1: HR sets or removes the acknowledgement of a Leadership / Company values goal. A
// button on the review row opens a confirmation with the required reason. Display and input only:
// the server checks HR, the goal type and the reason again and refreshes the page after the save.

const TITLE_ID = "ack-correction-title";
const REASON_ID = "ack-correction-reason";
const ERROR_ID = "ack-correction-error";

type AckCorrectionProps = {
  documentId: number;
  templateId: number;
  /** The goal's name as the row shows it ("Przywództwo"...). */
  goalName: string;
  isAcknowledged: boolean;
};

export function AckCorrection({ documentId, templateId, goalName, isAcknowledged }: AckCorrectionProps) {
  const t = useTranslations("hrCorrection");
  const dialogRef = useRef<HTMLDialogElement>(null);
  const pendingRef = useRef(false);
  // Set by the form's own close (after a save): the close event fires while the transition is still
  // pending, so pendingRef alone would reopen a window the form just closed (as in bhp-correction).
  const isCloseRequestedRef = useRef(false);
  const [isOpen, setIsOpen] = useState(false);

  const handleClose = () => {
    const isRequested = isCloseRequestedRef.current;
    isCloseRequestedRef.current = false;
    // Any other close while a save runs (a repeated Escape): reopen, the result would be lost.
    if (!isRequested && pendingRef.current) return dialogRef.current?.showModal();
    setIsOpen(false);
  };

  // Syncs the native <dialog> (an external DOM API) with the open state.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isOpen && !dialog.open) dialog.showModal();
    if (!isOpen && dialog.open) dialog.close();
  }, [isOpen]);

  const label = t(isAcknowledged ? "removeAcknowledgement" : "setAcknowledgement");
  return (
    <>
      <button
        type="button"
        onClick={() => setIsOpen(true)}
        aria-haspopup="dialog"
        aria-label={`${label}: ${goalName}`}
        className="inline-flex min-h-11 cursor-pointer items-center rounded-xl border border-line-strong bg-surface px-3 text-sm font-semibold text-ink transition-colors duration-200 hover:border-accent hover:text-accent focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent motion-reduce:transition-none"
      >
        {label}
      </button>
      <dialog
        ref={dialogRef}
        aria-labelledby={TITLE_ID}
        // Escape must not close the window while a save is running: its result would be lost.
        onCancel={(event) => pendingRef.current && event.preventDefault()}
        onClose={handleClose}
        className="m-auto max-h-[92dvh] w-[min(100%-2rem,36rem)] overflow-hidden rounded-3xl border border-line bg-surface p-0 text-ink shadow-card backdrop:bg-scrim backdrop:backdrop-blur-sm"
      >
        {isOpen && (
          <AckForm
            documentId={documentId}
            templateId={templateId}
            goalName={goalName}
            isAcknowledged={isAcknowledged}
            pendingRef={pendingRef}
            requestClose={() => {
              const dialog = dialogRef.current;
              // Already closed (e.g. a forced Escape): no close event will come to consume the flag.
              if (!dialog?.open) return;
              isCloseRequestedRef.current = true;
              dialog.close();
            }}
          />
        )}
      </dialog>
    </>
  );
}

type AckFormProps = AckCorrectionProps & {
  pendingRef: { current: boolean };
  requestClose: () => void;
};

function AckForm({ documentId, templateId, goalName, isAcknowledged, pendingRef, requestClose }: AckFormProps) {
  const t = useTranslations("hrCorrection");
  const tCommon = useTranslations("common");
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState<HrCorrectionReasonErrorCode | null>(null);
  const [error, setError] = useState<BhpCorrectionErrorCode | null>(null);
  const [isPending, startTransition] = useTransition();
  const focusRequestRef = useRef<string | null>(null);

  // Focus after the commit in which nothing is pending (disabled controls cannot take focus).
  useEffect(() => {
    pendingRef.current = isPending;
    if (isPending || !focusRequestRef.current) return;
    document.getElementById(focusRequestRef.current)?.focus();
    focusRequestRef.current = null;
  });

  const showResultError = (code: BhpCorrectionErrorCode) => {
    if (isHrCorrectionReasonErrorCode(code)) {
      setReasonError(code);
      focusRequestRef.current = REASON_ID;
      return;
    }
    setError(code);
    focusRequestRef.current = ERROR_ID;
  };

  const handleConfirm = () => {
    if (isPending) return;
    const parsedReason = parseHrCorrectionReason(reason);
    setReasonError(parsedReason.ok ? null : parsedReason.code);
    setError(null);
    if (!parsedReason.ok) return document.getElementById(REASON_ID)?.focus();

    startTransition(async () => {
      try {
        const result = await setGroupGoalAcknowledgementAction({
          documentId,
          templateId,
          acknowledged: !isAcknowledged,
          reason: parsedReason.reason,
        });
        if (result.ok) return requestClose();
        showResultError(result.code);
      } catch {
        // Network failure or a server error outside the action's own handling.
        showResultError("FAILED");
      }
    });
  };

  const errorKey = error === "FORBIDDEN" || error === "FAILED" ? error : "INVALID_INPUT";
  return (
    <div className="flex max-h-[92dvh] flex-col">
      <header className="border-b border-line px-6 pt-6 pb-4 sm:px-8">
        <p className="text-xs font-semibold tracking-wider text-accent uppercase">{t("modeBadge")}</p>
        <h2 id={TITLE_ID} className="mt-1 text-xl font-semibold text-balance sm:text-2xl">
          {t(isAcknowledged ? "ackRemoveTitle" : "ackSetTitle")}
        </h2>
      </header>

      <div className="overflow-y-auto px-6 py-5 sm:px-8">
        <p className="rounded-xl bg-notice-surface px-4 py-3 text-sm font-semibold text-notice">
          {t(isAcknowledged ? "ackRemoveText" : "ackSetText", { goal: goalName })}
        </p>
        <CorrectionReasonField id={REASON_ID} value={reason} onChange={setReason} error={reasonError} isPending={isPending} />
        {error && (
          <p id={ERROR_ID} role="alert" tabIndex={-1} className="mt-4 text-sm font-semibold text-danger focus:outline-none">
            {t(`bhpErrors.${errorKey}`)}
          </p>
        )}
      </div>

      <footer className="flex flex-wrap items-center justify-end gap-3 border-t border-line px-6 py-4 sm:px-8">
        <GoalActionButton variant="secondary" onClick={() => !isPending && requestClose()} isBusy={isPending}>
          {tCommon("cancel")}
        </GoalActionButton>
        <GoalActionButton variant={isAcknowledged ? "danger" : "primary"} onClick={handleConfirm} isBusy={isPending}>
          {isPending ? t("saving") : t(isAcknowledged ? "confirmRemove" : "confirmSet")}
        </GoalActionButton>
      </footer>
    </div>
  );
}
