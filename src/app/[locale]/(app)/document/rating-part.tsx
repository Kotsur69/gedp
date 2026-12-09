import { useTranslations } from "next-intl";
import type { RatingScale } from "@/domain/rating";
import type { Locale } from "@/i18n/config";
import { formatDate } from "@/i18n/format";
import type { RatingView } from "@/server/ratings";

// v2-19: the saved rating, read-only - the document page's "Oceny i informacja zwrotna" section, the
// team review page and the HR panel. Each scale: the value, its label from the scale and N+1's
// comment; then who saved it and when. "Brak oceny" and "not rated yet" are said in words.

function ScaleResult({ scale, rating }: { scale: RatingScale; rating: RatingView }) {
  const t = useTranslations("rating");
  const value = scale === "performance" ? rating.performanceRating : rating.potentialRating;
  const comment = scale === "performance" ? rating.performanceComment : rating.potentialComment;
  return (
    <div className="rounded-2xl border border-line bg-surface p-4 break-inside-avoid sm:p-5">
      <h3 className="text-xs font-semibold tracking-wider text-ink-soft uppercase">{t(`${scale}.legend`)}</h3>
      {value === null ? (
        <p className="mt-2 font-semibold text-ink-soft">{t("scaleNotRated")}</p>
      ) : (
        <>
          <p className="mt-2 flex items-center gap-3">
            <span
              aria-hidden="true"
              className="flex size-10 shrink-0 items-center justify-center rounded-full bg-(image:--am-gradient) text-lg font-semibold text-on-brand tabular-nums print:bg-none print:text-ink print:ring-1 print:ring-ink"
            >
              {value}
            </span>
            <span className="font-semibold text-ink">{t("option", { value, label: t(`scales.${scale}.${value}.label`) })}</span>
          </p>
          <p className={`mt-3 text-sm leading-relaxed break-words whitespace-pre-line ${comment ? "text-ink" : "text-ink-soft italic"}`}>
            {comment ?? t("noComment")}
          </p>
        </>
      )}
    </div>
  );
}

export function RatingPart({ rating, locale }: { rating: RatingView | null; locale: Locale }) {
  const t = useTranslations("rating");
  if (rating === null) {
    return (
      <>
        <p className="font-semibold text-ink">{t("notRatedYet")}</p>
        <p className="mt-1 text-sm text-ink-soft">{t("notRatedYetHint")}</p>
      </>
    );
  }
  const savedBy = t("savedBy", { name: rating.ratedByName, date: formatDate(rating.updatedAt, locale) });
  if (rating.noRating) {
    return (
      <>
        <p className="font-semibold text-ink">{t("noRating")}</p>
        <p className="mt-1 text-sm text-ink-soft">{t("noRatingSaved")}</p>
        <p className="mt-3 text-xs text-ink-soft">{savedBy}</p>
      </>
    );
  }
  return (
    <>
      <div className="grid gap-4 md:grid-cols-2 print:grid-cols-2">
        <ScaleResult scale="performance" rating={rating} />
        <ScaleResult scale="potential" rating={rating} />
      </div>
      <p className="mt-3 text-xs text-ink-soft">{savedBy}</p>
    </>
  );
}
