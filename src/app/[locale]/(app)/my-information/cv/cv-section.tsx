"use client";

import { useEffect, useId, useRef, useState, useTransition } from "react";
import { useLocale, useTranslations } from "next-intl";
import { ChevronDownIcon, ChevronUpIcon, InfoIcon, PencilIcon, PlusIcon, TrashIcon } from "@/components/shell/icons";
import { CV_FIELD_SPECS, CV_LANGUAGE_LEVELS, CV_MAX_ENTRIES_PER_SECTION, CV_TITLE_FIELD, type CvEntryValues, type CvLanguageLevel, type CvSection } from "@/domain/cv";
import type { Locale } from "@/i18n/config";
import type { CvEntryView } from "@/server/cv";
import { deleteCvEntryAction, moveCvEntryAction, type CvActionResult } from "./actions";
import { CvEntryForm, SECONDARY_BUTTON } from "./cv-entry-form";
import { formatPeriod, settle, useCvErrorText, useFieldLabel } from "./cv-form-state";

// One accordion section of the CV editor (v2-21, M2): a heading button (WAI-ARIA accordion pattern:
// aria-expanded + aria-controls), the section's entries in their stored order, and in place
// add / edit / delete / reorder. Reordering is two buttons per entry ("Przenieś wyżej / niżej"), so it
// works from the keyboard; at the ends they stay focusable but inert (aria-disabled), which keeps
// focus on the button after a move. Delete asks for an inline confirmation first (focus on "Anuluj",
// Escape cancels, focus returns to the trash button). Every result is announced in a polite live
// region, cleared first so the same message twice is still read out.

type CvSectionProps = {
  section: CvSection;
  entries: readonly CvEntryView[];
  /** M2's warning shown above the section (the native-language rule on "Języki"). */
  warning?: string | null;
};

type Editing = { kind: "none" } | { kind: "new" } | { kind: "entry"; id: number };

const ICON_BUTTON =
  "inline-flex size-11 cursor-pointer items-center justify-center rounded-xl border border-line-strong bg-surface text-ink transition-colors duration-200 hover:border-accent hover:text-accent focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent aria-disabled:cursor-not-allowed aria-disabled:opacity-40 motion-reduce:transition-none";
const DANGER_BUTTON =
  "inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-xl bg-danger px-5 font-semibold text-on-solid transition duration-200 hover:opacity-90 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent motion-reduce:transition-none aria-busy:cursor-wait aria-busy:opacity-60";

export function CvSectionEditor({ section, entries, warning = null }: CvSectionProps) {
  const t = useTranslations("cv");
  const errorText = useCvErrorText();
  const baseId = useId();
  const panelId = `${baseId}-panel`;
  const addButtonId = `${baseId}-add`;
  const [isOpen, setIsOpen] = useState(false);
  const [editing, setEditing] = useState<Editing>({ kind: "none" });
  const [confirmingId, setConfirmingId] = useState<number | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Element to focus once the list re-renders (a ref: setting it must not render by itself).
  const focusTargetRef = useRef<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const title = t(`sections.${section}`);

  // After a save or delete the list re-renders from the server: move focus to the element the
  // person was working with (its id is known before the element exists).
  useEffect(() => {
    const target = focusTargetRef.current;
    if (!target) return;
    // Cleared even when the element is gone (a NOT_FOUND refresh): a later re-render must not steal focus.
    focusTargetRef.current = null;
    document.getElementById(target)?.focus();
  }, [entries, editing, confirmingId]);

  const entryTitle = (entry: CvEntryView): string => String(entry.values[CV_TITLE_FIELD[section]] ?? "");
  const editButtonId = (id: number): string => `${baseId}-edit-${id}`;
  const deleteButtonId = (id: number): string => `${baseId}-delete-${id}`;

  const announce = (text: string) => {
    setAnnouncement("");
    requestAnimationFrame(() => setAnnouncement(text));
  };

  const report = (result: CvActionResult, success: string): boolean => {
    if (!result.ok) {
      setError(errorText(result.code));
      return false;
    }
    setError(null);
    announce(success);
    return true;
  };

  const move = (entry: CvEntryView, index: number, direction: "up" | "down", isAtEdge: boolean) => {
    if (isAtEdge || isPending) return;
    const position = direction === "up" ? index : index + 2;
    const moved = t("announce.moved", { title: entryTitle(entry), position, count: entries.length });
    startTransition(async () => {
      const result = await settle(() => moveCvEntryAction({ section, id: entry.id, direction }));
      // After an await, state updates must be marked as a transition again (React 19).
      startTransition(() => {
        report(result, moved);
      });
    });
  };

  const remove = (entry: CvEntryView) => {
    if (isPending) return;
    startTransition(async () => {
      const result = await settle(() => deleteCvEntryAction({ section, id: entry.id }));
      startTransition(() => {
        focusTargetRef.current = report(result, t("announce.deleted")) ? addButtonId : deleteButtonId(entry.id);
        setConfirmingId(null);
      });
    });
  };

  const startEditing = (next: Editing) => {
    setConfirmingId(null);
    setError(null);
    setEditing(next);
  };

  const finishEditing = (changed: boolean | null, focusId: string) => {
    setEditing({ kind: "none" });
    setError(null);
    if (changed !== null) announce(changed ? t("announce.saved") : t("announce.unchanged"));
    focusTargetRef.current = focusId;
  };

  return (
    <div>
      {warning && (
        <p className="mb-2 flex items-center gap-2 text-sm font-semibold text-danger">
          <InfoIcon className="size-4 shrink-0" />
          {warning}
        </p>
      )}
      <section
        aria-label={title}
        className="overflow-hidden rounded-2xl border border-surface/90 bg-surface/75 shadow-card backdrop-blur-xl"
      >
        <h2 className="m-0">
          <button
            type="button"
            aria-expanded={isOpen}
            aria-controls={panelId}
            onClick={() => setIsOpen((open) => !open)}
            className="flex min-h-16 w-full cursor-pointer items-center justify-between gap-4 px-5 py-4 text-left transition-colors duration-200 hover:bg-canvas/60 focus-visible:outline-3 focus-visible:-outline-offset-3 focus-visible:outline-accent motion-reduce:transition-none sm:px-6"
          >
            <span className="flex flex-col gap-0.5">
              <span className="text-lg font-semibold text-ink">{title}</span>
              <span className="text-sm font-normal text-ink-soft">{t("count", { count: entries.length })}</span>
            </span>
            <ChevronDownIcon
              className={`size-5 shrink-0 text-ink-soft transition-transform duration-200 motion-reduce:transition-none ${isOpen ? "rotate-180" : ""}`}
            />
          </button>
        </h2>
        <div id={panelId} hidden={!isOpen} className="border-t border-line px-5 py-5 sm:px-6">
          <p className="text-sm text-ink-soft">{t(`sectionHints.${section}`)}</p>
          {entries.length === 0 && editing.kind !== "new" && <p className="mt-4 text-ink-soft">{t("empty")}</p>}
          {entries.length > 0 && (
            <ol className="mt-4 flex flex-col gap-3">
              {entries.map((entry, index) => {
                const name = entryTitle(entry);
                if (editing.kind === "entry" && editing.id === entry.id) {
                  return (
                    <li key={entry.id} className="rounded-xl border border-accent/40 bg-surface p-4 sm:p-5">
                      <CvEntryForm
                        section={section}
                        entryId={entry.id}
                        initial={entry.values}
                        label={t("editEntry", { title: name })}
                        onSaved={(changed) => finishEditing(changed, editButtonId(entry.id))}
                        onCancel={() => finishEditing(null, editButtonId(entry.id))}
                      />
                    </li>
                  );
                }
                const isFirst = index === 0;
                const isLast = index === entries.length - 1;
                return (
                  <li key={entry.id} className="rounded-xl border border-line bg-surface p-4 sm:p-5">
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                      <EntrySummary section={section} values={entry.values} />
                      <div className="flex shrink-0 flex-wrap gap-2">
                        <button
                          type="button"
                          aria-label={t("moveUp", { title: name })}
                          aria-disabled={isFirst || isPending || undefined}
                          onClick={() => move(entry, index, "up", isFirst)}
                          className={ICON_BUTTON}
                        >
                          <ChevronUpIcon className="size-5" />
                        </button>
                        <button
                          type="button"
                          aria-label={t("moveDown", { title: name })}
                          aria-disabled={isLast || isPending || undefined}
                          onClick={() => move(entry, index, "down", isLast)}
                          className={ICON_BUTTON}
                        >
                          <ChevronDownIcon className="size-5" />
                        </button>
                        <button
                          id={editButtonId(entry.id)}
                          type="button"
                          aria-label={t("editLabel", { title: name })}
                          onClick={() => startEditing({ kind: "entry", id: entry.id })}
                          className={ICON_BUTTON}
                        >
                          <PencilIcon className="size-5" />
                        </button>
                        <button
                          id={deleteButtonId(entry.id)}
                          type="button"
                          aria-label={t("deleteLabel", { title: name })}
                          onClick={() => setConfirmingId(entry.id)}
                          className={`${ICON_BUTTON} hover:border-danger hover:text-danger`}
                        >
                          <TrashIcon className="size-5" />
                        </button>
                      </div>
                    </div>
                    {confirmingId === entry.id && (
                      <DeleteConfirmation
                        question={t("confirmDelete", { title: name })}
                        isPending={isPending}
                        onConfirm={() => remove(entry)}
                        onCancel={() => {
                          focusTargetRef.current = deleteButtonId(entry.id);
                          setConfirmingId(null);
                        }}
                      />
                    )}
                  </li>
                );
              })}
            </ol>
          )}
          {editing.kind === "new" ? (
            <div className="mt-4 rounded-xl border border-accent/40 bg-surface p-4 sm:p-5">
              <CvEntryForm
                section={section}
                entryId={null}
                initial={null}
                label={t("newEntry", { section: title })}
                onSaved={(changed) => finishEditing(changed, addButtonId)}
                onCancel={() => finishEditing(null, addButtonId)}
              />
            </div>
          ) : entries.length >= CV_MAX_ENTRIES_PER_SECTION ? (
            <p id={addButtonId} tabIndex={-1} className="mt-4 text-sm font-semibold text-ink-soft">
              {errorText("SECTION_FULL")}
            </p>
          ) : (
            <button id={addButtonId} type="button" onClick={() => startEditing({ kind: "new" })} className={`mt-4 ${SECONDARY_BUTTON}`}>
              <PlusIcon className="size-5" />
              {t("add")}
            </button>
          )}
          {error && (
            <p role="alert" className="mt-3 text-sm font-semibold text-danger">
              {error}
            </p>
          )}
          <p aria-live="polite" className="sr-only">
            {announcement}
          </p>
        </div>
      </section>
    </div>
  );
}

type DeleteConfirmationProps = {
  question: string;
  isPending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
};

function DeleteConfirmation({ question, isPending, onConfirm, onCancel }: DeleteConfirmationProps) {
  const t = useTranslations("cv");
  const cancelRef = useRef<HTMLButtonElement>(null);
  // The question appears on a click: focus its safe answer (WAI-ARIA: least destructive first).
  useEffect(() => cancelRef.current?.focus(), []);
  return (
    <div
      role="group"
      aria-label={question}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !isPending) onCancel();
      }}
      className="mt-4 flex flex-wrap items-center gap-3 rounded-xl bg-canvas px-4 py-3"
    >
      <p className="font-semibold text-ink">{question}</p>
      <button type="button" aria-busy={isPending || undefined} onClick={onConfirm} className={DANGER_BUTTON}>
        <TrashIcon className="size-4" />
        {t("confirmDeleteYes")}
      </button>
      <button ref={cancelRef} type="button" onClick={onCancel} disabled={isPending} className={SECONDARY_BUTTON}>
        {t("cancel")}
      </button>
    </div>
  );
}

const isLevel = (value: string): value is CvLanguageLevel => (CV_LANGUAGE_LEVELS as readonly string[]).includes(value);

const shownValue = (values: CvEntryValues, name: string): string | null => {
  const value = values[name];
  return value === null || value === undefined || value === "" ? null : String(value);
};

/** The read-only face of an entry: title, the short fields, the period or year, the description. */
function EntrySummary({ section, values }: { section: CvSection; values: CvEntryValues }) {
  const t = useTranslations("cv");
  const locale = useLocale() as Locale;
  const fieldLabel = useFieldLabel();
  const titleField = CV_TITLE_FIELD[section];
  const detailText = CV_FIELD_SPECS[section]
    .filter((spec) => spec.name !== titleField && (spec.kind === "text" || spec.kind === "level" || spec.kind === "teamSize"))
    .map((spec) => {
      const value = shownValue(values, spec.name);
      if (value === null) return null;
      if (spec.kind === "level") return isLevel(value) ? t(`levels.${value}`) : value;
      if (spec.kind === "teamSize") return `${fieldLabel(section, spec.name)}: ${value}`;
      return value;
    })
    .filter((value): value is string => value !== null);
  const when = formatPeriod(values, locale, t("present")) ?? shownValue(values, "year");
  const description = shownValue(values, "description");
  return (
    <div className="min-w-0">
      <p className="text-base font-semibold break-words text-ink">{shownValue(values, titleField)}</p>
      {detailText.length > 0 && <p className="mt-0.5 break-words text-ink-soft">{detailText.join(" · ")}</p>}
      {when && <p className="mt-0.5 text-sm text-ink-soft tabular-nums">{when}</p>}
      {description && <p className="mt-2 text-sm break-words whitespace-pre-line text-ink">{description}</p>}
    </div>
  );
}
