"use client";

import { useEffect, useId, useRef, useState, useTransition, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { describedControl, GOAL_CONTROL_CLASSES, GoalField } from "@/components/goals/goal-field";
import {
  CV_FIELD_SPECS,
  CV_LANGUAGE_LEVELS,
  CV_LONG_TEXT_MAX_LENGTH,
  CV_SHORT_TEXT_MAX_LENGTH,
  CV_TEAM_SIZE_MAX,
  CV_YEAR_MAX,
  CV_YEAR_MIN,
  parseCvEntry,
  type CvEntryValues,
  type CvFieldIssue,
  type CvFieldSpec,
  type CvSection,
} from "@/domain/cv";
import { saveCvEntryAction, type CvActionErrorCode } from "./actions";
import { settle, toFormState, toPayload, useCvErrorText, useFieldLabel, type CvFormState } from "./cv-form-state";

// One CV entry, added or edited in place inside its section (v2-21). Fields come from the section's
// spec (src/domain/cv.ts); the form pre-checks with the same schema the server parses, shows each
// issue under its field and moves focus to the first invalid one (WCAG 3.3.1). Enter submits.
// Fields stay enabled while saving (a disabled field drops keyboard focus); submit is guarded instead.

type CvEntryFormProps = {
  section: CvSection;
  /** null = a new entry. */
  entryId: number | null;
  initial: CvEntryValues | null;
  /** Accessible name of the form ("Nowy wpis: Języki" / "Edycja wpisu: Polski"). */
  label: string;
  /** After a successful save; `changed` false = nothing was different. */
  onSaved: (changed: boolean) => void;
  onCancel: () => void;
};

export const PRIMARY_BUTTON =
  "inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-xl bg-(image:--am-gradient) px-5 font-semibold tracking-[0.04em] text-on-brand transition duration-200 hover:opacity-90 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent motion-reduce:transition-none aria-busy:cursor-wait aria-busy:opacity-60";
export const SECONDARY_BUTTON =
  "inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-xl border border-line-strong bg-surface px-5 font-semibold text-ink transition duration-200 hover:border-accent hover:text-accent focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-wait disabled:opacity-60 motion-reduce:transition-none";

export function CvEntryForm({ section, entryId, initial, label, onSaved, onCancel }: CvEntryFormProps) {
  const t = useTranslations("cv");
  const errorText = useCvErrorText();
  const fieldLabel = useFieldLabel();
  const baseId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const [state, setState] = useState<CvFormState>(() => toFormState(section, initial));
  const [issues, setIssues] = useState<readonly CvFieldIssue[]>([]);
  const [formError, setFormError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const fieldId = (name: string): string => `${baseId}-${name}`;

  // The form opens on a click: start typing in its first field.
  useEffect(() => {
    formRef.current?.querySelector<HTMLElement>("input, select, textarea")?.focus();
  }, []);

  const showIssues = (found: readonly CvFieldIssue[], code: CvActionErrorCode) => {
    setIssues(found);
    const fieldIssue = found.find((issue) => issue.field !== null);
    setFormError(fieldIssue ? null : errorText(code));
    if (fieldIssue?.field) document.getElementById(fieldId(fieldIssue.field))?.focus();
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (isPending) return;
    const payload = toPayload(section, state);
    const check = parseCvEntry(section, payload);
    if (!check.ok) return showIssues(check.issues, check.issues[0]?.code ?? "INVALID_INPUT");
    setFormError(null);
    startTransition(async () => {
      const result = await settle(() => saveCvEntryAction({ section, id: entryId, entry: payload }));
      // After an await, state updates must be marked as a transition again (React 19).
      startTransition(() => (result.ok ? onSaved(result.changed) : showIssues(result.issues, result.code)));
    });
  };

  const update = (name: string, value: string | boolean) => {
    setState((previous) => ({ ...previous, [name]: value }));
    setIssues((previous) => previous.filter((issue) => issue.field !== name));
  };

  const issueOf = (name: string): string | null => {
    const issue = issues.find((candidate) => candidate.field === name);
    return issue ? errorText(issue.code) : null;
  };

  return (
    <form ref={formRef} aria-label={label} onSubmit={submit} noValidate className="flex flex-col gap-5">
      <div className="grid gap-x-5 gap-y-4 sm:grid-cols-2">
        {CV_FIELD_SPECS[section].map((spec) => (
          <EntryField
            key={spec.name}
            spec={spec}
            id={fieldId(spec.name)}
            label={fieldLabel(section, spec.name)}
            value={state[spec.name] ?? ""}
            error={issueOf(spec.name)}
            isDisabled={spec.name === "toDate" && state.isCurrent === true}
            onChange={(value) => update(spec.name, value)}
          />
        ))}
      </div>
      {formError && (
        <p role="alert" className="text-sm font-semibold text-danger">
          {formError}
        </p>
      )}
      <div className="flex flex-wrap gap-3">
        <button type="submit" aria-busy={isPending || undefined} className={PRIMARY_BUTTON}>
          {isPending ? t("saving") : t("save")}
        </button>
        <button type="button" onClick={onCancel} disabled={isPending} className={SECONDARY_BUTTON}>
          {t("cancel")}
        </button>
      </div>
    </form>
  );
}

type EntryFieldProps = {
  spec: CvFieldSpec;
  id: string;
  label: string;
  value: string | boolean;
  error: string | null;
  isDisabled: boolean;
  onChange: (value: string | boolean) => void;
};

function EntryField({ spec, id, label, value, error, isDisabled, onChange }: EntryFieldProps) {
  const t = useTranslations("cv");
  const control = describedControl(id, error !== null);
  const text = typeof value === "string" ? value : "";

  if (spec.kind === "current") {
    return (
      <div className="flex items-end sm:col-span-2">
        <label htmlFor={id} className="inline-flex min-h-11 cursor-pointer items-center gap-3 font-semibold text-ink">
          <input
            id={id}
            type="checkbox"
            checked={value === true}
            disabled={isDisabled}
            onChange={(event) => onChange(event.target.checked)}
            className="size-5 cursor-pointer accent-(--color-accent)"
          />
          {label}
        </label>
      </div>
    );
  }

  const requiredText = spec.required ? t("requiredText") : undefined;
  const wide = spec.kind === "longText" ? "sm:col-span-2" : "";
  return (
    <GoalField id={id} label={label} hint="" error={error} requiredText={requiredText} className={wide}>
      {spec.kind === "longText" ? (
        <textarea
          {...control}
          rows={4}
          value={text}
          maxLength={CV_LONG_TEXT_MAX_LENGTH}
          disabled={isDisabled}
          onChange={(event) => onChange(event.target.value)}
          className={`${GOAL_CONTROL_CLASSES} resize-y`}
        />
      ) : spec.kind === "level" ? (
        <select
          {...control}
          value={text}
          disabled={isDisabled}
          onChange={(event) => onChange(event.target.value)}
          className={GOAL_CONTROL_CLASSES}
        >
          <option value="">{t("levelPlaceholder")}</option>
          {CV_LANGUAGE_LEVELS.map((level) => (
            <option key={level} value={level}>
              {t(`levels.${level}`)}
            </option>
          ))}
        </select>
      ) : (
        <input
          {...control}
          {...inputProps(spec)}
          value={text}
          disabled={isDisabled}
          onChange={(event) => onChange(event.target.value)}
          className={GOAL_CONTROL_CLASSES}
        />
      )}
    </GoalField>
  );
}

function inputProps(spec: CvFieldSpec) {
  switch (spec.kind) {
    case "date":
      return { type: "date" } as const;
    case "year":
      return { type: "number", inputMode: "numeric", min: CV_YEAR_MIN, max: CV_YEAR_MAX, step: 1 } as const;
    case "teamSize":
      return { type: "number", inputMode: "numeric", min: 1, max: CV_TEAM_SIZE_MAX, step: 1 } as const;
    default:
      return { type: "text", maxLength: CV_SHORT_TEXT_MAX_LENGTH, autoComplete: "off" } as const;
  }
}
