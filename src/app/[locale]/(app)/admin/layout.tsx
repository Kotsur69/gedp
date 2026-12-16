import { Suspense, type ReactNode } from "react";
import { getTranslations } from "next-intl/server";
import { getAccess } from "@/server/current-employee";
import { isDemoMode } from "@/server/demo-config";

/** Wraps all /admin screens; shows a concise read-only notice to HR admins in public demo mode. */
export default function AdminLayout({ children }: { children: ReactNode }) {
  if (!isDemoMode()) return <>{children}</>;
  return (
    <div className="flex flex-col gap-6">
      <Suspense fallback={null}>
        <DemoAdminNotice />
      </Suspense>
      {children}
    </div>
  );
}

async function DemoAdminNotice() {
  const access = await getAccess();
  if (access.kind !== "ok" || !access.employee.isHrAdmin) return null;
  const t = await getTranslations("demo.adminNotice");
  return (
    <div
      role="note"
      className="print:hidden rounded-2xl border border-brand-orange/45 bg-notice-surface px-5 py-4 text-sm text-notice"
    >
      <p className="font-semibold">{t("title")}</p>
      <p className="mt-1 leading-relaxed opacity-90">{t("body")}</p>
    </div>
  );
}
