import { NextIntlClientProvider } from "next-intl";
import { getMessages, getTranslations } from "next-intl/server";
import {
  performanceGoalCounters,
  type PerformanceGoalContext,
  type PerformanceGoalCounters,
} from "@/domain/performance-goal";
import { teamGoalWeightExcess } from "@/domain/team-goal";
import type { PackageDiffView } from "@/server/package-diff";
import type { CopyableGoals } from "@/server/performance-goal-copy";
import type { PerformanceGoalsForDocument, PerformanceGoalView } from "@/server/performance-goals";
import { CounterRings, HelpLink, Notice, Panel, SectionChips, type CounterItem } from "../goal-centre-ui";
import { PackageDiffBanner } from "./goal-change";
import type { PerformanceGoalItem } from "./goal-format";
import { PerformanceGoalList } from "./performance-goal-list";

// Goal Centre, Part 2: performance goals (G2-01..09, G2-20..22, G2-27), shown on /goal-centre since
// v2-08 (M5): counters as rings, the cards, "+" and "kopiuj"; a goal opens in the drawer. The page
// loads the data once; /goal-centre/performance redirects to this section's anchor (next.config.ts).
// v2-13: after N+1 sent changes (ZMIENIONY_PRZEZ_N1) a banner counts them and every card shows its
// New / Changed / Cancelled badge with "old -> new" against the version the owner last sent.

/** Anchor of this section: /goal-centre#performance-goals. */
export const PERFORMANCE_SECTION_ID = "performance-goals";
const TITLE_ID = "performance-goals-title";

type PerformanceSectionProps = {
  /** null when the year is read-only and the person has no document. */
  part2: PerformanceGoalsForDocument | null;
  context: PerformanceGoalContext;
  wasSent: boolean;
  copyable: CopyableGoals;
  isReadOnly: boolean;
  /** v2-13: what N+1 changed against the owner's last sent version; null when nothing is to show. */
  diff: PackageDiffView | null;
  /** The cycle's required plan weight total (WF-C4), for the v2-15 team goal notice. */
  requiredWeightSum: number;
};

export async function PerformanceSection(props: PerformanceSectionProps) {
  const { part2, context, wasSent, copyable, isReadOnly, diff, requiredWeightSum } = props;
  const t = await getTranslations();
  const counters = part2?.counters ?? performanceGoalCounters([]);
  const isSent = part2 !== null && !isReadOnly && !part2.canChange;
  // D7 (Łukasz 8.12.2026): a team goal from N+1 took the plan over the required total; only while
  // the owner can still change the weights (their turn, open cycle).
  const weightExcess = part2?.canChange ? teamGoalWeightExcess(part2.goals, requiredWeightSum) : null;

  // The client part gets only the messages it renders.
  const { performanceGoals, goalChanges, goalControls, goalCentre, glossary, common, workflow } = await getMessages();
  const clientMessages = { performanceGoals, goalChanges, goalControls, goalCentre, glossary, common, workflow };

  return (
    <Panel id={PERFORMANCE_SECTION_ID} labelledBy={TITLE_ID}>
      <div className="flex flex-col gap-6 lg:flex-row lg:items-start lg:justify-between">
        <div className="max-w-3xl">
          <p className="text-xs font-semibold tracking-wider text-accent uppercase">
            {t("glossary.part", { number: 2 })}
          </p>
          <h2
            id={TITLE_ID}
            tabIndex={-1}
            className="mt-2 rounded-lg text-2xl font-semibold text-ink focus:outline-none focus-visible:outline-3 focus-visible:outline-offset-4 focus-visible:outline-accent sm:text-3xl"
          >
            {t("performanceGoals.sectionTitle")}
          </h2>
          <SectionChips
            label={`${t("performanceGoals.sectionTitle")}: ${t("goalCentre.sectionCounters")}`}
            chips={[
              { key: "notInPlan", text: t("goalCentre.counters.notInPlan", { count: counters.notInPlan }) },
              { key: "addedToPlan", text: t("goalCentre.counters.addedToPlan", { count: counters.inPlan }) },
              {
                key: "changedByManager",
                text: t("goalCentre.counters.changedByManager", { count: counters.changedByManager }),
              },
            ]}
          />
        </div>
        {/* lg: the rings keep one row; the title column gives way instead. */}
        <div className="lg:shrink-0">
          <CounterRings
            label={`${t("performanceGoals.sectionTitle")}: ${t("goalCentre.progressCounters")}`}
            items={progressItems(counters, {
              totalWeight: t("goalCentre.progressTotals.totalWeight"),
              toStart: t("goalCentre.progressTotals.toStart"),
              ongoing: t("goalCentre.progressTotals.ongoing"),
              completed: t("goalCentre.progressTotals.completed"),
              cancelled: t("goalCentre.progressTotals.cancelled"),
            })}
          />
        </div>
      </div>

      {/* G2-03: draft wording of the eGEDP section text; the final PL/EN text waits for HR approval. */}
      <div className="mt-6 max-w-3xl space-y-3 leading-relaxed text-ink-soft">
        <p>{t("performanceGoals.intro.purpose")}</p>
        <p>{t("performanceGoals.intro.instructions")}</p>
        <p>{t.rich("performanceGoals.intro.resources", { link: (chunks) => <HelpLink>{chunks}</HelpLink> })}</p>
      </div>

      {isSent && <Notice>{t("performanceGoals.documentSent")}</Notice>}
      {part2?.canChange && wasSent && <Notice>{t("performanceGoals.sentNotice")}</Notice>}
      {diff && <PackageDiffBanner {...diff} />}
      {weightExcess && (
        <Notice>
          {t("performanceGoals.teamGoalNotice", { ...weightExcess, required: requiredWeightSum })}
        </Notice>
      )}

      <div className="mt-8">
        <NextIntlClientProvider messages={clientMessages}>
          <PerformanceGoalList
            headingId={TITLE_ID}
            goals={(part2?.goals ?? []).map(toItem)}
            context={context}
            documentId={part2?.documentId ?? null}
            canChange={part2?.canChange ?? false}
            wasSent={wasSent}
            canUpdateProgress={part2?.canUpdateProgress ?? false}
            copyable={copyable}
            changes={diff?.goals ?? []}
          />
        </NextIntlClientProvider>
      </div>
    </Panel>
  );
}

type RingLabels = Record<"totalWeight" | "toStart" | "ongoing" | "completed" | "cancelled", string>;

/**
 * M5 rings: total weight in the plan, then G2-05 progress; [ZAŁ] eGEDP's orange / yellow / green /
 * grey mapped onto the brand palette.
 */
function progressItems(counters: PerformanceGoalCounters, label: RingLabels): CounterItem[] {
  return [
    {
      key: "totalWeight",
      label: label.totalWeight,
      value: `${counters.totalWeightInPlan}%`,
      tone: "border-brand-coral",
    },
    { key: "toStart", label: label.toStart, value: counters.progress.DO_ROZPOCZECIA, tone: "border-brand-orange/70" },
    { key: "ongoing", label: label.ongoing, value: counters.progress.W_TRAKCIE, tone: "border-brand-magenta/60" },
    { key: "completed", label: label.completed, value: counters.progress.UKONCZONY, tone: "border-accent" },
    { key: "cancelled", label: label.cancelled, value: counters.cancelled },
  ];
}

/** The client never needs the document id of a goal: the list gets it once. */
function toItem(goal: PerformanceGoalView): PerformanceGoalItem {
  return {
    id: goal.id,
    title: goal.title,
    description: goal.description,
    measures: goal.measures,
    startDate: goal.startDate,
    dueDate: goal.dueDate,
    progress: goal.progress,
    targetTypeId: goal.targetTypeId,
    targetTypeCode: goal.targetTypeCode,
    target: goal.target,
    weight: goal.weight,
    state: goal.state,
    changedByManager: goal.changedByManager,
    isTeamGoal: goal.isTeamGoal,
  };
}
