"use client";

import { useEffect, useRef } from "react";
import { useTranslations } from "next-intl";
import type { TeamGoalRefusal } from "@/domain/team-goal";
import type { TeamGoalRecipient } from "@/server/team";

// v2-15 "Przypisz do": who gets the team goal. One fieldset: "Zaznacz wszystkich" (tri-state), one
// row per person N+1 validates (the server re-checks the scope), then "Me too" set apart. Every row
// is a whole-width label, at least 44 px high. A refused person's reason sits on their row; the
// drawer's alert names them all.

/** Statuses in which the save also sends the plan back to the employee (team-goals.ts delivery). */
const SENT_BACK_STATUSES: ReadonlySet<string> = new Set(["DO_WALIDACJI", "ZATWIERDZONY"]);

export const RECIPIENTS_FIRST_ID = "team-goal-select-all";
const RECIPIENTS_ERROR_ID = "team-goal-recipients-error";

const ROW_CLASSES =
  "flex min-h-11 cursor-pointer items-center gap-3 rounded-xl px-3 py-2 transition-colors duration-200 hover:bg-canvas motion-reduce:transition-none has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60";
const CHECKBOX_CLASSES = "size-5 shrink-0 cursor-pointer accent-accent disabled:cursor-not-allowed";

type Props = {
  /** The signed-in N+1: their own refusal ("Me too") carries this id. */
  viewerId: number;
  recipients: readonly TeamGoalRecipient[];
  selected: ReadonlySet<number>;
  includeSelf: boolean;
  refusals: readonly TeamGoalRefusal[];
  /** "Zaznacz co najmniej jedną osobę" after a save with nobody ticked. */
  hasNoRecipientError: boolean;
  isPending: boolean;
  onChange: (selected: ReadonlySet<number>) => void;
  onIncludeSelfChange: (includeSelf: boolean) => void;
};

export function TeamGoalRecipients(props: Props) {
  const { viewerId, recipients, selected, includeSelf, refusals, hasNoRecipientError, isPending, onChange, onIncludeSelfChange } =
    props;
  const t = useTranslations("teamGoal");
  const tTeam = useTranslations("team");
  const tGlossary = useTranslations("glossary");
  const selectable = recipients.filter((recipient) => recipient.canReceive);
  const selectedCount = selectable.filter((recipient) => selected.has(recipient.employeeId)).length;
  const isAll = selectable.length > 0 && selectedCount === selectable.length;
  const isSome = selectedCount > 0 && !isAll;
  const reasonOf = new Map(refusals.map((refusal) => [refusal.employeeId, refusal.reason]));

  // `indeterminate` exists only as a DOM property, not as an attribute React can render.
  const selectAllRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = isSome;
  }, [isSome]);

  const toggle = (employeeId: number) => {
    const next = new Set(selected);
    if (next.has(employeeId)) next.delete(employeeId);
    else next.add(employeeId);
    onChange(next);
  };
  const toggleAll = () => onChange(isAll ? new Set() : new Set(selectable.map((recipient) => recipient.employeeId)));
  const selfRefusal = refusals.find((refusal) => refusal.employeeId === viewerId);

  return (
    <fieldset
      aria-describedby={hasNoRecipientError ? RECIPIENTS_ERROR_ID : undefined}
      className="mt-8 min-w-0 rounded-2xl border border-line-strong px-4 pt-2 pb-4"
    >
      <legend className="px-2 text-lg font-semibold text-ink">{t("assignTo")}</legend>
      <div className="flex flex-wrap items-baseline justify-between gap-2 px-3">
        <p className="text-sm text-ink-soft">{t("assignToHint")}</p>
        <p className="text-sm font-semibold text-ink-soft tabular-nums">{t("selectedCount", { count: selectedCount })}</p>
      </div>

      <label className={`${ROW_CLASSES} mt-2 border-b border-line font-semibold`}>
        <input
          ref={selectAllRef}
          id={RECIPIENTS_FIRST_ID}
          type="checkbox"
          checked={isAll}
          disabled={isPending || selectable.length === 0}
          onChange={toggleAll}
          className={CHECKBOX_CLASSES}
        />
        {t("selectAll")}
      </label>

      <ul className="mt-1">
        {recipients.map((recipient) => {
          const reason = reasonOf.get(recipient.employeeId);
          const statusText = recipient.status ? tGlossary(`documentStatus.${recipient.status}`) : tTeam("notStarted");
          const isSentBack = recipient.status !== null && SENT_BACK_STATUSES.has(recipient.status);
          return (
            <li key={recipient.employeeId}>
              <label className={ROW_CLASSES}>
                <input
                  type="checkbox"
                  checked={selected.has(recipient.employeeId)}
                  disabled={isPending || !recipient.canReceive}
                  onChange={() => toggle(recipient.employeeId)}
                  aria-invalid={reason ? true : undefined}
                  className={CHECKBOX_CLASSES}
                />
                <span className="min-w-0 flex-1">
                  <span className="block font-semibold break-words text-ink">{recipient.name}</span>
                  <span className="block text-sm text-ink-soft">
                    {recipient.canReceive ? statusText : tTeam("inactive")}
                    {recipient.canReceive && isSentBack && ` · ${t("sendsBack")}`}
                  </span>
                  {reason && <span className="mt-0.5 block text-sm font-semibold text-danger">{t(`refusal.${reason}`)}</span>}
                </span>
              </label>
            </li>
          );
        })}
      </ul>

      <label className={`${ROW_CLASSES} mt-2 border-t border-line pt-3`}>
        <input
          type="checkbox"
          checked={includeSelf}
          disabled={isPending}
          onChange={(event) => onIncludeSelfChange(event.target.checked)}
          aria-invalid={selfRefusal ? true : undefined}
          className={CHECKBOX_CLASSES}
        />
        <span className="min-w-0 flex-1">
          <span className="block font-semibold text-ink">{t("meToo")}</span>
          {selfRefusal && (
            <span className="mt-0.5 block text-sm font-semibold text-danger">{t(`refusal.${selfRefusal.reason}`)}</span>
          )}
        </span>
      </label>

      {hasNoRecipientError && (
        <p id={RECIPIENTS_ERROR_ID} className="mt-2 px-3 text-sm font-semibold text-danger">
          {t("noRecipient")}
        </p>
      )}
    </fieldset>
  );
}
