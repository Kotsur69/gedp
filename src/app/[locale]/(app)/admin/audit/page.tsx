import { Suspense } from "react";
import type { Metadata } from "next";
import Link from "next/link";
import { forbidden } from "next/navigation";
import { NextIntlClientProvider } from "next-intl";
import { getMessages, getTranslations } from "next-intl/server";
import { ChevronLeftIcon, InfoIcon } from "@/components/shell/icons";
import { listAuditEntries, loadAuditChangeTypes, loadAuditPeople, parseAuditFilters } from "@/server/audit-log";
import { requireEmployee } from "@/server/current-employee";
import { db } from "@/server/db";
import { AuditEntries } from "./audit-entries";
import { AuditFiltersForm, PEOPLE_OPTIONS_ID } from "./audit-filters";
import { AuditPagination } from "./audit-pagination";
import { EmployeeDataExport } from "./employee-data-export";

// HR panel, audit log (HR-09 + SEC-04 export): who changed what, when, about whom, with the before /
// after of every change. HR only: anyone else gets the 403 boundary ([locale]/forbidden.tsx). READ-ONLY: the
// page renders entries and has no way to change one (the database also revokes UPDATE / DELETE on
// audit_log). Filters live in the URL (GET form). When the "affected employee" filter names a real
// person, HR can export all of that person's data (GDPR access request) - itself an audited action.
// There is no deletion here: the retention period is still open (Q-12).

type SearchParams = Record<string, string | string[] | undefined>;
type AuditPageProps = { searchParams: Promise<SearchParams> };

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations();
  return { title: t("header.screen", { app: t("common.appName"), screen: t("admin.audit.title") }) };
}

export default async function AuditPage({ searchParams }: AuditPageProps) {
  const t = await getTranslations("common");
  return (
    <Suspense fallback={<p className="text-ink-soft">{t("loading")}</p>}>
      <GuardedAudit searchParams={searchParams} />
    </Suspense>
  );
}

async function GuardedAudit({ searchParams }: AuditPageProps) {
  const viewer = await requireEmployee();
  if (!viewer.isHrAdmin) forbidden();

  const filters = parseAuditFilters(await searchParams);
  const [list, changeTypes, people, t] = await Promise.all([
    listAuditEntries(db(), viewer, filters),
    loadAuditChangeTypes(db(), viewer),
    loadAuditPeople(db(), viewer),
    getTranslations("admin"),
  ]);

  // The client part gets only the messages it renders.
  const { admin } = await getMessages();
  const clientMessages = { admin: { audit: admin.audit, export: admin.export } };

  return (
    <section
      aria-labelledby="screen-title"
      className="rounded-3xl border border-surface/90 bg-surface/75 p-6 shadow-card backdrop-blur-xl sm:p-8"
    >
      <Link
        href="/admin"
        className="inline-flex min-h-11 items-center gap-1 rounded-lg font-semibold text-accent underline-offset-4 hover:underline focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        <ChevronLeftIcon className="size-4" />
        {t("title")}
      </Link>
      <h1 id="screen-title" className="mt-2 text-2xl font-semibold text-ink sm:text-3xl">
        {t("audit.title")}
      </h1>
      <p className="mt-2 max-w-prose text-ink-soft">{t("audit.intro")}</p>
      <p className="mt-3 inline-flex items-center gap-2 rounded-xl bg-canvas px-3 py-2 text-sm text-ink-soft">
        <InfoIcon className="size-4 shrink-0 text-accent" />
        {t("audit.readOnlyNote")}
      </p>

      <datalist id={PEOPLE_OPTIONS_ID}>
        {people.map((person) => (
          <option key={person.amei} value={person.amei} label={`${person.name} (${person.amei})`} />
        ))}
      </datalist>
      <AuditFiltersForm filters={filters} changeTypes={changeTypes} />

      {list.affected && (
        <NextIntlClientProvider messages={clientMessages}>
          <EmployeeDataExport amei={list.affected.amei} name={list.affected.name} />
        </NextIntlClientProvider>
      )}

      {list.problems.length > 0 && (
        <ul role="alert" className="mt-6 grid gap-1 rounded-xl bg-notice-surface px-4 py-3 text-sm font-semibold text-notice">
          {list.problems.map((problem) => (
            <li key={problem}>{t(`audit.problems.${problem}`)}</li>
          ))}
        </ul>
      )}

      <p role="status" className="mt-6 text-sm font-semibold text-ink-soft tabular-nums">
        {t("audit.results", { count: list.total })}
      </p>
      <AuditEntries items={list.items} />
      <AuditPagination filters={filters} page={list.page} pageCount={list.pageCount} />
    </section>
  );
}
