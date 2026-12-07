import type { Metadata } from "next";
import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { LanguageSwitch } from "@/components/language-switch";
import { PRIMARY_ACTION, StatusCard } from "@/components/status-card";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations();
  return { title: `${t("errors.notFound")} · ${t("common.appName")}` };
}

// 404 page for notFound() anywhere under [locale] and, through [...rest]/page.tsx, for unknown page
// URLs. Replaces Next's built-in page, whose inline <style> the nonce CSP blocks and which is English
// only (paths proxy.ts does not localize, /api/... and files, still get the built-in one). Also shown
// when a record exists but the viewer may not see it, so it never confirms either case.
// Status: 404 in dev; in production the page streams from the prerendered shell, so it goes out as
// 200 with <meta name="robots" content="noindex"> (Next adds it).
export default async function NotFound() {
  const t = await getTranslations("errors");
  return (
    <StatusCard code="404" title={t("notFound")} description={t("notFoundDescription")} aside={<LanguageSwitch />}>
      <Link href="/" className={PRIMARY_ACTION}>
        {t("backHome")}
      </Link>
    </StatusCard>
  );
}
