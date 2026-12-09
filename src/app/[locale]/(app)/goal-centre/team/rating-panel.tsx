import { NextIntlClientProvider } from "next-intl";
import { getMessages, getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import type { RatingView } from "@/server/ratings";
import { RatingPart } from "../../document/rating-part";
import { Panel } from "../goal-centre-ui";
import { RatingDialog, type RatingEditor } from "./rating-dialog";

// v2-19: "Oceny i informacja zwrotna" on the team review page (N+1: the rating window while the
// cycle is open; N+2 and above: read only) and on the HR panel (HR: the correction window).

type RatingPanelProps = {
  documentId: number;
  employeeName: string;
  rating: RatingView | null;
  /** Show the window: the validator in an open cycle, or HR on the HR panel. */
  canEdit: boolean;
  editor: RatingEditor;
  locale: Locale;
};

export async function RatingPanel({ documentId, employeeName, rating, canEdit, editor, locale }: RatingPanelProps) {
  const [t, messages] = await Promise.all([getTranslations(), getMessages()]);
  const titleId = `rating-panel-${editor}`;
  return (
    <Panel labelledBy={titleId}>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 id={titleId} className="text-2xl font-semibold text-ink">
            {t("document.ratings")}
          </h2>
          <p className="mt-1 text-sm text-ink-soft">{t("rating.title")}</p>
        </div>
        {canEdit && (
          <NextIntlClientProvider messages={{ rating: messages.rating, common: messages.common, hrCorrection: messages.hrCorrection }}>
            <RatingDialog documentId={documentId} employeeName={employeeName} rating={rating} editor={editor} />
          </NextIntlClientProvider>
        )}
      </div>
      <div className="mt-5">
        <RatingPart rating={rating} locale={locale} />
      </div>
    </Panel>
  );
}
