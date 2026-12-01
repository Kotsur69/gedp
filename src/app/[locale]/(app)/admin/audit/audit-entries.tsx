import { getLocale, getTranslations } from "next-intl/server";
import { CheckIcon } from "@/components/shell/icons";
import { diffSnapshots, previewValue, type AuditDiffRow } from "@/domain/audit-log";
import { formatDateTime } from "@/i18n/format";
import type { AuditListItem, PersonRef } from "@/server/audit-log";
import { changeLabels, type ChangeLabels } from "./change-labels";

// The entries of the audit log viewer (HR-09), newest first. Server-rendered and READ-ONLY: no
// buttons, no forms, no actions - an entry can be read, never changed. Snapshots are rendered as
// text (React escapes it), never as HTML, and long values are cut on the server before rendering.

const DD = "mt-0.5 text-ink";
const DT = "text-xs font-semibold tracking-[0.06em] text-ink-soft uppercase";

type Translate = Awaited<ReturnType<typeof getTranslations<"admin.audit">>>;

function Person({ person, fallback }: { person: PersonRef | null; fallback: string }) {
  if (!person) return <span className="text-ink-soft">{fallback}</span>;
  return (
    <>
      {person.name} <span className="font-semibold tabular-nums">({person.amei})</span>
    </>
  );
}

function Value({ value, t }: { value: unknown; t: Translate }) {
  const preview = previewValue(value);
  if (preview.text === null) {
    return (
      <span className="text-ink-soft">
        <span aria-hidden="true">—</span>
        <span className="sr-only">{t("noValue")}</span>
      </span>
    );
  }
  return (
    <span className="break-words whitespace-pre-wrap">
      {preview.text}
      {preview.hiddenItems > 0 && <span className="text-ink-soft"> {t("moreItems", { count: preview.hiddenItems })}</span>}
      {preview.truncated && <span className="text-ink-soft"> {t("truncated")}</span>}
    </span>
  );
}

function DiffTable({ rows, t }: { rows: readonly AuditDiffRow[]; t: Translate }) {
  return (
    <div className="mt-3 overflow-x-auto rounded-xl border border-line">
      <table className="w-full min-w-[36rem] border-collapse text-left text-sm">
        <caption className="sr-only">{t("diffCaption")}</caption>
        <thead>
          <tr className="border-b border-line-strong text-xs tracking-[0.06em] text-ink-soft uppercase">
            <th scope="col" className="w-1/4 px-3 py-2 font-semibold">
              {t("field")}
            </th>
            <th scope="col" className="px-3 py-2 font-semibold">
              {t("before")}
            </th>
            <th scope="col" className="px-3 py-2 font-semibold">
              {t("after")}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              key={row.key}
              className={`border-b border-line align-top last:border-0 ${row.changed ? "bg-notice-surface/60" : ""}`}
            >
              <th scope="row" className="px-3 py-2 font-mono text-xs font-normal break-all text-ink">
                <span className="flex items-start gap-1.5">
                  {row.changed ? (
                    <CheckIcon className="mt-0.5 size-3.5 shrink-0 text-notice" />
                  ) : (
                    <span aria-hidden="true" className="size-3.5 shrink-0" />
                  )}
                  <span>
                    {row.key || t("wholeValue")}
                    {row.changed && <span className="sr-only"> ({t("changed")})</span>}
                  </span>
                </span>
              </th>
              <td className="px-3 py-2 text-ink-soft">
                <Value value={row.before} t={t} />
              </td>
              <td className={`px-3 py-2 ${row.changed ? "font-semibold text-ink" : "text-ink-soft"}`}>
                <Value value={row.after} t={t} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Entry({ item, t, labels, when }: { item: AuditListItem; t: Translate; labels: ChangeLabels; when: string }) {
  const rows = diffSnapshots(item.before, item.after);
  const changedCount = rows.filter((row) => row.changed).length;
  return (
    <li className="rounded-2xl border border-line bg-surface p-4 sm:p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <p className="font-semibold text-ink">
          {labels.entity(item.entity)}
          <span aria-hidden="true" className="px-1.5 text-ink-soft">
            ·
          </span>
          <span className="text-accent">{labels.action(item.action)}</span>
        </p>
        <time dateTime={item.createdAt.toISOString()} className="text-sm text-ink-soft tabular-nums">
          {when}
        </time>
      </div>
      <dl className="mt-3 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-3">
        <div>
          <dt className={DT}>{t("actor")}</dt>
          <dd className={DD}>
            <Person person={item.actor} fallback={t("system")} />
          </dd>
        </div>
        <div>
          <dt className={DT}>{t("affectedEmployee")}</dt>
          <dd className={DD}>
            <Person person={item.subject} fallback="—" />
          </dd>
        </div>
        <div>
          <dt className={DT}>{t("record")}</dt>
          <dd className={`${DD} font-mono text-xs break-all`}>
            {item.entity} #{item.entityId}
          </dd>
        </div>
      </dl>
      {rows.length > 0 ? (
        <details className="group mt-3">
          <summary className="inline-flex min-h-11 cursor-pointer items-center rounded-lg font-semibold text-accent underline-offset-4 hover:underline focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent">
            <span className="group-open:hidden">{t("showDiff", { count: changedCount })}</span>
            <span className="hidden group-open:inline">{t("hideDiff")}</span>
          </summary>
          <DiffTable rows={rows} t={t} />
        </details>
      ) : (
        <p className="mt-3 text-sm text-ink-soft">{t("noSnapshot")}</p>
      )}
    </li>
  );
}

type AuditEntriesProps = { items: readonly AuditListItem[] };

export async function AuditEntries({ items }: AuditEntriesProps) {
  const [t, labels, locale] = await Promise.all([getTranslations("admin.audit"), changeLabels(), getLocale()]);
  if (items.length === 0) {
    return <p className="mt-2 rounded-2xl border border-dashed border-line-strong p-6 text-ink-soft">{t("empty")}</p>;
  }
  return (
    <ol aria-label={t("listLabel")} className="mt-2 grid gap-3">
      {items.map((item) => (
        <Entry key={item.id} item={item} t={t} labels={labels} when={formatDateTime(item.createdAt, locale)} />
      ))}
    </ol>
  );
}
