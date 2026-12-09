import { getTranslations } from "next-intl/server";
import type { DevelopmentGoalContext } from "@/domain/development-goal";
import type { TargetTypeOption } from "@/domain/performance-goal";
import type { Locale } from "@/i18n/config";
import { formatDate } from "@/i18n/format";
import { TeamIcon } from "@/components/shell/icons";
import type { DevelopmentGoalView } from "@/server/development-goals";
import type { GroupGoalView } from "@/server/group-goals";
import type { PerformanceGoalView } from "@/server/performance-goals";
import { catalogName, competencyName, displayDate, PROGRESS_LABEL_KEY } from "../goal-centre/development/goal-format";
import { displayTarget, findTargetType, isUnitCode, targetTypeName } from "../goal-centre/performance/goal-format";
import { GoalPeriod } from "../goal-centre/performance/goal-period";
import { CancelledGoals, Chip, Field, Fields, GoalCard, GoalHeader } from "./document-section";

// v2-18: the three goal parts of the document page, every field of every goal, read-only. The
// sections around them live in document-sheet-view.tsx.

type Translate = Awaited<ReturnType<typeof getTranslations<never>>>;

const EMPTY_TEXT = "mt-1 text-ink-soft";

// ---------------------------------------------------------------------------
// Group goals
// ---------------------------------------------------------------------------

/** The HR text of a Group goal in the viewer's language. */
const groupGoalText = (goal: GroupGoalView, locale: Locale): string => (locale === "en" ? goal.contentEn : goal.contentPl);

export async function GroupGoalsPart({ goals, locale }: { goals: readonly GroupGoalView[]; locale: Locale }) {
  const t = await getTranslations();
  if (goals.length === 0) return <p className={EMPTY_TEXT}>{t("document.noGoals")}</p>;
  const acknowledged = goals.filter((goal) => goal.type !== "BHP");
  const safety = goals.filter((goal) => goal.type === "BHP");
  return (
    <div className="space-y-6">
      {acknowledged.length > 0 && (
        <div className="space-y-3">
          {acknowledged.map((goal) => (
            <GoalCard key={goal.templateId}>
              <GoalHeader title={t(`glossary.groupGoalTypes.${goal.type}`)}>
                <Chip
                  tone={goal.acknowledgedAt ? "accent" : "muted"}
                  text={
                    goal.acknowledgedAt
                      ? t("team.acknowledgedOn", { date: formatDate(goal.acknowledgedAt, locale) })
                      : t("team.notAcknowledged")
                  }
                />
              </GoalHeader>
              <p className="mt-2 max-w-3xl text-sm leading-relaxed whitespace-pre-line text-ink-soft">
                {groupGoalText(goal, locale)}
              </p>
            </GoalCard>
          ))}
        </div>
      )}
      {safety.length > 0 && (
        <section aria-labelledby="document-health-safety" className="break-inside-avoid">
          <h3 id="document-health-safety" className="text-xs font-semibold tracking-wider text-accent uppercase">
            {t("document.healthAndSafety")}
          </h3>
          <div className="mt-3 space-y-3">
            {safety.map((goal) => (
              <GoalCard key={goal.templateId}>
                <p className="max-w-3xl text-sm leading-relaxed whitespace-pre-line text-ink-soft">
                  {groupGoalText(goal, locale)}
                </p>
                <Fields columns={2}>
                  <Field label={t("document.commitment")} isWide>
                    {goal.commitment ?? <span className="text-ink-soft">{t("document.noCommitment")}</span>}
                  </Field>
                  {goal.acknowledgedAt && (
                    <Field label={t("document.state")}>
                      {t("team.acknowledgedOn", { date: formatDate(goal.acknowledgedAt, locale) })}
                    </Field>
                  )}
                </Fields>
              </GoalCard>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Performance goals
// ---------------------------------------------------------------------------

type PerformanceProps = {
  goals: readonly PerformanceGoalView[];
  cancelled: readonly PerformanceGoalView[];
  targetTypes: readonly TargetTypeOption[];
  locale: Locale;
};

type PerformanceCardProps = {
  goal: PerformanceGoalView;
  targetTypes: readonly TargetTypeOption[];
  locale: Locale;
  t: Translate;
};

/** WF-C4: the weight total of the goals in the plan (drafts and cancelled goals do not count). */
export function planWeight(goals: readonly PerformanceGoalView[]): number {
  return goals.reduce((sum, goal) => (goal.state === "W_PLANIE" ? sum + (goal.weight ?? 0) : sum), 0);
}

function PerformanceGoalCard({ goal, targetTypes, locale, t }: PerformanceCardProps) {
  const notSet = t("performanceGoals.notSet");
  const type = findTargetType(targetTypes, goal.targetTypeId);
  const code = goal.targetTypeCode;
  const unit = isUnitCode(code) ? ` ${t(`performanceGoals.targetUnits.${code}`)}` : "";
  const target = goal.target ? `${displayTarget(goal.target, type?.isNumeric ?? false, locale)}${unit}` : notSet;
  return (
    <GoalCard isMuted={goal.state === "ANULOWANY"}>
      <GoalHeader title={goal.title}>
        <Chip tone={goal.state === "W_PLANIE" ? "accent" : "muted"} text={t(`glossary.goalState.${goal.state}`)} />
        {goal.changedByManager && <Chip tone="notice" text={t("glossary.changedByManager")} />}
        {goal.isTeamGoal && (
          <Chip tone="accent" text={t("glossary.teamGoal")}>
            <TeamIcon className="size-3.5" />
          </Chip>
        )}
      </GoalHeader>
      <Fields>
        <Field label={t("performanceGoals.fields.description")} isWide>
          {goal.description ?? notSet}
        </Field>
        <Field label={t("performanceGoals.fields.measures")} isWide>
          {goal.measures ?? notSet}
        </Field>
        <Field label={t("performanceGoals.fields.period")}>
          <GoalPeriod goal={goal} fallback={notSet} />
        </Field>
        <Field label={t("performanceGoals.fields.target")}>{target}</Field>
        <Field label={t("performanceGoals.fields.targetType")}>{type ? targetTypeName(type, locale) : notSet}</Field>
        <Field label={t("performanceGoals.fields.weight")}>
          <span className="font-semibold tabular-nums">{goal.weight === null ? notSet : `${goal.weight}%`}</span>
        </Field>
        <Field label={t("performanceGoals.fields.progress")}>
          {t(`glossary.goalProgress.${PROGRESS_LABEL_KEY[goal.progress]}`)}
        </Field>
        <Field label={t("document.state")}>{t(`glossary.goalState.${goal.state}`)}</Field>
      </Fields>
    </GoalCard>
  );
}

export async function PerformanceGoalsPart({ goals, cancelled, targetTypes, locale }: PerformanceProps) {
  const t = await getTranslations();
  return (
    <>
      <p className="text-sm font-semibold text-ink tabular-nums">
        {t("goalCentre.counters.totalWeight", { weight: planWeight(goals) })}
      </p>
      {goals.length === 0 ? (
        <p className={EMPTY_TEXT}>{t("document.noGoals")}</p>
      ) : (
        <div className="mt-4 space-y-3">
          {goals.map((goal) => (
            <PerformanceGoalCard key={goal.id} goal={goal} targetTypes={targetTypes} locale={locale} t={t} />
          ))}
        </div>
      )}
      {cancelled.length > 0 && (
        <CancelledGoals summary={t("document.cancelledGoals", { count: cancelled.length })}>
          {cancelled.map((goal) => (
            <PerformanceGoalCard key={goal.id} goal={goal} targetTypes={targetTypes} locale={locale} t={t} />
          ))}
        </CancelledGoals>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Development plan
// ---------------------------------------------------------------------------

type DevelopmentProps = {
  goals: readonly DevelopmentGoalView[];
  cancelled: readonly DevelopmentGoalView[];
  context: DevelopmentGoalContext;
  locale: Locale;
};

type DevelopmentCardProps = {
  goal: DevelopmentGoalView;
  context: DevelopmentGoalContext;
  locale: Locale;
  t: Translate;
};

function DevelopmentGoalCard({ goal, context, locale, t }: DevelopmentCardProps) {
  const notSet = t("performanceGoals.notSet");
  const competency = competencyName(goal, context.competencies, locale) ?? t("developmentGoals.noCompetency");
  const area = catalogName(context.developmentAreas, goal.developmentAreaId, locale) ?? t("developmentGoals.noArea");
  const start = goal.startDate ? displayDate(goal.startDate, locale) : notSet;
  const end = goal.endDate ? displayDate(goal.endDate, locale) : notSet;
  return (
    <GoalCard isMuted={goal.state === "ANULOWANY"}>
      <GoalHeader title={goal.actionTitle || competency}>
        <Chip tone={goal.state === "W_PLANIE" ? "accent" : "muted"} text={t(`glossary.goalState.${goal.state}`)} />
        {goal.changedByManager && <Chip tone="notice" text={t("glossary.changedByManager")} />}
      </GoalHeader>
      <Fields>
        <Field label={t("developmentGoals.fields.developmentArea")}>{area}</Field>
        <Field label={t("developmentGoals.fields.competency")}>{competency}</Field>
        <Field label={t("developmentGoals.fields.actionTitle")}>{goal.actionTitle || notSet}</Field>
        <Field label={t("developmentGoals.fields.actionDescription")} isWide>
          {goal.actionDescription ?? notSet}
        </Field>
        <Field label={t("developmentGoals.fields.period")}>
          <span className="tabular-nums">{t("team.dates", { start, end })}</span>
        </Field>
        <Field label={t("developmentGoals.fields.progress")}>
          {t(`glossary.goalProgress.${PROGRESS_LABEL_KEY[goal.progress]}`)}
        </Field>
        <Field label={t("document.state")}>{t(`glossary.goalState.${goal.state}`)}</Field>
      </Fields>
    </GoalCard>
  );
}

export async function DevelopmentPlanPart({ goals, cancelled, context, locale }: DevelopmentProps) {
  const t = await getTranslations();
  return (
    <>
      {goals.length === 0 ? (
        <p className={EMPTY_TEXT}>{t("document.noGoals")}</p>
      ) : (
        <div className="space-y-3">
          {goals.map((goal) => (
            <DevelopmentGoalCard key={goal.id} goal={goal} context={context} locale={locale} t={t} />
          ))}
        </div>
      )}
      {cancelled.length > 0 && (
        <CancelledGoals summary={t("document.cancelledGoals", { count: cancelled.length })}>
          {cancelled.map((goal) => (
            <DevelopmentGoalCard key={goal.id} goal={goal} context={context} locale={locale} t={t} />
          ))}
        </CancelledGoals>
      )}
    </>
  );
}
