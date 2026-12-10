"use client";

import { useId, useState, useTransition, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { describedControl, GOAL_CONTROL_CLASSES, GoalField } from "@/components/goals/goal-field";
import {
  CV_ADDRESS_MAX_LENGTH,
  CV_PHONE_MAX_LENGTH,
  CV_SUMMARY_MAX_LENGTH,
  parseCvHeader,
  type CvFieldIssue,
  type CvHeaderData,
} from "@/domain/cv";
import { saveCvHeaderAction, type CvActionErrorCode } from "./actions";
import { PRIMARY_BUTTON } from "./cv-entry-form";
import { settle, useCvErrorText } from "./cv-form-state";

// The part of the CV header the employee types (v2-21): address, phone, professional summary.
// Address and phone are personal data (RODO): the hint says where they appear. Pre-checked with the
// shared schema; the server parses again and audits which fields changed (never the values).

type CvHeaderFormProps = {
  initial: CvHeaderData;
};

type Status = { kind: "idle" } | { kind: "saved"; changed: boolean } | { kind: "error"; message: string };

export function CvHeaderForm({ initial }: CvHeaderFormProps) {
  const t = useTranslations("cv.header");
  const errorText = useCvErrorText();
  const baseId = useId();
  const [values, setValues] = useState({
    address: initial.address ?? "",
    phone: initial.phone ?? "",
    summary: initial.summary ?? "",
  });
  const [issues, setIssues] = useState<readonly CvFieldIssue[]>([]);
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [isPending, startTransition] = useTransition();
  const id = (name: string): string => `${baseId}-${name}`;

  const fail = (found: readonly CvFieldIssue[], code: CvActionErrorCode) => {
    setIssues(found);
    const fieldIssue = found.find((issue) => issue.field !== null);
    setStatus(fieldIssue ? { kind: "idle" } : { kind: "error", message: errorText(code) });
    if (fieldIssue?.field) document.getElementById(id(fieldIssue.field))?.focus();
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (isPending) return;
    const check = parseCvHeader(values);
    if (!check.ok) return fail(check.issues, check.issues[0]?.code ?? "INVALID_INPUT");
    startTransition(async () => {
      const result = await settle(() => saveCvHeaderAction(values));
      startTransition(() => {
        if (!result.ok) return fail(result.issues, result.code);
        setIssues([]);
        setStatus({ kind: "saved", changed: result.changed });
      });
    });
  };

  const issueOf = (name: string): string | null => {
    const issue = issues.find((candidate) => candidate.field === name);
    return issue ? errorText(issue.code) : null;
  };
  const edit = (name: keyof typeof values, value: string) => {
    setValues((previous) => ({ ...previous, [name]: value }));
    setStatus({ kind: "idle" });
    setIssues((previous) => previous.filter((issue) => issue.field !== name));
  };
  const statusText =
    status.kind === "saved" ? t(status.changed ? "saved" : "unchanged") : status.kind === "error" ? status.message : "";

  return (
    <form aria-label={t("yours")} onSubmit={submit} noValidate className="flex flex-col gap-4">
      <div className="grid gap-x-5 gap-y-4 sm:grid-cols-2">
        <GoalField id={id("address")} label={t("address")} hint={t("addressHint")} error={issueOf("address")}>
          <input
            {...describedControl(id("address"), issueOf("address") !== null)}
            type="text"
            autoComplete="street-address"
            maxLength={CV_ADDRESS_MAX_LENGTH}
            value={values.address}
            onChange={(event) => edit("address", event.target.value)}
            className={GOAL_CONTROL_CLASSES}
          />
        </GoalField>
        <GoalField id={id("phone")} label={t("phone")} hint={t("phoneHint")} error={issueOf("phone")}>
          <input
            {...describedControl(id("phone"), issueOf("phone") !== null)}
            type="tel"
            autoComplete="tel"
            maxLength={CV_PHONE_MAX_LENGTH}
            value={values.phone}
            onChange={(event) => edit("phone", event.target.value)}
            className={GOAL_CONTROL_CLASSES}
          />
        </GoalField>
        <GoalField
          id={id("summary")}
          label={t("summary")}
          hint={t("summaryHint", { max: CV_SUMMARY_MAX_LENGTH })}
          error={issueOf("summary")}
          className="sm:col-span-2"
        >
          <textarea
            {...describedControl(id("summary"), issueOf("summary") !== null)}
            rows={4}
            maxLength={CV_SUMMARY_MAX_LENGTH}
            value={values.summary}
            onChange={(event) => edit("summary", event.target.value)}
            className={`${GOAL_CONTROL_CLASSES} resize-y`}
          />
        </GoalField>
      </div>
      <div className="flex flex-wrap items-center gap-4">
        <button type="submit" aria-busy={isPending || undefined} className={PRIMARY_BUTTON}>
          {t("save")}
        </button>
        <p role="status" className={`text-sm font-semibold ${status.kind === "error" ? "text-danger" : "text-ink-soft"}`}>
          {statusText}
        </p>
      </div>
    </form>
  );
}
