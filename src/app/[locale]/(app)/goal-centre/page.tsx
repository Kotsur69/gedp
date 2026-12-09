import { Suspense } from "react";
import type { Metadata } from "next";
import { NextIntlClientProvider } from "next-intl";
import { getLocale, getMessages, getTranslations } from "next-intl/server";
import { DocumentStatusPanel } from "@/components/workflow/document-status-panel";
import { developmentGoalCounters } from "@/domain/development-goal";
import { performanceGoalCounters } from "@/domain/performance-goal";
import type { Locale } from "@/i18n/config";
import { formatDate } from "@/i18n/format";
import { requireEmployee } from "@/server/current-employee";
import { getSelectedCycle } from "@/server/cycles";
import { db } from "@/server/db";
import { loadDevelopmentGoalContext, loadDevelopmentGoals } from "@/server/development-goals";
import { getVisibleTabs } from "@/server/navigation";
import { loadPackageDiff } from "@/server/package-diff";
import { countCopyableGoals } from "@/server/performance-goal-copy";
import { loadGoalFormContext, loadPerformanceGoals } from "@/server/performance-goals";
import { loadDocumentWorkflow } from "@/server/workflow";
import {
  aggregateCounters,
  BHP_COMMITMENT_MAX_LENGTH,
  ensureOwnDocument,
  groupGoalCounters,
  loadGroupGoals,
  loadGroupGoalTemplates,
  type GroupGoalView,
  type SectionCounters,
} from "@/server/group-goals";
import { DevelopmentSection } from "./development/development-section";
import { CounterRings, Notice, Panel, SectionChips, ViewSwitch } from "./goal-centre-ui";
import { GroupGoalCards, type GroupGoalCardData } from "./group-goal-cards";
import { PerformanceSection } from "./performance/performance-section";
import { ScrollToHash } from "./scroll-to-hash";

// Goal Centre ("Centrum celów", G1-01..12, WF-23) for the cycle year picked in the header.
// The person's own document is created as SZKIC on first open of an open cycle. All three parts
// live here (v2-08, M5): Part 1 (Group goals), Part 2 (performance goals) and Part 3 (development
// goals), each with its own cards; a Part 2 / Part 3 goal opens in a drawer without leaving the page.
// The old /goal-centre/performance and /goal-centre/development URLs redirect to the sections'
// anchors (next.config.ts). Every part passes its counters to the top bar.

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations();
  return { title: t("header.screen", { app: t("common.appName"), screen: t("glossary.goalCentre") }) };
}

export default async function GoalCentrePage() {
  const t = await getTranslations("common");
  return (
    <Suspense fallback={<p className="text-ink-soft">{t("loading")}</p>}>
      <GoalCentre />
    </Suspense>
  );
}

// The N+1 counter keeps the warm tint the author circled on S06.
const TOTAL_TONES = {
  drafts: "border-line-strong",
  addedToPlan: "border-accent/50",
  changedByManager: "border-brand-orange/60 bg-notice-surface",
} as const;

async function GoalCentre() {
  const [viewer, selected, locale, t, tabs] = await Promise.all([
    requireEmployee(),
    getSelectedCycle(),
    getLocale(),
    getTranslations(),
    getVisibleTabs(),
  ]);
  // WF-20: the "Moje cele | Mój zespół" switch only for people with a team (same rule as the tab).
  const hasTeam = tabs.includes("myTeam");
  const cycle = selected
    ? await db().cycle.findUnique({ where: { year: selected.year }, select: { id: true, year: true, status: true, requiredWeightSum: true } })
    : null;
  if (!cycle) {
    return (
      <Panel labelledBy="goal-centre-title">
        <h1 id="goal-centre-title" className="text-3xl font-semibold text-ink">
          {t("glossary.goalCentre")}
        </h1>
        <p className="mt-3 text-ink-soft">{t("goalCentre.noCycle")}</p>
      </Panel>
    );
  }

  const document = await ensureOwnDocument(db(), viewer, cycle);
  // One round of reads for the whole page; only the Part 2 form context waits for the goals, since
  // it keeps the target types they use even when HR has deactivated them.
  const [part1, part2, part3, workflow, developmentContext, copyable, diff] = await Promise.all([
    document
      ? loadGroupGoals(db(), viewer, document.id, cycle.status)
      : loadGroupGoalTemplates(db(), cycle.id).then((goals) => ({
          documentId: null,
          status: null,
          canChange: false,
          goals,
        })),
    document ? loadPerformanceGoals(db(), viewer, document.id, cycle.status) : null,
    document ? loadDevelopmentGoals(db(), viewer, document.id, cycle.status) : null,
    document ? loadDocumentWorkflow(db(), viewer, document.id, cycle.status) : null,
    loadDevelopmentGoalContext(db(), cycle),
    countCopyableGoals(db(), viewer, cycle.year),
    // v2-13: only once N+1 has sent changes (ZMIENIONY_PRZEZ_N1); never a trace of an unsent draft (D5).
    document ? loadPackageDiff(db(), viewer, document.id) : null,
  ]);
  const usedTypeIds = (part2?.goals ?? []).flatMap((goal) => (goal.targetTypeId === null ? [] : [goal.targetTypeId]));
  const performanceContext = await loadGoalFormContext(db(), cycle.year, usedTypeIds);

  const groupCounters = groupGoalCounters(part1.goals);
  const performanceCounters = part2?.counters ?? performanceGoalCounters([]);
  const developmentCounters = part3?.counters ?? developmentGoalCounters([]);
  // Parts 2 and 3: "Nie dodane do planu" counts as a draft, "Dodane do planu" feeds the top bar's
  // "done" (see SectionCounters).
  const performanceSection: SectionCounters = {
    drafts: performanceCounters.notInPlan,
    done: performanceCounters.inPlan,
    changedByManager: performanceCounters.changedByManager,
  };
  const developmentSection: SectionCounters = {
    drafts: developmentCounters.drafts,
    done: developmentCounters.inPlan,
    changedByManager: developmentCounters.changedByManager,
  };
  const totals = aggregateCounters([groupCounters, performanceSection, developmentSection]);
  const isReadOnly = cycle.status !== "OTWARTY";
  const isSent = part1.status !== null && !isReadOnly && !part1.canChange;

  // The client part gets only the messages it renders.
  const { groupGoals, common } = await getMessages();
  const clientMessages = {
    groupGoals,
    common: { close: common.close, edit: common.edit, save: common.save, cancel: common.cancel },
  };

  return (
    <div className="flex flex-col gap-6">
      <Panel labelledBy="goal-centre-title">
        <div className="flex flex-col gap-6 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="text-xs font-semibold tracking-wider text-accent uppercase">
              {t("glossary.cycleYear", { year: cycle.year })}
            </p>
            <h1 id="goal-centre-title" className="mt-2 text-3xl font-semibold text-ink sm:text-4xl">
              {t("glossary.goalCentre")}
            </h1>
            <p className="mt-1 text-sm font-semibold text-ink-soft">{t("goalCentre.myGoals")}</p>
          </div>
          <div className="flex flex-col items-start gap-5 sm:items-end">
            {hasTeam && (
              <ViewSwitch
                active="mine"
                label={t("goalCentre.viewSwitch")}
                labels={{ mine: t("goalCentre.myGoals"), team: t("goalCentre.myTeam") }}
              />
            )}
            <CounterRings
              label={t("goalCentre.allParts")}
              items={[
                { key: "drafts", label: t("goalCentre.totals.drafts"), value: totals.drafts, tone: TOTAL_TONES.drafts },
                {
                  key: "addedToPlan",
                  label: t("goalCentre.totals.addedToPlan"),
                  value: totals.done,
                  tone: TOTAL_TONES.addedToPlan,
                },
                {
                  key: "changedByManager",
                  label: t("goalCentre.totals.changedByManager"),
                  value: totals.changedByManager,
                  tone: TOTAL_TONES.changedByManager,
                },
              ]}
            />
          </div>
        </div>
        {/* Once for all three parts (v2-08): a closed year is view only everywhere. */}
        {isReadOnly && <Notice>{t("goalCentre.viewOnlyNotice")}</Notice>}
      </Panel>

      {/* WF-01..06: status, "Wyślij do walidacji" with what is missing, and the history. */}
      {workflow && <DocumentStatusPanel workflow={workflow} titleId="document-status-title" />}

      <Panel labelledBy="group-goals-title">
        <h2 id="group-goals-title" className="text-2xl font-semibold text-ink">
          {t("groupGoals.sectionTitle")}
        </h2>
        <SectionChips
          label={t("goalCentre.sectionCounters")}
          chips={[
            { key: "drafts", text: t("goalCentre.counters.drafts", { count: groupCounters.drafts }) },
            { key: "acknowledged", text: t("goalCentre.counters.acknowledged", { count: groupCounters.done }) },
            {
              key: "changedByManager",
              text: t("goalCentre.counters.changedByManager", { count: groupCounters.changedByManager }),
            },
          ]}
        />
        <p className="mt-4 max-w-3xl leading-relaxed text-ink-soft">{t("groupGoals.sectionDescription")}</p>
        {isSent && <Notice>{t("groupGoals.documentSent")}</Notice>}
        <div className="mt-6">
          {part1.goals.length === 0 ? (
            <p className="text-ink-soft">{t("groupGoals.noTemplates")}</p>
          ) : (
            <NextIntlClientProvider messages={clientMessages}>
              <GroupGoalCards
                goals={part1.goals.map((goal) => toCardData(goal, t(`glossary.groupGoalTypes.${goal.type}`), locale))}
                documentId={part1.documentId}
                canChange={part1.canChange}
                commitmentMaxLength={BHP_COMMITMENT_MAX_LENGTH}
              />
            </NextIntlClientProvider>
          )}
        </div>
      </Panel>

      <PerformanceSection
        part2={part2}
        context={performanceContext}
        // Sent once = sent for the whole document; Part 3 already read it from the status history.
        wasSent={part3?.wasSent ?? false}
        copyable={copyable}
        isReadOnly={isReadOnly}
        diff={diff}
        requiredWeightSum={cycle.requiredWeightSum}
      />

      <DevelopmentSection part3={part3} context={developmentContext} isReadOnly={isReadOnly} />
      <ScrollToHash />
    </div>
  );
}

function toCardData(goal: GroupGoalView, title: string, locale: Locale): GroupGoalCardData {
  return {
    templateId: goal.templateId,
    type: goal.type,
    title,
    content: locale === "en" ? goal.contentEn : goal.contentPl,
    acknowledgedOn: goal.acknowledgedAt ? formatDate(goal.acknowledgedAt, locale) : null,
    commitment: goal.commitment,
  };
}
