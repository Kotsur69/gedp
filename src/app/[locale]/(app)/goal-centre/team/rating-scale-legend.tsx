import { useTranslations } from "next-intl";
import { RATING_SCALES, RATING_VALUES } from "@/domain/rating";

// v2-19 "Skala ocen" (M6 / M7, wording from Mati's scale sheet of 9.12.2026): both scales with the
// description of every value, and the comment rules. The app has no FAQ section yet, so the
// descriptions live here, one click away from the ratings they explain.

export function RatingScaleLegend() {
  const t = useTranslations("rating");
  return (
    <section aria-label={t("scaleTitle")} className="rounded-2xl border border-line bg-canvas p-4 sm:p-5">
      <div className="grid gap-6 lg:grid-cols-2">
        {RATING_SCALES.map((scale) => (
          <div key={scale}>
            <h3 className="text-sm font-semibold tracking-wider text-accent uppercase">{t(`${scale}.legend`)}</h3>
            <dl className="mt-3 flex flex-col gap-3">
              {RATING_VALUES.map((value) => (
                <div key={value}>
                  <dt className="flex items-center gap-2 text-sm font-semibold text-ink">
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-surface tabular-nums ring-1 ring-line-strong">
                      {value}
                    </span>
                    {t(`scales.${scale}.${value}.label`)}
                  </dt>
                  <dd className="mt-1 pl-9 text-sm leading-relaxed text-ink-soft">{t(`scales.${scale}.${value}.description`)}</dd>
                </div>
              ))}
            </dl>
          </div>
        ))}
      </div>
      <p className="mt-5 rounded-xl bg-notice-surface px-4 py-3 text-sm font-semibold text-notice">{t("scaleRules")}</p>
    </section>
  );
}
