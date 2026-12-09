import type { ReactNode } from "react";
import { getTranslations } from "next-intl/server";
import type { DevelopmentGoalContext } from "@/domain/development-goal";
import type { ChangedGoal } from "@/domain/document-revision";
import type { TargetTypeOption } from "@/domain/performance-goal";
import type { Locale } from "@/i18n/config";
import { TeamIcon } from "@/components/shell/icons";
import { formatDate } from "@/i18n/format";
import type { DevelopmentGoalView } from "@/server/development-goals";
import type { GroupGoalView } from "@/server/group-goals";
import type { PackageDiffView } from "@/server/package-diff";
import type { PerformanceGoalView } from "@/server/performance-goals";
import { catalogName, competencyName, displayDate, PROGRESS_LABEL_KEY } from "../../development/goal-format";
import { Panel } from "../../goal-centre-ui";
import { GoalChangeBadge, GoalChangeDetails, PackageDiffBanner } from "../../performance/goal-change";
import { isUnitCode } from "../../performance/goal-format";
import { GoalPeriod } from "../../performance/goal-period";
import { AddGoalButton, EditGoalButton } from "./validator-goal-editor";

// Summary of the three parts for the validator (WF-03, WF-22). Server-rendered: the validator
// decides in the status panel. WF-04: while the document is in validation, `canEdit` adds a pencil
// to each performance and development goal (validator-goal-editor.tsx); changed goals carry the
// "Zmieniony przez N+1" marker and each part shows how many N+1 has changed. HR-07: the HR panel
// renders the same summary with every goal editable and a correction button on the BHP commitment.
// v2-13 (N+1 only, `review`): the diff banner and a New / Changed / Cancelled badge with "old -> new"
// per goal, "Dodaj cel wydajnościowy" while N+1 may edit, and the live weight total with a hint when
// it is not 100% (O2: N+1 may send changes at any total; the employee must reach 100% to re-send).
// v2-17 (HR panel, `hr`): the add buttons, the weight total as a warning, and an acknowledgement
// button on Leadership / Company values.

const ROW = "rounded-2xl border border-line bg-surface p-4 sm:p-5";

function Facts({ children }: { children: ReactNode }) {
  return <dl className="mt-3 grid gap-x-6 gap-y-1.5 text-sm sm:grid-cols-2 lg:grid-cols-4">{children}</dl>;
}

function Fact({ label, isWide = false, children }: { label: string; isWide?: boolean; children: ReactNode }) {
  return (
    <div className={`flex gap-1.5 ${isWide ? "sm:col-span-2" : ""}`}>
      <dt className="shrink-0 text-ink-soft">{label}</dt>
      <dd className="min-w-0 break-words text-ink">{children}</dd>
    </div>
  );
}

function StateChip({ text, isMuted }: { text: string; isMuted: boolean }) {
  const tone = isMuted ? "border-line text-ink-soft" : "border-accent/50 text-accent";
  return <span className={`rounded-lg border px-2 py-0.5 text-xs font-semibold ${tone}`}>{text}</span>;
}

/** WF-04 marker; the same orange notice tone as the "Zmienione przez N+1" counters. */
const MANAGER_TONE = "border-brand-orange/60 bg-notice-surface text-notice";

function ManagerChangeChip({ text }: { text: string }) {
  return <span className={`rounded-lg border px-2 py-0.5 text-xs font-semibold ${MANAGER_TONE}`}>{text}</span>;
}

/** v2-15: a goal assigned as a team goal - the M5 team icon, always with its label. */
function TeamGoalChip({ text }: { text: string }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-lg border border-accent/40 px-2 py-0.5 text-xs font-semibold text-accent">
      <TeamIcon className="size-3.5" />
      {text}
    </span>
  );
}

/** State, the WF-04 marker and, in validation, the edit pencil - top right of a goal row. */
function RowBadges({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center justify-end gap-2">{children}</div>;
}

/** "Zmienione przez N+1: n" next to a part's heading; muted while nothing has changed. */
function ChangedCounter({ text, count }: { text: string; count: number }) {
  const tone = count > 0 ? MANAGER_TONE : "border-line-strong text-ink-soft";
  return <p className={`rounded-full border px-3 py-1 text-sm font-semibold tabular-nums ${tone}`}>{text}</p>;
}

type GroupProps = {
  goals: readonly GroupGoalView[];
  locale: Locale;
  /** HR-07: the correction button of a saved BHP commitment (HR panel only). */
  commitmentAction?: (goal: GroupGoalView & { commitment: string }) => ReactNode;
  /** v2-17: HR's set / remove acknowledgement button of Leadership / Company values (HR panel only). */
  acknowledgementAction?: (goal: GroupGoalView) => ReactNode;
};

export async function GroupGoalsReview({ goals, locale, commitmentAction, acknowledgementAction }: GroupProps) {
  const t = await getTranslations();
  return (
    <Panel labelledBy="review-part1">
      <h2 id="review-part1" className="text-2xl font-semibold text-ink">
        {t("groupGoals.sectionTitle")}
      </h2>
      {goals.length === 0 ? (
        <p className="mt-3 text-ink-soft">{t("team.noGoals")}</p>
      ) : (
        <ul className="mt-4 space-y-3">
          {goals.map((goal) => (
            <li key={goal.templateId} className={ROW}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-semibold text-ink">{t(`glossary.groupGoalTypes.${goal.type}`)}</h3>
                <RowBadges>
                  <StateChip
                    isMuted={goal.acknowledgedAt === null}
                    text={
                      goal.acknowledgedAt
                        ? t("team.acknowledgedOn", { date: formatDate(goal.acknowledgedAt, locale) })
                        : t("team.notAcknowledged")
                    }
                  />
                  {commitmentAction && goal.type === "BHP" && goal.commitment !== null &&
                    commitmentAction({ ...goal, commitment: goal.commitment })}
                  {acknowledgementAction && goal.type !== "BHP" && acknowledgementAction(goal)}
                </RowBadges>
              </div>
              {goal.commitment && (
                <p className="mt-2 text-sm leading-relaxed whitespace-pre-line text-ink">
                  {t("team.commitment", { text: goal.commitment })}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

type PerformanceProps = {
  goals: readonly PerformanceGoalView[];
  totalWeight: number;
  /** "Zmienione przez N+1" of this part (cancelled goals excluded, as on the owner's page). */
  changedCount: number;
  /** WF-04: the viewer validates and the document is in validation. */
  canEdit: boolean;
  /** v2-13, N+1's page only (the HR panel passes none). */
  review?: {
    diff: PackageDiffView | null;
    targetTypes: readonly TargetTypeOption[];
    /** N+1 may add goals (DO_WALIDACJI / ZATWIERDZONY): the add button and the weight hint. */
    canAdd: boolean;
  };
  /** v2-17, HR panel only: "Dodaj cel wydajnościowy" and the weight total as a warning when it is not 100%. */
  hr?: { canAdd: true };
};

/** The full plan: the weight total the employee must reach before re-sending (WF-C4). */
const FULL_WEIGHT = 100;

export async function PerformanceGoalsReview({ goals, totalWeight, changedCount, canEdit, review, hr }: PerformanceProps) {
  const t = await getTranslations();
  const canAdd = review?.canAdd === true || hr?.canAdd === true;
  const notSet = t("performanceGoals.notSet");
  const diff = review?.diff ?? null;
  const changeOf = new Map<number, ChangedGoal>((diff?.goals ?? []).map((change) => [change.goalId, change]));
  return (
    <Panel labelledBy="review-part2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="review-part2" className="text-2xl font-semibold text-ink">
          {t("performanceGoals.sectionTitle")}
        </h2>
        <div className="flex flex-wrap items-center gap-3">
          <ChangedCounter text={t("goalCentre.counters.changedByManager", { count: changedCount })} count={changedCount} />
          <p className="text-sm font-semibold text-ink tabular-nums">
            {t("goalCentre.counters.totalWeight", { weight: totalWeight })}
          </p>
        </div>
      </div>
      {review?.canAdd && totalWeight !== FULL_WEIGHT && (
        <p className="mt-3 max-w-3xl text-sm leading-relaxed text-ink-soft">
          {t("goalChanges.weightHint", { weight: totalWeight })}
        </p>
      )}
      {hr && totalWeight !== FULL_WEIGHT && (
        <p role="status" className="mt-3 max-w-3xl rounded-xl bg-notice-surface px-4 py-3 text-sm font-semibold text-notice">
          {t("hrCorrection.weightWarning", { weight: totalWeight })}
        </p>
      )}
      {diff && <PackageDiffBanner {...diff} />}
      {goals.length === 0 ? (
        <p className="mt-3 text-ink-soft">{t("team.noGoals")}</p>
      ) : (
        <ul className="mt-4 space-y-3">
          {goals.map((goal) => {
            const change = changeOf.get(goal.id);
            const code = goal.targetTypeCode;
            const unit = isUnitCode(code) ? ` ${t(`performanceGoals.targetUnits.${code}`)}` : "";
            return (
              <li key={goal.id} className={`${ROW} ${goal.state === "ANULOWANY" ? "opacity-70" : ""}`}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <h3 className="min-w-0 font-semibold break-words text-ink">{goal.title}</h3>
                  <RowBadges>
                    {change && <GoalChangeBadge kind={change.kind} />}
                    <StateChip isMuted={goal.state !== "W_PLANIE"} text={t(`glossary.goalState.${goal.state}`)} />
                    {goal.changedByManager && <ManagerChangeChip text={t("glossary.changedByManager")} />}
                    {goal.isTeamGoal && <TeamGoalChip text={t("glossary.teamGoal")} />}
                    {canEdit && goal.state !== "ANULOWANY" && <EditGoalButton goalId={goal.id} title={goal.title} />}
                  </RowBadges>
                </div>
                {goal.description && (
                  <p className="mt-2 max-w-3xl text-sm leading-relaxed whitespace-pre-line text-ink-soft">
                    {goal.description}
                  </p>
                )}
                <Facts>
                  <Fact label={t("performanceGoals.card.target")}>{goal.target ? `${goal.target}${unit}` : notSet}</Fact>
                  <Fact label={t("performanceGoals.card.period")}>
                    <GoalPeriod goal={goal} fallback={notSet} />
                  </Fact>
                  <Fact label={t("performanceGoals.card.weight")}>
                    <span className="font-semibold tabular-nums">{goal.weight === null ? notSet : `${goal.weight}%`}</span>
                  </Fact>
                  <Fact label={`${t("goalCentre.progressLabel")}:`}>
                    {t(`glossary.goalProgress.${PROGRESS_LABEL_KEY[goal.progress]}`)}
                  </Fact>
                </Facts>
                {change && review && <GoalChangeDetails change={change} targetTypes={review.targetTypes} />}
              </li>
            );
          })}
        </ul>
      )}
      {canAdd && (
        <div className="mt-4">
          <AddGoalButton label={t("performanceGoals.addGoal")} />
        </div>
      )}
    </Panel>
  );
}

type DevelopmentProps = {
  goals: readonly DevelopmentGoalView[];
  context: DevelopmentGoalContext;
  changedCount: number;
  canEdit: boolean;
  /** v2-16, N+1's page only: "Dodaj cel rozwojowy" (any status of an open cycle, O1). */
  canAdd?: boolean;
  locale: Locale;
};

export async function DevelopmentGoalsReview({
  goals,
  context,
  changedCount,
  canEdit,
  canAdd = false,
  locale,
}: DevelopmentProps) {
  const t = await getTranslations();
  const notSet = t("performanceGoals.notSet");
  return (
    <Panel labelledBy="review-part3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="review-part3" className="text-2xl font-semibold text-ink">
          {t("developmentGoals.sectionTitle")}
        </h2>
        <ChangedCounter text={t("goalCentre.counters.changedByManager", { count: changedCount })} count={changedCount} />
      </div>
      {goals.length === 0 ? (
        <p className="mt-3 text-ink-soft">{t("team.noGoals")}</p>
      ) : (
        <ul className="mt-4 space-y-3">
          {goals.map((goal) => {
            const competency =
              competencyName(goal, context.competencies, locale) ?? t("developmentGoals.noCompetency");
            const area = catalogName(context.developmentAreas, goal.developmentAreaId, locale) ?? t("developmentGoals.noArea");
            const start = goal.startDate ? displayDate(goal.startDate, locale) : notSet;
            const end = goal.endDate ? displayDate(goal.endDate, locale) : notSet;
            return (
              <li key={goal.id} className={`${ROW} ${goal.state === "ANULOWANY" ? "opacity-70" : ""}`}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <h3 className="min-w-0 font-semibold break-words text-ink">{competency}</h3>
                  <RowBadges>
                    <StateChip isMuted={goal.state !== "W_PLANIE"} text={t(`glossary.goalState.${goal.state}`)} />
                    {goal.changedByManager && <ManagerChangeChip text={t("glossary.changedByManager")} />}
                    {canEdit && goal.state !== "ANULOWANY" && <EditGoalButton goalId={goal.id} title={goal.actionTitle || competency} />}
                  </RowBadges>
                </div>
                <p className="mt-1 text-sm text-ink-soft">{area}</p>
                <Facts>
                  <Fact label={`${t("developmentGoals.fields.actionTitle")}:`} isWide>
                    {goal.actionTitle}
                  </Fact>
                  <Fact label={`${t("developmentGoals.fields.period")}:`}>
                    <span className="tabular-nums">{t("team.dates", { start, end })}</span>
                  </Fact>
                  <Fact label={`${t("goalCentre.progressLabel")}:`}>
                    {t(`glossary.goalProgress.${PROGRESS_LABEL_KEY[goal.progress]}`)}
                  </Fact>
                </Facts>
              </li>
            );
          })}
        </ul>
      )}
      {canAdd && (
        <div className="mt-4">
          <AddGoalButton label={t("developmentGoals.addGoal")} />
        </div>
      )}
    </Panel>
  );
}
