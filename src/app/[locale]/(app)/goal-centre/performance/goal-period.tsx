"use client";

import { useLocale, useTranslations } from "next-intl";
import type { PerformanceGoalData } from "@/domain/performance-goal";
import type { Locale } from "@/i18n/config";
import { displayDate } from "./goal-format";

// v2-06 (D6): a performance goal's date range as one phrase, "Od 01.02.2027 do 31.05.2027" /
// "From 1 Feb 2027 to 31 May 2027". Shared by the goal card, the goal window and the N+1 review.
// A goal saved before v2-06 has no start date: it reads "from the cycle start".

type GoalPeriodProps = {
  goal: Pick<PerformanceGoalData, "startDate" | "dueDate">;
  /** Shown when neither date is set (a draft). */
  fallback?: string | null;
};

export function GoalPeriod({ goal, fallback = null }: GoalPeriodProps) {
  const t = useTranslations("performanceGoals.periodText");
  const locale = useLocale() as Locale;
  const start = goal.startDate ? displayDate(goal.startDate, locale) : null;
  const end = goal.dueDate ? displayDate(goal.dueDate, locale) : null;

  let text: string | null = fallback;
  if (start !== null && end !== null) text = t("range", { start, end });
  else if (end !== null) text = t("fromCycleStart", { end });
  else if (start !== null) text = t("startOnly", { start });
  return text === null ? null : <span className="tabular-nums">{text}</span>;
}
