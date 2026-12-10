"use client";

import { useId, useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { CheckIcon } from "@/components/shell/icons";
import { completeCvAction } from "./actions";
import { PRIMARY_BUTTON } from "./cv-entry-form";
import { settle, useCvErrorText } from "./cv-form-state";

// "Oznacz CV jako kompletne" (v2-21). The native-language rule (M2) is enforced here, not on every
// save: the server refuses with NATIVE_MISSING / NATIVE_MULTIPLE and the reason is shown next to the
// button. "Done" follows the stored state (isComplete), so it disappears when a later language
// change withdraws completion; the page keys this component on the native-language issue, so a
// refusal that no longer applies is cleared too.

type CvCompleteButtonProps = {
  /** profile.completed_at is set (and still valid: a rule-breaking change clears it). */
  isComplete: boolean;
};

export function CvCompleteButton({ isComplete }: CvCompleteButtonProps) {
  const t = useTranslations("cv.complete");
  const errorText = useCvErrorText();
  const hintId = useId();
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const complete = () => {
    if (isPending) return;
    startTransition(async () => {
      const response = await settle(() => completeCvAction());
      startTransition(() => setError(response.ok ? null : errorText(response.code)));
    });
  };

  return (
    <div className="flex flex-col gap-3">
      <p id={hintId} className="text-sm text-ink-soft">
        {t("hint")}
      </p>
      <div className="flex flex-wrap items-center gap-4">
        <button
          type="button"
          onClick={complete}
          aria-busy={isPending || undefined}
          aria-describedby={hintId}
          className={PRIMARY_BUTTON}
        >
          <CheckIcon className="size-4" />
          {t("button")}
        </button>
        <p role="status" className="text-sm font-semibold text-ink-soft">
          {isComplete && error === null ? t("done") : ""}
        </p>
        <p role="alert" className="text-sm font-semibold text-danger">
          {error ?? ""}
        </p>
      </div>
    </div>
  );
}
