import { Suspense } from "react";
import type { Metadata } from "next";
import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { ChevronRightIcon } from "@/components/shell/icons";
import type { Locale } from "@/i18n/config";
import { requireEmployee } from "@/server/current-employee";
import { getSelectedCycle } from "@/server/cycles";
import { db } from "@/server/db";
import { findOwnDocumentId, loadDocumentSheet } from "@/server/document-sheet";
import { Panel } from "../goal-centre/goal-centre-ui";
import { DocumentSheetView } from "./document-sheet-view";

// v2-18: the signed-in person's own document for the year chosen in the header (the home tile
// "Dokument" opens it). Before the document exists - Goal Centre creates it on first open in an
// open cycle - the page says so and points there; a view-only year without one just says so.
// Per-person data, so it renders inside Suspense (cacheComponents).

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations();
  return { title: t("header.screen", { app: t("common.appName"), screen: t("document.title") }) };
}

export default async function OwnDocumentPage() {
  const t = await getTranslations("common");
  return (
    <Suspense fallback={<p className="text-ink-soft">{t("loading")}</p>}>
      <OwnDocument />
    </Suspense>
  );
}

async function OwnDocument() {
  const [viewer, cycle, locale, t] = await Promise.all([
    requireEmployee(),
    getSelectedCycle(),
    getLocale(),
    getTranslations(),
  ]);
  const documentId = cycle ? await findOwnDocumentId(db(), viewer.id, cycle.year) : null;
  if (documentId !== null) {
    // The owner may always view their own document, so the permission check inside cannot refuse.
    const sheet = await loadDocumentSheet(db(), viewer, documentId);
    return <DocumentSheetView sheet={sheet} locale={locale as Locale} />;
  }
  // Goal Centre creates the document only in an open cycle; a view-only year without one stays so.
  let emptyText = t("goalCentre.noCycle");
  if (cycle) {
    emptyText = cycle.isReadOnly
      ? t("document.noDocumentReadOnly", { year: cycle.year })
      : t("document.noDocument", { year: cycle.year });
  }
  return (
    <Panel labelledBy="document-title">
      {cycle && (
        <p className="text-xs font-semibold tracking-wider text-accent uppercase">
          {t("glossary.cycleYear", { year: cycle.year })}
        </p>
      )}
      <h1 id="document-title" className="mt-2 text-3xl font-semibold text-ink sm:text-4xl">
        {t("document.heading")}
      </h1>
      <p className="mt-3 max-w-2xl text-ink-soft">{emptyText}</p>
      {cycle && !cycle.isReadOnly && (
        <Link
          href="/goal-centre"
          className="mt-4 inline-flex min-h-11 items-center gap-1 rounded-lg font-semibold text-accent underline-offset-4 hover:underline focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          {t("document.openGoalCentre")}
          <ChevronRightIcon className="size-4" />
        </Link>
      )}
    </Panel>
  );
}
