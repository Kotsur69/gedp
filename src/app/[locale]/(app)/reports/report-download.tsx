"use client";

import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import type { ExportFormat } from "@/domain/data-export";
import { saveFile } from "../admin/export/save-file";
import { downloadReportAction } from "./actions";

// RPT-05: "Pobierz" for the report on screen, as .xlsx or CSV. The page hands over its own query
// string; the Server Action parses it again and rebuilds the report from live data, so the file
// matches the screen and can never hold more than the viewer may see.

type Props = {
  /** The current report URL's query string (reportQuery). */
  query: string;
  /** Report title, for the buttons' accessible names. */
  reportTitle: string;
};

type Outcome = { message: string; isError: boolean };

const BUTTON =
  "inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border border-line-strong bg-surface px-4 font-semibold whitespace-nowrap text-ink transition duration-200 hover:border-accent hover:text-accent focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-wait disabled:opacity-50 motion-reduce:transition-none";

export function ReportDownload({ query, reportTitle }: Props) {
  const t = useTranslations("reports");
  const [isPending, startTransition] = useTransition();
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  const handleDownload = (format: ExportFormat) => {
    setOutcome(null);
    startTransition(async () => {
      try {
        const result = await downloadReportAction({ query, format });
        if (!result.ok) {
          setOutcome({ message: t(`downloadErrors.${result.code}`), isError: true });
          return;
        }
        saveFile(result.fileName, result.mimeType, result.base64);
        setOutcome({ message: t("downloaded", { fileName: result.fileName }), isError: false });
      } catch {
        // Network failure or a rejected action; the server logs its own errors.
        setOutcome({ message: t("downloadErrors.FAILED"), isError: true });
      }
    });
  };

  return (
    <div className="mt-6 flex flex-col gap-3 rounded-2xl border border-line bg-canvas p-4 sm:flex-row sm:items-center sm:justify-between sm:p-5">
      <div>
        <h2 className="text-base font-semibold text-ink">{t("download")}</h2>
        <p className="mt-1 max-w-prose text-sm text-ink-soft">{t("downloadHint")}</p>
      </div>
      <div className="flex flex-col gap-2 sm:items-end">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={isPending}
            aria-label={t("downloadXlsxLabel", { report: reportTitle })}
            onClick={() => handleDownload("xlsx")}
            className={BUTTON}
          >
            {t("downloadXlsx")}
          </button>
          <button
            type="button"
            disabled={isPending}
            aria-label={t("downloadCsvLabel", { report: reportTitle })}
            onClick={() => handleDownload("csv")}
            className={BUTTON}
          >
            {t("downloadCsv")}
          </button>
        </div>
        <p
          role="status"
          aria-live="polite"
          className={`min-h-5 text-sm font-semibold ${outcome?.isError ? "text-danger" : "text-accent"}`}
        >
          {isPending ? t("downloading") : outcome?.message}
        </p>
      </div>
    </div>
  );
}
