"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { PRIMARY_ACTION, SECONDARY_ACTION, StatusCard } from "@/components/status-card";

type ErrorPageProps = {
  /** Server errors reach the browser without their message; `digest` matches the server log entry. */
  error: Error & { digest?: string };
  /** Re-renders the failed segment. */
  retry: () => void;
};

// 500 boundary for everything under [locale] except the root layout itself (global-error.tsx).
// Client Component by contract; its texts come from the errors namespace the root layout provides.
export default function ErrorPage({ error, retry }: ErrorPageProps) {
  const t = useTranslations("errors");
  const footnote = error.digest ? t("reference", { digest: error.digest }) : undefined;
  return (
    <StatusCard
      code="500"
      title={t("serverError")}
      description={t("serverErrorDescription")}
      footnote={footnote}
      focusTitle
    >
      <title>{t("serverError")}</title>
      <button type="button" onClick={() => retry()} className={PRIMARY_ACTION}>
        {t("retry")}
      </button>
      <Link href="/" className={SECONDARY_ACTION}>
        {t("backHome")}
      </Link>
    </StatusCard>
  );
}
