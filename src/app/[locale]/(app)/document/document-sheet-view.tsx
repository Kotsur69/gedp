import { getTranslations } from "next-intl/server";
import { BrandLogo } from "@/components/brand-logo";
import { StatusHistoryList } from "@/components/workflow/document-status-panel";
import { DOCUMENT_STATUS_TONE } from "@/components/workflow/status-tone";
import type { Locale } from "@/i18n/config";
import type { DocumentSheet } from "@/server/document-sheet";
import { Panel } from "../goal-centre/goal-centre-ui";
import { DevelopmentPlanPart, GroupGoalsPart, PerformanceGoalsPart } from "./document-parts";
import { DocumentSection, Field, Fields } from "./document-section";
import { PrintButton } from "./print-button";
import { RatingPart } from "./rating-part";

// v2-18 document page (M4 minus "Roles & responsibilities", D16): who and which cycle, then one
// accordion section per part. On screen only the person's section starts open; printing opens all
// (print-button.tsx). Paper (globals.css "Document print"): A4, the brand header below instead of
// the app shell, each goal part on its own sheet, black text on white.

const PRINT_HINT_ID = "document-print-hint";

/** Brand header that replaces the app header on paper. */
function PrintBrandHeader({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div className="document-print-brand hidden print:block">
      <div className="flex items-center justify-between gap-6 pb-3">
        <BrandLogo className="h-10 w-auto" />
        <div className="text-right">
          <p className="text-lg leading-tight font-semibold">{title}</p>
          <p className="text-sm">{subtitle}</p>
        </div>
      </div>
      <div aria-hidden="true" className="h-1 bg-(image:--am-gradient)" />
    </div>
  );
}

function StatusChip({ status, text }: { status: DocumentSheet["status"]; text: string }) {
  return (
    <span className={`inline-block rounded-lg border px-2.5 py-0.5 text-sm font-semibold ${DOCUMENT_STATUS_TONE[status]}`}>
      {text}
    </span>
  );
}

export async function DocumentSheetView({ sheet, locale }: { sheet: DocumentSheet; locale: Locale }) {
  const t = await getTranslations();
  const { owner, cycle } = sheet;
  const notSet = t("performanceGoals.notSet");
  const statusText = t(`glossary.documentStatus.${sheet.status}`);
  const cycleYear = t("glossary.cycleYear", { year: cycle.year });
  const acknowledgedCount = sheet.groupGoals.filter((goal) => goal.acknowledgedAt !== null).length;
  const { rating } = sheet;
  const ratingMeta =
    rating === null
      ? t("rating.notRatedYet")
      : rating.noRating
        ? t("rating.noRating")
        : t("rating.badge", {
            performance: rating.performanceRating ?? t("rating.badgeEmpty"),
            potential: rating.potentialRating ?? t("rating.badgeEmpty"),
          });

  return (
    <div className="document-sheet flex flex-col gap-4">
      <PrintBrandHeader title={t("document.heading")} subtitle={`${owner.fullName} · ${cycleYear}`} />

      <div className="print:hidden">
        <Panel labelledBy="document-title">
          <div className="flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between">
            <div className="min-w-0">
              <p className="text-xs font-semibold tracking-wider text-accent uppercase">{cycleYear}</p>
              <h1 id="document-title" className="mt-2 text-3xl font-semibold text-ink sm:text-4xl">
                {t("document.heading")}
              </h1>
              <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-2 text-ink-soft">
                <span className="font-semibold break-words text-ink">{owner.fullName}</span>
                <StatusChip status={sheet.status} text={statusText} />
              </p>
              <p className="mt-3 text-sm text-ink-soft">{t("document.readOnly")}</p>
            </div>
            <div className="flex flex-col items-start gap-2 sm:items-end">
              <PrintButton label={t("document.print")} hintId={PRINT_HINT_ID} />
              <p id={PRINT_HINT_ID} className="max-w-xs text-xs leading-relaxed text-ink-soft sm:text-right">
                {t("document.printHint")}
              </p>
            </div>
          </div>
        </Panel>
      </div>

      <DocumentSection
        headingId="document-owner"
        title={t("document.ownerHeading", { name: owner.fullName, amei: owner.amei })}
        isOpen
      >
        <Fields>
          <Field label={t("document.position")}>{owner.position ?? notSet}</Field>
          <Field label={t("document.department")}>{owner.department ?? notSet}</Field>
          <Field label={t("document.manager")}>{owner.managerName ?? notSet}</Field>
          <Field label={t("document.cycle")}>{`${cycleYear} (${t(`glossary.cycleStatus.${cycle.status}`)})`}</Field>
          <Field label={t("document.status")}>
            <StatusChip status={sheet.status} text={statusText} />
          </Field>
        </Fields>
      </DocumentSection>

      <DocumentSection
        headingId="document-group-goals"
        title={t("document.groupGoals")}
        meta={t("goalCentre.counters.acknowledged", { count: acknowledgedCount })}
      >
        <GroupGoalsPart goals={sheet.groupGoals} locale={locale} />
      </DocumentSection>

      <DocumentSection
        headingId="document-performance-goals"
        title={t("document.performanceGoals")}
        meta={t("document.goalCount", { count: sheet.performanceGoals.length })}
        breaksPage
      >
        <PerformanceGoalsPart
          goals={sheet.performanceGoals}
          cancelled={sheet.cancelledPerformanceGoals}
          targetTypes={sheet.targetTypes}
          locale={locale}
        />
      </DocumentSection>

      <DocumentSection
        headingId="document-development-plan"
        title={t("document.developmentPlan")}
        meta={t("document.goalCount", { count: sheet.developmentGoals.length })}
        breaksPage
      >
        <DevelopmentPlanPart
          goals={sheet.developmentGoals}
          cancelled={sheet.cancelledDevelopmentGoals}
          context={sheet.developmentContext}
          locale={locale}
        />
      </DocumentSection>

      <DocumentSection headingId="document-ratings" title={t("document.ratings")} meta={ratingMeta} breaksPage>
        <RatingPart rating={sheet.rating} locale={locale} />
      </DocumentSection>

      <DocumentSection headingId="document-status-history" title={t("document.statusHistory")}>
        <StatusHistoryList history={sheet.history} />
      </DocumentSection>
    </div>
  );
}
