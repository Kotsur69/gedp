import type { ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { CloseIcon, PencilIcon, PlusIcon, TrashIcon } from "@/components/shell/icons";
import type { ChangedGoal, DiffPerspective, DiffSummary, DiffValue, FieldChange } from "@/domain/document-revision";
import type { TargetTypeOption } from "@/domain/performance-goal";
import type { Locale } from "@/i18n/config";
import { formatDate } from "@/i18n/format";
import { displayDate } from "../development/goal-format";
import { findTargetType, targetTypeName } from "./goal-format";

// Workflow v2 diff on a performance goal (card v2-13): a "Nowy / Zmieniony / Anulowany / Usunięty"
// badge and an expandable "old -> new" list per field. Used by the owner's cards (client) and by
// N+1's review rows (server), so it has no "use client" and only uses hooks both sides support.
// Readable without colour: every badge carries its word and its own glyph, and the change badges
// are pills, unlike the square state chips next to them. Old and new values are <del> / <ins> with
// a visible "Było" / "Jest" label each, so neither colour nor strike-through carries the meaning.

type ChangeKind = ChangedGoal["kind"];

const BADGE: Readonly<Record<ChangeKind, { tone: string; icon: ReactNode }>> = {
  ADDED: { tone: "border-accent/60 bg-accent/10 text-accent", icon: <PlusIcon className="size-3.5" /> },
  CHANGED: { tone: "border-brand-orange/60 bg-notice-surface text-notice", icon: <PencilIcon className="size-3.5" /> },
  CANCELLED: { tone: "border-dashed border-danger/60 text-danger", icon: <CloseIcon className="size-3.5" /> },
  REMOVED: { tone: "border-dashed border-line-strong text-ink-soft", icon: <TrashIcon className="size-3.5" /> },
};

export function GoalChangeBadge({ kind }: { kind: ChangeKind }) {
  const t = useTranslations("goalChanges");
  const { tone, icon } = BADGE[kind];
  return (
    <span className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${tone}`}>
      <span aria-hidden="true">{icon}</span>
      {t(`badge.${kind}`)}
    </span>
  );
}

type DetailsProps = {
  change: ChangedGoal;
  targetTypes: readonly TargetTypeOption[];
  /** Sits on a card whose title is a stretched button: lifted above it so it stays clickable. */
  isOnStretchedCard?: boolean;
};

/** "Pokaż zmiany (n)" with every changed field; nothing for a new or removed goal (no "before" / "after"). */
export function GoalChangeDetails({ change, targetTypes, isOnStretchedCard = false }: DetailsProps) {
  const t = useTranslations("goalChanges");
  if (change.changes.length === 0) return null;
  return (
    // On a stretched card only the summary and the list take clicks; the rest still opens the goal.
    <details className={`group mt-3 text-sm ${isOnStretchedCard ? "pointer-events-none relative z-10" : ""}`}>
      <summary className="pointer-events-auto inline-flex min-h-11 cursor-pointer list-none items-center gap-1.5 rounded-lg font-semibold text-accent focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden">
        <span aria-hidden="true" className="transition-transform duration-200 group-open:rotate-90 motion-reduce:transition-none">
          ›
        </span>
        {t("showChanges", { count: change.changes.length })}
        {/* Every card has one: the goal's title tells them apart for screen readers. */}
        <span className="sr-only">: {change.title}</span>
      </summary>
      <dl className="pointer-events-auto mt-2 space-y-2.5 rounded-xl border border-line bg-canvas p-3">
        {change.changes.map((fieldChange) => (
          <FieldChangeRow key={fieldChange.field} change={fieldChange} targetTypes={targetTypes} />
        ))}
      </dl>
    </details>
  );
}

function FieldChangeRow({ change, targetTypes }: { change: FieldChange; targetTypes: readonly TargetTypeOption[] }) {
  const t = useTranslations("goalChanges");
  const format = useValueFormat(targetTypes);
  return (
    <div>
      <dt className="font-semibold text-ink">{t(`fields.${change.field}`)}</dt>
      <dd className="mt-0.5 grid grid-cols-[auto_1fr] gap-x-2 gap-y-1">
        <span className="text-ink-soft">{t("before")}</span>
        <del className="min-w-0 break-words whitespace-pre-line text-ink-soft decoration-ink-soft/60">
          {format(change.field, change.before)}
        </del>
        <span className="font-semibold text-ink-soft">{t("after")}</span>
        <ins className="min-w-0 break-words whitespace-pre-line text-ink no-underline">{format(change.field, change.after)}</ins>
      </dd>
    </div>
  );
}

/** One stored plan value as the goal forms show it (dates, target type name, weight, state). */
function useValueFormat(targetTypes: readonly TargetTypeOption[]) {
  const t = useTranslations("goalChanges");
  const tGlossary = useTranslations("glossary");
  const locale = useLocale() as Locale;
  return (field: FieldChange["field"], value: DiffValue): string => {
    if (value === null || value === "") return t("empty");
    switch (field) {
      case "startDate":
      case "dueDate":
        return displayDate(String(value), locale);
      case "weight":
        return `${value}%`;
      case "state":
        return tGlossary(`goalState.${value as "SZKIC" | "W_PLANIE" | "ANULOWANY"}`);
      case "targetTypeId": {
        const type = findTargetType(targetTypes, Number(value));
        return type ? targetTypeName(type, locale) : t("unknownType");
      }
      default:
        return String(value);
    }
  };
}

const SUMMARY_KINDS = ["added", "changed", "cancelled", "removed"] as const satisfies readonly (keyof DiffSummary)[];

/** "1 nowy cel, 3 zmienione" - counts only, in a fixed order; "bez zmian" when nothing differs. */
export function useDiffSummaryText(): (summary: DiffSummary) => string {
  const t = useTranslations("goalChanges.summary");
  return (summary) => {
    const parts = SUMMARY_KINDS.filter((kind) => summary[kind] > 0).map((kind) => t(kind, { count: summary[kind] }));
    return parts.length > 0 ? parts.join(", ") : t("none");
  };
}

type BannerProps = {
  perspective: DiffPerspective;
  baseCreatedAt: Date;
  summary: DiffSummary;
  goals: readonly ChangedGoal[];
};

const BANNER_TEXT = {
  OWNER: "owner",
  VALIDATOR_PENDING: "validatorPending",
  VALIDATOR_OWNER_CHANGES: "validatorOwnerChanges",
} as const satisfies Record<DiffPerspective, string>;

/** Above a Part 2 list: what the diff compares and how much changed; the goals carry the details. */
export function PackageDiffBanner({ perspective, baseCreatedAt, summary, goals }: BannerProps) {
  const t = useTranslations("goalChanges");
  const locale = useLocale() as Locale;
  const summaryText = useDiffSummaryText();
  const date = formatDate(baseCreatedAt, locale);
  const key = BANNER_TEXT[perspective];
  const isUnchanged = goals.length === 0;
  const removed = goals.filter((goal) => goal.kind === "REMOVED").map((goal) => goal.title);
  return (
    <div className="mt-6 max-w-3xl rounded-2xl border border-brand-orange/60 bg-notice-surface px-5 py-4 text-sm leading-relaxed text-notice">
      <p className="font-semibold">{t(`${key}.title`)}</p>
      <p className="mt-1">
        {perspective === "VALIDATOR_OWNER_CHANGES" && isUnchanged
          ? t("validatorOwnerUnchanged", { date })
          : t(`${key}.text`, { date, summary: summaryText(summary) })}
      </p>
      {removed.length > 0 && <p className="mt-1">{t("removed", { titles: removed.join(", ") })}</p>}
    </div>
  );
}
