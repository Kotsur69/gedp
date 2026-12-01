import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { ChevronLeftIcon, ChevronRightIcon } from "@/components/shell/icons";
import type { AuditFilters } from "@/server/audit-log";

// Previous / next page links of the audit log viewer. Keeps the current filters in the URL and
// leaves out empty ones, so the links stay short and readable.

const FILTER_KEYS = ["actor", "employee", "from", "to", "type"] as const satisfies readonly (keyof AuditFilters)[];

export function auditListHref(filters: AuditFilters, page: number): string {
  const params = new URLSearchParams();
  for (const key of FILTER_KEYS) {
    if (filters[key]) params.set(key, filters[key]);
  }
  if (page > 1) params.set("page", String(page));
  const query = params.toString();
  return query ? `/admin/audit?${query}` : "/admin/audit";
}

const LINK =
  "inline-flex min-h-11 items-center gap-1 rounded-xl border border-line-strong bg-surface px-4 font-semibold text-ink transition duration-200 hover:border-accent hover:text-accent focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent motion-reduce:transition-none";

type AuditPaginationProps = { filters: AuditFilters; page: number; pageCount: number };

export async function AuditPagination({ filters, page, pageCount }: AuditPaginationProps) {
  if (pageCount <= 1) return null;
  const t = await getTranslations();
  return (
    <nav aria-label={t("admin.audit.pagination")} className="mt-6 flex flex-wrap items-center justify-between gap-3">
      {page > 1 ? (
        <Link href={auditListHref(filters, page - 1)} className={LINK}>
          <ChevronLeftIcon className="size-4" />
          {t("common.previous")}
        </Link>
      ) : (
        <span aria-hidden="true" />
      )}
      <p className="text-sm font-semibold text-ink-soft tabular-nums">{t("admin.audit.page", { page, pages: pageCount })}</p>
      {page < pageCount ? (
        <Link href={auditListHref(filters, page + 1)} className={LINK}>
          {t("common.next")}
          <ChevronRightIcon className="size-4" />
        </Link>
      ) : (
        <span aria-hidden="true" />
      )}
    </nav>
  );
}
