"use client";

import { useEffect, useId, useRef, useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { CorrectionReasonField } from "@/components/goals/correction-reason-field";
import { GoalActionButton } from "@/components/goals/goal-action-button";
import { describedControl, GOAL_CONTROL_CLASSES, GoalField } from "@/components/goals/goal-field";
import { isHrCorrectionReasonErrorCode, parseHrCorrectionReason, type HrCorrectionReasonErrorCode } from "@/domain/hr-correction";
import {
  isRatingCommentRequired,
  parseRating,
  RATING_COMMENT_MAX_LENGTH,
  RATING_VALUES,
  type RatingData,
  type RatingField,
  type RatingFieldIssue,
  type RatingScale,
  type RatingValue,
} from "@/domain/rating";
import { correctRatingAction, saveRatingAction, type RatingActionErrorCode } from "./rating-actions";
import { RatingScaleLegend } from "./rating-scale-legend";

// v2-19 rating window (M8): two fieldsets (rating + comment), the "Brak oceny" switch that disables
// both, the "Skala ocen" legend and "Zapisz". N+1 opens it from the team list and the review page;
// HR from the HR panel (editor "hr": the required reason, HR-07). Display and input only: the form
// pre-checks with the shared schema (src/domain/rating.ts), the server checks everything again and
// refreshes the page after the save.

export type RatingEditor = "validator" | "hr";

type RatingDialogProps = {
  documentId: number;
  employeeName: string;
  /** The saved rating; null = not rated yet. */
  rating: RatingData | null;
  editor?: RatingEditor;
};

export function RatingDialog({ documentId, employeeName, rating, editor = "validator" }: RatingDialogProps) {
  const t = useTranslations("rating");
  const dialogRef = useRef<HTMLDialogElement>(null);
  const pendingRef = useRef(false);
  // Set by the form's own close (after a save): the close event fires while the transition is still
  // pending, so pendingRef alone would reopen a window the form just closed (as in ack-correction).
  const isCloseRequestedRef = useRef(false);
  const [isOpen, setIsOpen] = useState(false);
  const titleId = useId();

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

  const label = editor === "hr" ? t("hrCorrect") : t(rating ? "change" : "rate");
  return (
    <>
      <button
        type="button"
        onClick={() => setIsOpen(true)}
        aria-haspopup="dialog"
        aria-label={`${label}: ${employeeName}`}
        className="inline-flex min-h-11 cursor-pointer items-center rounded-xl border border-line-strong bg-surface px-4 text-sm font-semibold whitespace-nowrap text-ink transition-colors duration-200 hover:border-accent hover:text-accent focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent motion-reduce:transition-none"
      >
        {label}
      </button>
      <dialog
        ref={dialogRef}
        aria-labelledby={titleId}
        // Escape must not close the window while a save is running: its result would be lost.
        onCancel={(event) => pendingRef.current && event.preventDefault()}
        onClose={handleClose}
        className="m-auto max-h-[92dvh] w-[min(100%-2rem,56rem)] overflow-hidden rounded-3xl border border-line bg-surface p-0 text-ink shadow-card backdrop:bg-scrim backdrop:backdrop-blur-sm"
      >
        {isOpen && (
          <RatingForm
            documentId={documentId}
            employeeName={employeeName}
            rating={rating}
            editor={editor}
            titleId={titleId}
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

type FormState = {
  performanceRating: string;
  performanceComment: string;
  potentialRating: string;
  potentialComment: string;
  noRating: boolean;
};

const initialState = (rating: RatingData | null): FormState => ({
  performanceRating: rating?.performanceRating?.toString() ?? "",
  performanceComment: rating?.performanceComment ?? "",
  potentialRating: rating?.potentialRating?.toString() ?? "",
  potentialComment: rating?.potentialComment ?? "",
  noRating: rating?.noRating ?? false,
});

const toValue = (raw: string): RatingValue | null => {
  const value = Number(raw);
  return raw !== "" && (RATING_VALUES as readonly number[]).includes(value) ? (value as RatingValue) : null;
};

/** The payload the actions take (strings become numbers or null; the server trims the comments). */
const toPayload = (state: FormState) => ({
  performanceRating: toValue(state.performanceRating),
  performanceComment: state.performanceComment === "" ? null : state.performanceComment,
  potentialRating: toValue(state.potentialRating),
  potentialComment: state.potentialComment === "" ? null : state.potentialComment,
  noRating: state.noRating,
});

const FIELD_ORDER = ["performanceRating", "performanceComment", "potentialRating", "potentialComment"] as const;

/** Codes rating.errors translates; anything else reads as INVALID_INPUT. */
const ERROR_CODES = [
  "INVALID_INPUT",
  "EMPTY",
  "COMMENT_REQUIRED",
  "COMMENT_WITHOUT_RATING",
  "COMMENT_TOO_LONG",
  "CYCLE_NOT_OPEN",
  "FORBIDDEN",
  "FAILED",
] as const;
type ErrorKey = (typeof ERROR_CODES)[number];
const errorKey = (code: string): ErrorKey => (ERROR_CODES as readonly string[]).includes(code) ? (code as ErrorKey) : "INVALID_INPUT";

type FieldErrors = Partial<Record<RatingField, ErrorKey>>;

type RatingFormProps = Required<Omit<RatingDialogProps, "rating">> & {
  rating: RatingData | null;
  titleId: string;
  pendingRef: { current: boolean };
  requestClose: () => void;
};

function RatingForm({ documentId, employeeName, rating, editor, titleId, pendingRef, requestClose }: RatingFormProps) {
  const t = useTranslations("rating");
  const tCommon = useTranslations("common");
  const baseId = useId();
  const ids = {
    performanceRating: `${baseId}-performance`,
    performanceComment: `${baseId}-performance-comment`,
    potentialRating: `${baseId}-potential`,
    potentialComment: `${baseId}-potential-comment`,
    reason: `${baseId}-reason`,
    error: `${baseId}-error`,
    scale: `${baseId}-scale`,
    noRating: `${baseId}-no-rating`,
  };
  const [state, setState] = useState<FormState>(() => initialState(rating));
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<ErrorKey | null>(null);
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState<HrCorrectionReasonErrorCode | null>(null);
  const [isScaleOpen, setIsScaleOpen] = useState(false);
  const [isPending, startTransition] = useTransition();
  const focusRequestRef = useRef<string | null>(null);

  // Focus after the commit in which nothing is pending (disabled controls cannot take focus).
  useEffect(() => {
    pendingRef.current = isPending;
    if (isPending || !focusRequestRef.current) return;
    document.getElementById(focusRequestRef.current)?.focus();
    focusRequestRef.current = null;
  });

  const update = (patch: Partial<FormState>) => setState((current) => ({ ...current, ...patch }));

  /** Shows the errors; focus goes to the first invalid field, else to the form message. */
  const showErrors = (issues: readonly RatingFieldIssue[], code: RatingActionErrorCode | null) => {
    const errors: FieldErrors = {};
    for (const issue of issues) if (issue.field !== null) errors[issue.field] ??= errorKey(issue.code);
    const formCode = code ?? issues.find((issue) => issue.field === null)?.code ?? null;
    const firstField = FIELD_ORDER.find((field) => errors[field] !== undefined);
    setFieldErrors(errors);
    setFormError(firstField === undefined && formCode !== null ? errorKey(formCode) : null);
    focusRequestRef.current = firstField ? ids[firstField] : ids.error;
  };

  const handleSave = () => {
    if (isPending) return;
    const payload = toPayload(state);
    const checked = parseRating(payload);
    const parsedReason = editor === "hr" ? parseHrCorrectionReason(reason) : null;
    setReasonError(parsedReason && !parsedReason.ok ? parsedReason.code : null);
    if (!checked.ok) return showErrors(checked.issues, null);
    setFieldErrors({});
    setFormError(null);
    if (parsedReason && !parsedReason.ok) {
      focusRequestRef.current = ids.reason;
      return;
    }

    startTransition(async () => {
      try {
        const input = { documentId, ...payload };
        const result =
          parsedReason?.ok === true
            ? await correctRatingAction({ ...input, reason: parsedReason.reason })
            : await saveRatingAction(input);
        if (result.ok) return requestClose();
        if (isHrCorrectionReasonErrorCode(result.code)) {
          setReasonError(result.code);
          focusRequestRef.current = ids.reason;
          return;
        }
        showErrors(result.issues, result.code);
      } catch {
        // Network failure or a server error outside the action's own handling.
        showErrors([], "FAILED");
      }
    });
  };

  const errorText = (key: ErrorKey | undefined): string | null =>
    key === undefined ? null : t(`errors.${key}`, { max: RATING_COMMENT_MAX_LENGTH });

  return (
    <div className="flex max-h-[92dvh] flex-col">
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-line px-6 pt-6 pb-4 sm:px-8">
        <div className="min-w-0">
          <p className="text-xs font-semibold tracking-wider text-accent uppercase">
            {editor === "hr" ? t("hrTitle") : employeeName}
          </p>
          <h2 id={titleId} className="mt-1 text-xl font-semibold text-balance sm:text-2xl">
            {t("title")}
          </h2>
          <p className="mt-1 max-w-prose text-sm text-ink-soft">{editor === "hr" ? employeeName : t("intro")}</p>
        </div>
        <button
          type="button"
          aria-expanded={isScaleOpen}
          aria-controls={ids.scale}
          onClick={() => setIsScaleOpen((open) => !open)}
          className="inline-flex min-h-11 cursor-pointer items-center rounded-xl border border-line-strong bg-canvas px-4 text-sm font-semibold text-ink transition-colors duration-200 hover:border-accent hover:text-accent focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent aria-expanded:border-accent aria-expanded:text-accent motion-reduce:transition-none"
        >
          {t("scaleButton")}
        </button>
      </header>

      <div className="overflow-y-auto px-6 py-5 sm:px-8">
        <div id={ids.scale} hidden={!isScaleOpen} className="mb-5">
          {isScaleOpen && <RatingScaleLegend />}
        </div>

        <fieldset disabled={isPending || state.noRating} className="flex flex-col gap-4 disabled:opacity-60">
          {(["performance", "potential"] as const).map((scale) => (
            <ScaleFieldset
              key={scale}
              scale={scale}
              ratingId={ids[`${scale}Rating`]}
              commentId={ids[`${scale}Comment`]}
              rating={state[`${scale}Rating`]}
              comment={state[`${scale}Comment`]}
              ratingError={errorText(fieldErrors[`${scale}Rating`])}
              commentError={errorText(fieldErrors[`${scale}Comment`])}
              onRating={(value) => update(scale === "performance" ? { performanceRating: value } : { potentialRating: value })}
              onComment={(value) => update(scale === "performance" ? { performanceComment: value } : { potentialComment: value })}
            />
          ))}
        </fieldset>

        <NoRatingSwitch id={ids.noRating} isOn={state.noRating} isPending={isPending} onToggle={() => update({ noRating: !state.noRating })} />

        {editor === "hr" && (
          <CorrectionReasonField id={ids.reason} value={reason} onChange={setReason} error={reasonError} isPending={isPending} />
        )}
        <p id={ids.error} role="alert" tabIndex={-1} className="mt-4 text-sm font-semibold text-danger empty:hidden focus:outline-none">
          {errorText(formError ?? undefined)}
        </p>
      </div>

      <footer className="flex flex-wrap items-center justify-end gap-3 border-t border-line px-6 py-4 sm:px-8">
        <GoalActionButton variant="secondary" onClick={() => !isPending && requestClose()} isBusy={isPending}>
          {tCommon("cancel")}
        </GoalActionButton>
        <GoalActionButton onClick={handleSave} isBusy={isPending}>
          {isPending ? t("saving") : t("save")}
        </GoalActionButton>
      </footer>
    </div>
  );
}

type ScaleFieldsetProps = {
  scale: RatingScale;
  ratingId: string;
  commentId: string;
  rating: string;
  comment: string;
  ratingError: string | null;
  commentError: string | null;
  onRating: (value: string) => void;
  onComment: (value: string) => void;
};

function ScaleFieldset(props: ScaleFieldsetProps) {
  const { scale, ratingId, commentId, rating, comment, ratingError, commentError } = props;
  const t = useTranslations("rating");
  const isRequired = isRatingCommentRequired(scale, toValue(rating));
  const commentHint = `${t(isRequired ? "commentRequired" : "commentOptional")} · ${t("commentHint", {
    count: comment.trim().length,
    max: RATING_COMMENT_MAX_LENGTH,
  })}`;
  return (
    <fieldset className="rounded-2xl border border-line-strong px-4 pt-2 pb-4 sm:px-5">
      <legend className="px-2 text-sm font-semibold text-ink-soft">{t(`${scale}.legend`)}</legend>
      <div className="grid gap-4 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <GoalField id={ratingId} label={t(`${scale}.select`)} hint="" error={ratingError}>
          <select
            {...describedControl(ratingId, ratingError !== null)}
            value={rating}
            onChange={(event) => props.onRating(event.target.value)}
            className={GOAL_CONTROL_CLASSES}
          >
            <option value="">{t("choose")}</option>
            {RATING_VALUES.map((value) => (
              <option key={value} value={String(value)}>
                {t("option", { value, label: t(`scales.${scale}.${value}.label`) })}
              </option>
            ))}
          </select>
        </GoalField>
        <GoalField id={commentId} label={t(`${scale}.comment`)} hint={commentHint} error={commentError}>
          <textarea
            {...describedControl(commentId, commentError !== null)}
            value={comment}
            onChange={(event) => props.onComment(event.target.value)}
            rows={3}
            aria-required={isRequired || undefined}
            // One over the limit, so the form can say "too long" instead of the browser cutting silently.
            maxLength={RATING_COMMENT_MAX_LENGTH + 1}
            className={`${GOAL_CONTROL_CLASSES} resize-y`}
          />
        </GoalField>
      </div>
    </fieldset>
  );
}

type NoRatingSwitchProps = { id: string; isOn: boolean; isPending: boolean; onToggle: () => void };

/** "Brak oceny  Nie [o-] Tak" (M8): a switch, not a checkbox, because it acts on the form at once. */
function NoRatingSwitch({ id, isOn, isPending, onToggle }: NoRatingSwitchProps) {
  const t = useTranslations("rating");
  const tCommon = useTranslations("common");
  return (
    <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2">
      <span id={`${id}-label`} className="text-sm font-semibold text-ink">
        {t("noRating")}
      </span>
      <span className="inline-flex items-center gap-2 text-sm text-ink-soft">
        <span aria-hidden="true">{tCommon("no")}</span>
        <button
          id={id}
          type="button"
          role="switch"
          aria-checked={isOn}
          aria-labelledby={`${id}-label`}
          aria-describedby={`${id}-hint`}
          disabled={isPending}
          onClick={onToggle}
          className="relative inline-flex h-7 w-12 shrink-0 cursor-pointer items-center rounded-full border border-line-strong bg-line transition-colors duration-200 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent aria-checked:border-transparent aria-checked:bg-accent disabled:cursor-wait motion-reduce:transition-none"
        >
          <span
            aria-hidden="true"
            className={`block size-5 rounded-full bg-surface shadow transition-transform duration-200 motion-reduce:transition-none ${
              isOn ? "translate-x-6" : "translate-x-1"
            }`}
          />
        </button>
        <span aria-hidden="true">{tCommon("yes")}</span>
      </span>
      <span id={`${id}-hint`} className="w-full text-sm text-ink-soft">
        {t("noRatingHint")}
      </span>
    </div>
  );
}
