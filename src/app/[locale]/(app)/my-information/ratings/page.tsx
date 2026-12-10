import { Suspense } from "react";
import type { Metadata } from "next";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { getLocale, getTranslations } from "next-intl/server";
import { BarChartIcon, ChevronLeftIcon, ChevronRightIcon } from "@/components/shell/icons";
import type { Locale } from "@/i18n/config";
import { requireEmployee } from "@/server/current-employee";
import { db } from "@/server/db";
import { loadOwnRatings, type OwnRating } from "@/server/ratings";
import { RatingPart } from "../../document/rating-part";
import { Panel } from "../../goal-centre/goal-centre-ui";

// v2-20: "Moje informacje > Oceny" - the signed-in person's own ratings (v2-19), every cycle year,
// newest first; each year as on the document page (RatingPart). Own data only: the loader is scoped
// by the session, nothing comes from the URL. Per-person data, so it renders inside Suspense.

const LINK =
  "inline-flex min-h-11 items-center gap-1 rounded-lg font-semibold text-accent underline-offset-4 hover:underline focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations();
  return {
    title: t("header.screen", { app: t("common.appName"), screen: t("myInformation.ratingsPage.title") }),
  };
}

export default async function OwnRatingsPage() {
  const t = await getTranslations("common");
  return (
    <Suspense fallback={<p className="text-ink-soft">{t("loading")}</p>}>
      <OwnRatings />
    </Suspense>
  );
}

async function OwnRatings() {
  const [viewer, locale, t] = await Promise.all([requireEmployee(), getLocale(), getTranslations()]);
  const ratings = await loadOwnRatings(db(), viewer);
  return (
    <div className="flex flex-col gap-6">
      <Panel labelledBy="screen-title">
        <Link href="/my-information" className={LINK}>
          <ChevronLeftIcon className="size-4" />
          {t("nav.myInformation")}
        </Link>
        <h1 id="screen-title" className="mt-2 text-3xl font-semibold text-ink sm:text-4xl">
          {t("myInformation.ratingsPage.title")}
        </h1>
        <p className="mt-3 max-w-2xl text-ink-soft">{t("myInformation.ratingsPage.intro")}</p>
        {ratings.length === 0 && (
          <div className="mt-6 flex items-start gap-4 rounded-2xl border border-line bg-surface p-4 sm:p-5">
            <span
              aria-hidden="true"
              className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-canvas text-accent ring-1 ring-line"
            >
              <BarChartIcon className="size-6" />
            </span>
            <div>
              <p className="font-semibold text-ink">{t("myInformation.ratingsPage.empty")}</p>
              <p className="mt-1 text-sm text-ink-soft">{t("myInformation.ratingsPage.emptyHint")}</p>
            </div>
          </div>
        )}
      </Panel>
      {ratings.length > 0 && (
        <ol className="flex flex-col gap-6">
          {ratings.map((entry) => (
            <li key={entry.documentId}>
              <RatingYear entry={entry} locale={locale as Locale} />
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function RatingYear({ entry, locale }: { entry: OwnRating; locale: Locale }) {
  const t = useTranslations();
  const headingId = `rating-year-${entry.cycleYear}`;
  return (
    <Panel labelledBy={headingId}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h2 id={headingId} className="text-xl font-semibold text-ink sm:text-2xl">
          {t("glossary.cycleYear", { year: entry.cycleYear })}
        </h2>
        <Link href={`/document/${entry.documentId}`} className={LINK}>
          {t("myInformation.ratingsPage.openDocument", { year: entry.cycleYear })}
          <ChevronRightIcon className="size-4" />
        </Link>
      </div>
      <div className="mt-4">
        <RatingPart rating={entry.rating} locale={locale} />
      </div>
    </Panel>
  );
}
