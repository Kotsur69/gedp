import { Suspense } from "react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getLocale, getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { requireEmployee } from "@/server/current-employee";
import { db } from "@/server/db";
import { loadDocumentSheet, type DocumentSheet } from "@/server/document-sheet";
import { isAccessError } from "@/server/permissions";
import { DocumentSheetView } from "../document-sheet-view";

// v2-18: any document the viewer may see (owner, N+1, substitute validator, N+2 and above, HR),
// opened from the team list or the team review page. Anyone else gets the same 404 as
// for an id that does not exist. Per-person data, so it renders inside Suspense (cacheComponents).

type Props = { params: Promise<{ documentId: string }> };

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations();
  return { title: t("header.screen", { app: t("common.appName"), screen: t("document.title") }) };
}

export default async function DocumentByIdPage({ params }: Props) {
  const t = await getTranslations("common");
  return (
    <Suspense fallback={<p className="text-ink-soft">{t("loading")}</p>}>
      <DocumentById params={params} />
    </Suspense>
  );
}

/** Route segment -> document id; anything that is not a plain positive integer is not found. */
function parseDocumentId(raw: string): number | null {
  return /^[1-9]\d{0,8}$/.test(raw) ? Number(raw) : null;
}

async function DocumentById({ params }: Props) {
  const documentId = parseDocumentId((await params).documentId);
  if (documentId === null) notFound();
  const [viewer, locale] = await Promise.all([requireEmployee(), getLocale()]);
  let sheet: DocumentSheet;
  try {
    sheet = await loadDocumentSheet(db(), viewer, documentId);
  } catch (error: unknown) {
    // View is the only action asked for, so this is always NotFoundError: missing or not visible.
    if (isAccessError(error)) notFound();
    throw error;
  }
  return <DocumentSheetView sheet={sheet} locale={locale as Locale} />;
}
