import type { Metadata } from "next";
import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { LanguageSwitch } from "@/components/language-switch";
import { PRIMARY_ACTION, StatusCard } from "@/components/status-card";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations();
  return { title: `${t("errors.forbiddenTitle")} · ${t("common.appName")}` };
}

// Branded 403 for forbidden() anywhere under [locale] (today: the HR checks of the /admin screens).
// The page streams, so the HTTP status itself comes from proxy.ts (src/server/admin-gate.ts).
export default async function Forbidden() {
  const t = await getTranslations("errors");
  return (
    <StatusCard
      code="403"
      title={t("forbiddenTitle")}
      description={t("forbiddenDescription")}
      aside={<LanguageSwitch />}
    >
      <Link href="/" className={PRIMARY_ACTION}>
        {t("backHome")}
      </Link>
    </StatusCard>
  );
}
