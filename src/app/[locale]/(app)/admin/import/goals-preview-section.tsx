"use client";

import { useTranslations } from "next-intl";
import { GOALS_IMPORT_DATA_TYPES } from "@/domain/goals-import";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "../export/form-styles";
import { GoalsChangeTable, GoalsErrorTable, SkippedTable } from "./goals-preview-tables";
import type { GoalsPreviewView } from "./goals-preview-view";

// Preview of a goals import (HR-11, HR-12): how many people and records the import writes, per data
// type, then errors, new, changed and skipped rows. Nothing is saved until "Zatwierdź import"; the
// confirm button is disabled while the file has blocking errors.

type GoalsPreviewSectionProps = {
  preview: GoalsPreviewView;
  isPending: boolean;
  onConfirm: () => void;
  onReject: () => void;
};

const STAT = "rounded-xl border border-line bg-canvas px-4 py-3";

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className={STAT}>
      <dt className="text-sm text-ink-soft">{label}</dt>
      <dd className="text-2xl font-semibold text-ink tabular-nums">{value}</dd>
    </div>
  );
}

export function GoalsPreviewSection({ preview, isPending, onConfirm, onReject }: GoalsPreviewSectionProps) {
  const t = useTranslations("admin.import");
  const tExport = useTranslations("admin.export");
  const { counts } = preview;
  const isBlocked = preview.fileErrors.length > 0;
  const hasWrites = counts.records > 0;

  return (
    <div className="mt-8 border-t border-line pt-6">
      <h2 className="text-xl font-semibold text-ink">{t("preview")}</h2>
      <p className="mt-1 text-ink-soft">{t("fileName", { name: preview.fileName })}</p>
      <p className="mt-2 rounded-xl bg-notice-surface px-4 py-3 text-notice">{t("nothingSaved")}</p>

      <dl className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label={t("goals.peopleCount")} value={counts.people} />
        <Stat label={t("goals.recordsCount")} value={counts.records} />
        <Stat label={t("goals.errorRows")} value={preview.errorRowCount} />
        <Stat label={t("goals.skippedCount")} value={counts.skipped} />
      </dl>

      <div className="mt-4 overflow-x-auto">
        <table className="w-full border-collapse text-sm sm:w-auto">
          <caption className="sr-only">{t("goals.byTypeCaption")}</caption>
          <thead>
            <tr>
              <th scope="col" className="border-b border-line px-3 py-2 text-left font-semibold text-ink">{tExport("table")}</th>
              <th scope="col" className="border-b border-line px-3 py-2 text-right font-semibold text-ink">{t("goals.newColumn")}</th>
              <th scope="col" className="border-b border-line px-3 py-2 text-right font-semibold text-ink">{t("goals.changedColumn")}</th>
            </tr>
          </thead>
          <tbody>
            {GOALS_IMPORT_DATA_TYPES.map((type) => (
              <tr key={type}>
                <th scope="row" className="border-b border-line px-3 py-2 text-left font-normal text-ink">
                  {tExport(`dataTypes.${type}.label`)}
                </th>
                <td className="border-b border-line px-3 py-2 text-right tabular-nums">{preview.byType[type].created}</td>
                <td className="border-b border-line px-3 py-2 text-right tabular-nums">{preview.byType[type].changed}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <ul className="mt-3 space-y-1 text-sm text-ink-soft">
        <li>{t("totalRows", { count: preview.totalRows })}</li>
        <li>{t("unchanged", { count: preview.unchangedCount })}</li>
        {counts.newDocuments > 0 && <li>{t("goals.newDocuments", { count: counts.newDocuments })}</li>}
      </ul>
      {counts.nonDraftDocuments > 0 && (
        <p className="mt-3 rounded-xl bg-notice-surface px-4 py-3 font-semibold text-notice">
          {t("goals.nonDraftWarning", { count: counts.nonDraftDocuments })}
        </p>
      )}

      {isBlocked && <GoalsErrorTable title={t("fileErrorsTitle")} issues={preview.fileErrors} total={preview.fileErrors.length} />}
      <GoalsErrorTable title={t("errorReasons", { count: counts.errors })} issues={preview.errors} total={counts.errors} />
      <GoalsChangeTable title={t("goals.newRecords", { count: counts.created })} rows={preview.created} total={counts.created} showChanges={false} />
      <GoalsChangeTable title={t("goals.changedRecords", { count: counts.changed })} rows={preview.changed} total={counts.changed} showChanges />
      <SkippedTable title={t("goals.skippedTitle", { count: counts.skipped })} rows={preview.skipped} total={counts.skipped} />

      <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:items-center">
        <button type="button" onClick={onConfirm} disabled={isBlocked || !hasWrites || isPending} className={PRIMARY_BUTTON}>
          {isPending ? t("confirming") : t("confirm")}
        </button>
        <button type="button" onClick={onReject} disabled={isPending} className={SECONDARY_BUTTON}>
          {t("rejectAll")}
        </button>
        <p className="text-sm text-ink-soft">{hasWrites ? t("goals.confirmHint") : t("goals.nothingToImport")}</p>
      </div>
    </div>
  );
}
