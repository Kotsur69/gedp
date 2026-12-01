"use client";

import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { CheckIcon, DocumentIcon } from "@/components/shell/icons";
import type { ExportErrorCode } from "@/domain/data-export";
import { PRIMARY_BUTTON } from "../export/form-styles";
import { saveFile } from "../export/save-file";
import { exportEmployeeDataAction } from "./actions";

// "Export all data of this employee" (SEC-04, GDPR access request). Shown on the audit log viewer
// once the "affected employee" filter names a real person. One click = one audited .xlsx with all
// cycles and all parts; the server re-checks HR and writes the audit row before the file is sent.

type EmployeeDataExportProps = { amei: string; name: string };

export function EmployeeDataExport({ amei, name }: EmployeeDataExportProps) {
  const t = useTranslations("admin.audit");
  const tExport = useTranslations("admin.export");
  const [isPending, startTransition] = useTransition();
  const [failure, setFailure] = useState<ExportErrorCode | null>(null);
  const [downloaded, setDownloaded] = useState<string | null>(null);

  const runExport = () => {
    setFailure(null);
    setDownloaded(null);
    startTransition(async () => {
      try {
        const result = await exportEmployeeDataAction({ amei });
        if (!result.ok) return setFailure(result.code);
        saveFile(result.fileName, result.mimeType, result.base64);
        setDownloaded(result.fileName);
      } catch {
        setFailure("FAILED");
      }
    });
  };

  return (
    <section
      aria-labelledby="employee-export-title"
      className="mt-6 flex flex-col gap-4 rounded-2xl border border-accent/40 bg-canvas p-4 shadow-card sm:flex-row sm:items-center sm:justify-between sm:p-5"
    >
      <div className="flex items-start gap-3">
        <span aria-hidden="true" className="grid size-11 shrink-0 place-items-center rounded-xl bg-surface text-accent">
          <DocumentIcon className="size-6" />
        </span>
        <div>
          <h2 id="employee-export-title" className="font-semibold text-ink">
            {t("exportTitle", { name, amei })}
          </h2>
          <p className="mt-1 max-w-prose text-sm text-ink-soft">{t("exportHint")}</p>
          <div aria-live="polite">
            {failure && (
              <p role="alert" className="mt-2 text-sm font-semibold text-danger">
                {tExport(`failure.${failure}`)}
              </p>
            )}
            {downloaded && (
              <p role="status" className="mt-2 flex items-center gap-2 text-sm font-semibold text-ink">
                <CheckIcon className="size-4 text-accent" />
                {tExport("downloaded", { fileName: downloaded })}
              </p>
            )}
          </div>
        </div>
      </div>
      <button type="button" onClick={runExport} disabled={isPending} className={`${PRIMARY_BUTTON} shrink-0`}>
        {isPending ? tExport("downloading") : t("exportEmployeeData")}
      </button>
    </section>
  );
}
