"use client";

import { useMemo, useState, useTransition, type FormEvent, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import {
  DEFAULT_GOALS_IMPORT_OPTIONS,
  GOALS_IMPORT_DATA_TYPES,
  type GoalsImportDataType,
  type GoalsImportOptions,
} from "@/domain/goals-import";
import type { ImportCounts } from "@/server/import/pipeline";
import { AMEI_PATTERN } from "@/server/import/structure-columns";
import { CHOICE_CARD, SECONDARY_BUTTON } from "../export/form-styles";
import { PEOPLE_OPTIONS_ID, PeopleScopeField, type PeopleScopeState } from "../export/people-scope-field";
import type { ImportActionErrorCode } from "./action-helpers";
import { confirmGoalsImport, previewGoalsImport } from "./goals-actions";
import { GoalsPreviewSection } from "./goals-preview-section";
import type { GoalsPreviewView } from "./goals-preview-view";

// "Cele i dokumenty" import tab (HR-11, HR-12): 1) choose the scope and the file -> 2) preview
// (people + records, new / changed / errors / skipped, nothing saved) -> 3) "Zatwierdź import" (valid
// in-scope rows only) or "Odrzuć całość". The scope and the file are locked while a preview is open,
// and both are sent again on confirm: the server re-plans them and refuses (STALE) anything HR did
// not see. Rejecting needs no server call: nothing was written.

type Outcome = { kind: "imported"; counts: ImportCounts } | { kind: "rejected" };
/** NETWORK: the action call itself failed, so the client cannot know whether a confirm committed. */
type FailureCode = ImportActionErrorCode | "NETWORK" | "INCOMPLETE_SCOPE";

type GoalsImportScreenProps = {
  maxFileBytes: number;
  maxFileMb: number;
  departments: readonly string[];
  people: readonly { amei: string; name: string }[];
  /** File format instructions, rendered on the server (goals-import-guide.tsx). */
  guide: ReactNode;
};

const ACCEPT = ".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const INITIAL_SCOPE: PeopleScopeState = { kind: "all", amei: "", ameis: [], department: "" };

/** The options to send, or null when the chosen scope is incomplete. */
function toOptions(
  limitToScope: boolean,
  dataTypes: readonly GoalsImportDataType[],
  scope: PeopleScopeState,
  allowNonDraftDocuments: boolean,
): GoalsImportOptions | null {
  if (!limitToScope) return { ...DEFAULT_GOALS_IMPORT_OPTIONS, limitToScope, allowNonDraftDocuments };
  const base = { limitToScope, dataTypes: [...dataTypes], allowNonDraftDocuments };
  if (dataTypes.length === 0) return null;
  switch (scope.kind) {
    case "one":
      return AMEI_PATTERN.test(scope.amei) ? { ...base, people: { kind: "one", amei: scope.amei } } : null;
    case "selected":
      return scope.ameis.length > 0 ? { ...base, people: { kind: "selected", ameis: scope.ameis } } : null;
    case "department":
      return scope.department ? { ...base, people: { kind: "department", department: scope.department } } : null;
    case "all":
      return { ...base, people: { kind: "all" } };
  }
}

export function GoalsImportScreen({ maxFileBytes, maxFileMb, departments, people, guide }: GoalsImportScreenProps) {
  const t = useTranslations("admin.import");
  const tExport = useTranslations("admin.export");
  const [isPending, startTransition] = useTransition();
  const [limitToScope, setLimitToScope] = useState(DEFAULT_GOALS_IMPORT_OPTIONS.limitToScope);
  const [dataTypes, setDataTypes] = useState<GoalsImportDataType[]>([...GOALS_IMPORT_DATA_TYPES]);
  const [scope, setScope] = useState<PeopleScopeState>(INITIAL_SCOPE);
  const [allowNonDraft, setAllowNonDraft] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<{ view: GoalsPreviewView; options: GoalsImportOptions } | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [failure, setFailure] = useState<FailureCode | null>(null);
  // Changing the key remounts the upload form, which clears the native file input.
  const [formKey, setFormKey] = useState(0);

  const names = useMemo(() => new Map(people.map((person) => [person.amei, person.name])), [people]);
  const isLocked = isPending || preview !== null;

  const reset = (next: Outcome | null, nextFailure: FailureCode | null = null) => {
    setFile(null);
    setPreview(null);
    setOutcome(next);
    setFailure(nextFailure);
    setFormKey((k) => k + 1);
  };

  const toggleType = (type: GoalsImportDataType) => {
    const next = dataTypes.includes(type) ? dataTypes.filter((item) => item !== type) : [...dataTypes, type];
    setDataTypes(GOALS_IMPORT_DATA_TYPES.filter((item) => next.includes(item)));
  };

  const handleUpload = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const chosen = new FormData(event.currentTarget).get("file");
    setOutcome(null);
    if (!(chosen instanceof File) || chosen.size === 0) return setFailure("NO_FILE");
    // Early, friendlier check; the server enforces the same limit.
    if (chosen.size > maxFileBytes) return setFailure("FILE_TOO_LARGE");
    const options = toOptions(limitToScope, dataTypes, scope, allowNonDraft);
    if (!options) return setFailure("INCOMPLETE_SCOPE");
    setFailure(null);
    startTransition(async () => {
      const body = new FormData();
      body.set("file", chosen);
      body.set("options", JSON.stringify(options));
      let result: Awaited<ReturnType<typeof previewGoalsImport>>;
      try {
        result = await previewGoalsImport(body);
      } catch {
        // Preview never writes, so a failed call only needs a retry.
        return setFailure("FAILED");
      }
      if (!result.ok) return setFailure(result.code);
      setFile(chosen);
      setPreview({ view: result.preview, options });
    });
  };

  const handleConfirm = () => {
    if (!file || !preview) return;
    setFailure(null);
    startTransition(async () => {
      const body = new FormData();
      body.set("file", file);
      body.set("options", JSON.stringify(preview.options));
      body.set("fingerprint", preview.view.fingerprint);
      let result: Awaited<ReturnType<typeof confirmGoalsImport>>;
      try {
        result = await confirmGoalsImport(body);
      } catch {
        // May or may not have committed; confirming again is safe (a committed import answers STALE).
        return setFailure("NETWORK");
      }
      if (!result.ok) return result.code === "STALE" ? reset(null, "STALE") : setFailure(result.code);
      reset({ kind: "imported", counts: result.counts });
    });
  };

  return (
    <section aria-labelledby="goals-import-title" className="rounded-2xl border border-line bg-surface p-6 sm:p-8">
      <h1 id="goals-import-title" className="text-2xl font-semibold text-ink">
        {t("goals.title")}
      </h1>
      <p className="mt-2 max-w-prose text-ink-soft">{t("goals.intro")}</p>
      {guide}

      <datalist id={PEOPLE_OPTIONS_ID}>
        {people.map((person) => (
          <option key={person.amei} value={person.amei} label={`${person.name} (${person.amei})`} />
        ))}
      </datalist>

      <form key={formKey} onSubmit={handleUpload} className="mt-6 grid gap-5">
        <fieldset className="rounded-2xl border border-line bg-surface p-4 sm:p-5" disabled={isLocked}>
          <legend className="px-1 text-base font-semibold text-ink">{t("goals.scopeTitle")}</legend>
          <label className={CHOICE_CARD}>
            <input
              type="checkbox"
              checked={limitToScope}
              onChange={(event) => setLimitToScope(event.target.checked)}
              aria-describedby="goals-scope-hint"
              className="mt-0.5 size-4 shrink-0 accent-(--color-accent)"
            />
            <span>
              <span className="block font-semibold text-ink">{t("goals.limitToScope")}</span>
              <span id="goals-scope-hint" className="mt-0.5 block text-sm text-ink-soft">
                {t("goals.limitToScopeHint")}
              </span>
            </span>
          </label>
        </fieldset>

        {limitToScope && (
          <>
            <fieldset className="rounded-2xl border border-line bg-surface p-4 sm:p-5" disabled={isLocked}>
              <legend className="px-1 text-base font-semibold text-ink">{tExport("whichData")}</legend>
              <div className="mt-1 grid gap-2 sm:grid-cols-3">
                {GOALS_IMPORT_DATA_TYPES.map((type) => (
                  <label key={type} className={CHOICE_CARD}>
                    <input
                      type="checkbox"
                      checked={dataTypes.includes(type)}
                      onChange={() => toggleType(type)}
                      className="mt-0.5 size-4 shrink-0 accent-(--color-accent)"
                    />
                    <span>
                      <span className="block font-semibold text-ink">{tExport(`dataTypes.${type}.label`)}</span>
                      <span className="mt-0.5 block text-sm text-ink-soft">{tExport(`dataTypes.${type}.hint`)}</span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
            <PeopleScopeField value={scope} onChange={setScope} departments={departments} names={names} disabled={isLocked} />
          </>
        )}

        <fieldset className="rounded-2xl border border-line bg-surface p-4 sm:p-5" disabled={isLocked}>
          <legend className="px-1 text-base font-semibold text-ink">{t("goals.overrideTitle")}</legend>
          <label className={CHOICE_CARD}>
            <input
              type="checkbox"
              checked={allowNonDraft}
              onChange={(event) => setAllowNonDraft(event.target.checked)}
              aria-describedby="goals-override-hint"
              className="mt-0.5 size-4 shrink-0 accent-(--color-accent)"
            />
            <span>
              <span className="block font-semibold text-ink">{t("goals.allowNonDraft")}</span>
              <span id="goals-override-hint" className="mt-0.5 block text-sm text-ink-soft">
                {t("goals.allowNonDraftHint")}
              </span>
            </span>
          </label>
        </fieldset>

        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <label className="flex flex-col gap-1">
            <span className="font-semibold text-ink">{t("goals.chooseFile")}</span>
            <input type="file" name="file" accept={ACCEPT} required disabled={isLocked} className="min-h-11 text-sm text-ink" />
            <span className="text-sm text-ink-soft">{t("goals.fileHint", { mb: maxFileMb })}</span>
          </label>
          <button type="submit" disabled={isLocked} className={SECONDARY_BUTTON}>
            {isPending && !preview ? t("uploading") : t("upload")}
          </button>
        </div>
      </form>

      <div aria-live="polite" className="mt-4">
        {failure && (
          <p className="font-semibold text-danger">
            {failure === "INCOMPLETE_SCOPE" ? t("goals.incompleteScope") : t(`failure.${failure}`, { mb: maxFileMb })}
          </p>
        )}
        {outcome && <GoalsOutcome outcome={outcome} />}
      </div>

      {preview && (
        <GoalsPreviewSection
          preview={preview.view}
          isPending={isPending}
          onConfirm={handleConfirm}
          onReject={() => reset({ kind: "rejected" })}
        />
      )}
    </section>
  );
}

function GoalsOutcome({ outcome }: { outcome: Outcome }) {
  const t = useTranslations("admin.import");
  if (outcome.kind === "rejected") return <p className="font-semibold text-ink">{t("rejected")}</p>;
  const { newCount, changedCount, errorCount } = outcome.counts;
  return <p className="font-semibold text-ink">{t("goals.imported", { created: newCount, changed: changedCount, errors: errorCount })}</p>;
}
