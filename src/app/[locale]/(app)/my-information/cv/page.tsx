import { Suspense } from "react";
import type { Metadata } from "next";
import Link from "next/link";
import { NextIntlClientProvider } from "next-intl";
import { getLocale, getMessages, getTranslations } from "next-intl/server";
import { CheckIcon, ChevronLeftIcon, IdCardIcon } from "@/components/shell/icons";
import { CV_SECTIONS, nativeLanguageIssue } from "@/domain/cv";
import type { Locale } from "@/i18n/config";
import { formatDate } from "@/i18n/format";
import { requireEmployee } from "@/server/current-employee";
import { loadOwnCv, type CvPerson } from "@/server/cv";
import { db } from "@/server/db";
import { Panel } from "../../goal-centre/goal-centre-ui";
import { CvCompleteButton } from "./cv-complete";
import { CvHeaderForm } from "./cv-header-form";
import { CvSectionEditor } from "./cv-section";

// v2-21 (NEXT-04; plan v2 D14/D15): "Moje informacje > CV" - the signed-in person's own CV editor.
// Header card: import data read-only (name, e-mail, position, department, manager) plus the fields
// the person types (address, phone, summary). Then the seven M2 sections as an accordion, the
// native-language warning above "Języki" (M2), and "Oznacz CV jako kompletne". Own data only: the
// loader is scoped by the session, nothing comes from the URL. Per-person data, so inside Suspense.
// The root layout hands the client only `errors`: the editor's client parts get the `cv` messages here.

const LINK =
  "inline-flex min-h-11 items-center gap-1 rounded-lg font-semibold text-accent underline-offset-4 hover:underline focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations();
  return { title: t("header.screen", { app: t("common.appName"), screen: t("cv.title") }) };
}

export default async function CvPage() {
  const t = await getTranslations("common");
  return (
    <Suspense fallback={<p className="text-ink-soft">{t("loading")}</p>}>
      <CvEditor />
    </Suspense>
  );
}

async function CvEditor() {
  const [viewer, locale, t, messages] = await Promise.all([
    requireEmployee(),
    getLocale(),
    getTranslations(),
    getMessages(),
  ]);
  const cv = await loadOwnCv(db(), viewer);
  const { profile } = cv;
  const nativeIssue = nativeLanguageIssue(cv.sections.language.map((entry) => ({ level: entry.values.level ?? null })));
  const lastUpdated = profile.updatedAt
    ? t("cv.lastUpdated", { date: formatDate(profile.updatedAt, locale as Locale) })
    : t("cv.neverUpdated");

  return (
    <NextIntlClientProvider messages={{ cv: messages.cv }}>
      <div className="flex flex-col gap-6">
        <Panel labelledBy="screen-title">
          <Link href="/my-information" className={LINK}>
            <ChevronLeftIcon className="size-4" />
            {t("nav.myInformation")}
          </Link>
          <div className="mt-2 flex flex-wrap items-center gap-4">
            <span
              aria-hidden="true"
              className="flex size-12 shrink-0 items-center justify-center rounded-2xl bg-(image:--am-gradient) text-on-brand shadow-panel"
            >
              <IdCardIcon className="size-6" />
            </span>
            <h1 id="screen-title" className="text-3xl font-semibold text-ink sm:text-4xl">
              {t("cv.title")}
            </h1>
          </div>
          <p className="mt-3 max-w-2xl text-ink-soft">{t("cv.intro")}</p>
          <p className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-sm font-semibold text-ink-soft">
            <span>{lastUpdated}</span>
            {profile.completedAt && (
              <span className="inline-flex items-center gap-1.5 text-accent">
                <CheckIcon className="size-4" />
                {t("cv.completedOn", { date: formatDate(profile.completedAt, locale as Locale) })}
              </span>
            )}
          </p>
        </Panel>

        <Panel labelledBy="cv-header-title">
          <h2 id="cv-header-title" className="text-xl font-semibold text-ink sm:text-2xl">
            {t("cv.header.title")}
          </h2>
          <ImportedDetails person={cv.person} />
          <div className="mt-6 border-t border-line pt-6">
            <CvHeaderForm initial={{ address: profile.address, phone: profile.phone, summary: profile.summary }} />
          </div>
        </Panel>

        <div className="flex flex-col gap-4">
          {CV_SECTIONS.map((section) => (
            <CvSectionEditor
              key={section}
              section={section}
              entries={cv.sections[section]}
              warning={section === "language" && nativeIssue ? t(`cv.native.${nativeIssue}`) : null}
            />
          ))}
        </div>

        <Panel labelledBy="cv-complete-title">
          <h2 id="cv-complete-title" className="text-xl font-semibold text-ink">
            {t("cv.complete.title")}
          </h2>
          <div className="mt-3">
            <CvCompleteButton key={nativeIssue ?? "ok"} isComplete={profile.completedAt !== null} />
          </div>
        </Panel>
      </div>
    </NextIntlClientProvider>
  );
}

async function ImportedDetails({ person }: { person: CvPerson }) {
  const t = await getTranslations("cv.header");
  const rows: readonly (readonly [string, string | null])[] = [
    [t("fullName"), person.fullName],
    [t("email"), person.email],
    [t("position"), person.position],
    [t("department"), person.department],
    [t("manager"), person.managerName],
  ];
  return (
    <div className="mt-4">
      <p className="text-xs font-semibold tracking-[0.08em] text-ink-soft uppercase">{t("fromImport")}</p>
      <dl className="mt-2 grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
        {rows.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="text-sm text-ink-soft">{label}</dt>
            <dd className="font-semibold break-words text-ink">{value ?? t("none")}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
