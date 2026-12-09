import { useTranslations } from "next-intl";
import type { RatingData } from "@/domain/rating";

// v2-19 team list badge: "W3 / P4" (performance / potential), "Brak oceny" for a document saved
// without a rating. Screen readers hear the full sentence instead of the abbreviation.

type RatingBadgeProps = { rating: Pick<RatingData, "performanceRating" | "potentialRating" | "noRating"> };

export function RatingBadge({ rating }: RatingBadgeProps) {
  const t = useTranslations("rating");
  const tone = "inline-block rounded-md border border-accent/40 bg-surface px-1.5 py-px text-xs font-semibold text-accent tabular-nums";
  if (rating.noRating) return <span className={tone}>{t("noRating")}</span>;
  const values = {
    performance: rating.performanceRating ?? t("badgeEmpty"),
    potential: rating.potentialRating ?? t("badgeEmpty"),
  };
  return (
    <span className={tone}>
      <span className="sr-only">{t("badgeLabel", values)}</span>
      <span aria-hidden="true">{t("badge", values)}</span>
    </span>
  );
}
