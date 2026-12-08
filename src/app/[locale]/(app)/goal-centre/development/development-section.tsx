import { NextIntlClientProvider } from "next-intl";
import { getMessages, getTranslations } from "next-intl/server";
import {
  developmentGoalCounters,
  type DevelopmentGoalContext,
  type DevelopmentGoalCounters,
} from "@/domain/development-goal";
import type { DevelopmentGoalsForDocument, DevelopmentGoalView } from "@/server/development-goals";
import { CounterRings, HelpLink, Notice, Panel, SectionChips, type CounterItem } from "../goal-centre-ui";
import { DevelopmentGoalList } from "./development-goal-list";
import type { DevelopmentGoalItem } from "./goal-format";

// Goal Centre, Part 3: development goals (G3-01..05, G3-20, G3-21), shown on /goal-centre since
// v2-08 (M5): counters as rings, the cards and "+"; a goal opens in the drawer. The page loads the
// data once; /goal-centre/development redirects to this section's anchor (next.config.ts).

/** Anchor of this section: /goal-centre#development-goals. */
export const DEVELOPMENT_SECTION_ID = "development-goals";
const TITLE_ID = "development-goals-title";

type DevelopmentSectionProps = {
  /** null when the year is read-only and the person has no document. */
  part3: DevelopmentGoalsForDocument | null;
  context: DevelopmentGoalContext;
  isReadOnly: boolean;
};

export async function DevelopmentSection({ part3, context, isReadOnly }: DevelopmentSectionProps) {
  const t = await getTranslations();
  const counters = part3?.counters ?? developmentGoalCounters([]);
  const isSent = part3 !== null && !isReadOnly && !part3.canChange;

  // The client part gets only the messages it renders.
  const { developmentGoals, goalCentre, glossary, common, workflow } = await getMessages();
  const clientMessages = { developmentGoals, goalCentre, glossary, common, workflow };

  return (
    <Panel id={DEVELOPMENT_SECTION_ID} labelledBy={TITLE_ID}>
      <div className="flex flex-col gap-6 lg:flex-row lg:items-start lg:justify-between">
        <div className="max-w-3xl">
          <p className="text-xs font-semibold tracking-wider text-accent uppercase">
            {t("glossary.part", { number: 3 })}
          </p>
          <h2
            id={TITLE_ID}
            tabIndex={-1}
            className="mt-2 rounded-lg text-2xl font-semibold text-ink focus:outline-none focus-visible:outline-3 focus-visible:outline-offset-4 focus-visible:outline-accent sm:text-3xl"
          >
            {t("developmentGoals.sectionTitle")}
          </h2>
          <SectionChips
            label={`${t("developmentGoals.sectionTitle")}: ${t("goalCentre.sectionCounters")}`}
            chips={[
              { key: "drafts", text: t("goalCentre.counters.drafts", { count: counters.drafts }) },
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
            label={`${t("developmentGoals.sectionTitle")}: ${t("goalCentre.progressCounters")}`}
            items={progressItems(counters, {
              toStart: t("goalCentre.progressTotals.toStart"),
              ongoing: t("goalCentre.progressTotals.ongoing"),
              completed: t("goalCentre.progressTotals.completed"),
              cancelled: t("goalCentre.progressTotals.cancelled"),
            })}
          />
        </div>
      </div>

      {/* G3-03: draft wording; the final PL/EN text waits for HR (Q-07). */}
      <div className="mt-6 max-w-3xl space-y-3 leading-relaxed text-ink-soft">
        <p>{t("developmentGoals.intro.purpose")}</p>
        <p>{t("developmentGoals.intro.instructions")}</p>
        <p>{t.rich("developmentGoals.intro.resources", { link: (chunks) => <HelpLink>{chunks}</HelpLink> })}</p>
      </div>

      {isSent && <Notice>{t("developmentGoals.documentSent")}</Notice>}
      {part3?.canChange && part3.wasSent && <Notice>{t("developmentGoals.sentNotice")}</Notice>}

      <div className="mt-6">
        <NextIntlClientProvider messages={clientMessages}>
          <DevelopmentGoalList
            headingId={TITLE_ID}
            goals={(part3?.goals ?? []).map(toItem)}
            context={context}
            documentId={part3?.documentId ?? null}
            canChange={part3?.canChange ?? false}
            wasSent={part3?.wasSent ?? false}
            canUpdateProgress={part3?.canUpdateProgress ?? false}
          />
        </NextIntlClientProvider>
      </div>
    </Panel>
  );
}

type RingLabels = Record<"toStart" | "ongoing" | "completed" | "cancelled", string>;

/** G3-04 progress counters; [ZAŁ] eGEDP's orange / yellow / green / grey mapped onto the brand palette. */
function progressItems(counters: DevelopmentGoalCounters, label: RingLabels): CounterItem[] {
  return [
    { key: "toStart", label: label.toStart, value: counters.progress.DO_ROZPOCZECIA, tone: "border-brand-orange/70" },
    { key: "ongoing", label: label.ongoing, value: counters.progress.W_TRAKCIE, tone: "border-brand-magenta/60" },
    { key: "completed", label: label.completed, value: counters.progress.UKONCZONY, tone: "border-accent" },
    { key: "cancelled", label: label.cancelled, value: counters.cancelled },
  ];
}

/** The client never needs the document id of a goal: the list gets it once. */
function toItem(goal: DevelopmentGoalView): DevelopmentGoalItem {
  return {
    id: goal.id,
    competencyId: goal.competencyId,
    competencyCustom: goal.competencyCustom,
    developmentAreaId: goal.developmentAreaId,
    actionTitle: goal.actionTitle,
    actionDescription: goal.actionDescription,
    startDate: goal.startDate,
    endDate: goal.endDate,
    progress: goal.progress,
    state: goal.state,
    changedByManager: goal.changedByManager,
  };
}
