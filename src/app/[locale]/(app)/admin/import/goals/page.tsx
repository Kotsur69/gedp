import { Suspense } from "react";
import type { Metadata } from "next";
import { forbidden } from "next/navigation";
import { NextIntlClientProvider } from "next-intl";
import { getMessages, getTranslations } from "next-intl/server";
import { requireEmployee } from "@/server/current-employee";
import { db } from "@/server/db";
import { loadEmployeeFilterOptions } from "@/server/employee-admin";
import { MAX_IMPORT_FILE_BYTES } from "@/server/import/table";
import { GoalsImportGuide } from "../goals-import-guide";
import { GoalsImportScreen } from "../goals-import-screen";
import { ImportTabs } from "../import-tabs";

// HR import, tab "Cele i dokumenty" (HR-11, HR-12): choose the scope, upload the workbook, preview the
// diff, confirm or reject. HR only: anyone else gets the 403 boundary of the import page
// (../forbidden.tsx). The Server Actions check HR again, so the screen is never the only gate.

const BYTES_PER_MB = 1024 * 1024;

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations();
  return { title: t("header.screen", { app: t("common.appName"), screen: t("admin.import.goals.title") }) };
}

export default function GoalsImportPage() {
  return (
    <Suspense fallback={null}>
      <GuardedGoalsImport />
    </Suspense>
  );
}

async function GuardedGoalsImport() {
  const employee = await requireEmployee();
  if (!employee.isHrAdmin) forbidden();

  const [options, { admin, common }] = await Promise.all([loadEmployeeFilterOptions(db(), employee), getMessages()]);
  // The client screen gets only the messages it renders: the import tab and the export's scope picker.
  const messages = {
    admin: { import: admin.import, export: admin.export },
    common: { yes: common.yes, no: common.no },
  };
  return (
    <>
      <ImportTabs active="goals" />
      <NextIntlClientProvider messages={messages}>
        <GoalsImportScreen
          maxFileBytes={MAX_IMPORT_FILE_BYTES}
          maxFileMb={MAX_IMPORT_FILE_BYTES / BYTES_PER_MB}
          departments={options.departments}
          people={options.managers}
          guide={<GoalsImportGuide />}
        />
      </NextIntlClientProvider>
    </>
  );
}
