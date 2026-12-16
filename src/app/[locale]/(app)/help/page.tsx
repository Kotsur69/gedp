import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { screenMetadata } from "@/components/shell/empty-tab";
import { requireEmployee } from "@/server/current-employee";
import { isDemoMode } from "@/server/demo-config";

export function generateMetadata(): Promise<Metadata> {
  return screenMetadata("helpAndSupport");
}

const FEATURE_KEYS = ["goals", "workflow", "document", "hr"] as const;
const ROLE_KEYS = ["employee", "manager", "senior", "hr"] as const;

export default async function HelpPage() {
  await requireEmployee();
  const t = await getTranslations("helpGuide");
  const demo = isDemoMode();

  return (
    <div className="flex flex-col gap-6">
      <section
        aria-labelledby="help-title"
        className="rounded-3xl border border-surface/90 bg-surface/75 p-6 shadow-card backdrop-blur-xl sm:p-10"
      >
        <h1 id="help-title" className="text-3xl font-semibold text-ink sm:text-4xl">
          {t("title")}
        </h1>
        <p className="mt-2 max-w-2xl text-base leading-relaxed text-ink-soft">{t("subtitle")}</p>

        <h2 className="mt-8 text-xl font-semibold text-ink">{t("overviewTitle")}</h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          {FEATURE_KEYS.map((key) => (
            <article key={key} className="rounded-2xl border border-line bg-surface p-5">
              <h3 className="text-base font-semibold text-ink">{t(`cards.${key}.title`)}</h3>
              <p className="mt-2 text-sm leading-relaxed text-ink-soft">{t(`cards.${key}.body`)}</p>
            </article>
          ))}
        </div>
      </section>

      <section
        aria-labelledby="help-roles"
        className="rounded-3xl border border-surface/90 bg-surface/75 p-6 shadow-card backdrop-blur-xl sm:p-10"
      >
        <h2 id="help-roles" className="text-xl font-semibold text-ink">
          {t("rolesTitle")}
        </h2>
        <dl className="mt-4 grid gap-3 sm:grid-cols-2">
          {ROLE_KEYS.map((key) => (
            <div key={key} className="rounded-2xl border border-line bg-surface p-4">
              <dt className="text-sm font-semibold text-accent">{t(`roles.${key}.name`)}</dt>
              <dd className="mt-1.5 text-sm leading-relaxed text-ink-soft">{t(`roles.${key}.summary`)}</dd>
            </div>
          ))}
        </dl>
      </section>

      {demo && (
        <section
          aria-labelledby="help-sandbox"
          className="rounded-3xl border border-brand-magenta/30 bg-surface/85 p-6 shadow-card backdrop-blur-xl sm:p-10"
        >
          <h2 id="help-sandbox" className="text-xl font-semibold text-ink">
            {t("sandboxTitle")}
          </h2>
          <p className="mt-2 max-w-3xl text-sm leading-relaxed text-ink-soft">{t("sandboxBody")}</p>
        </section>
      )}
    </div>
  );
}
