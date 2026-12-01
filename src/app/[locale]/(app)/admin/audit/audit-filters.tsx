import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { changeTypeValue } from "@/domain/audit-log";
import type { AuditChangeType, AuditFilters } from "@/server/audit-log";
import { CONTROL, LABEL, PRIMARY_BUTTON } from "../export/form-styles";
import { changeLabels } from "./change-labels";

// Filters of the audit log viewer (HR-09): who made the change, whom it is about, a date range in
// company time and the change type. A plain GET form, like the employee list: the filters become
// the URL, so a filtered view can be bookmarked or sent to a colleague, and works without JS.
// Submitting drops `page`, so a new filter always starts on page 1.

export const PEOPLE_OPTIONS_ID = "audit-people-options";

type AuditFiltersFormProps = { filters: AuditFilters; changeTypes: readonly AuditChangeType[] };

/** Change types grouped by entity, in the order the database returned them (entity, action). */
function groupByEntity(changeTypes: readonly AuditChangeType[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const { entity, action } of changeTypes) groups.set(entity, [...(groups.get(entity) ?? []), action]);
  return groups;
}

export async function AuditFiltersForm({ filters, changeTypes }: AuditFiltersFormProps) {
  const t = await getTranslations("admin.audit");
  const labels = await changeLabels();
  const groups = groupByEntity(changeTypes);
  // A type from an old bookmark that no longer occurs stays selected, so the form shows the truth.
  const known = changeTypes.some(
    (type) => changeTypeValue(type.entity) === filters.type || changeTypeValue(type.entity, type.action) === filters.type,
  );

  return (
    <form
      method="get"
      role="search"
      aria-labelledby="audit-filters-title"
      className="mt-6 rounded-2xl border border-line bg-surface p-4 sm:p-5"
    >
      <h2 id="audit-filters-title" className="text-base font-semibold text-ink">
        {t("filtersTitle")}
      </h2>
      <div className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div>
          <label htmlFor="audit-actor" className={LABEL}>
            {t("actor")}
          </label>
          <input
            id="audit-actor"
            name="actor"
            defaultValue={filters.actor}
            maxLength={20}
            list={PEOPLE_OPTIONS_ID}
            autoComplete="off"
            spellCheck={false}
            aria-describedby="audit-actor-hint"
            className={`${CONTROL} uppercase`}
          />
          <p id="audit-actor-hint" className="mt-1 text-sm text-ink-soft">
            {t("ameiHint")}
          </p>
        </div>
        <div>
          <label htmlFor="audit-employee" className={LABEL}>
            {t("affectedEmployee")}
          </label>
          <input
            id="audit-employee"
            name="employee"
            defaultValue={filters.employee}
            maxLength={20}
            list={PEOPLE_OPTIONS_ID}
            autoComplete="off"
            spellCheck={false}
            aria-describedby="audit-employee-hint"
            className={`${CONTROL} uppercase`}
          />
          <p id="audit-employee-hint" className="mt-1 text-sm text-ink-soft">
            {t("affectedHint")}
          </p>
        </div>
        <fieldset className="sm:col-span-2">
          <legend className={LABEL}>{t("dateRange")}</legend>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="audit-from" className="block text-sm text-ink-soft">
                {t("from")}
              </label>
              <input id="audit-from" name="from" type="date" defaultValue={filters.from} className={CONTROL} />
            </div>
            <div>
              <label htmlFor="audit-to" className="block text-sm text-ink-soft">
                {t("to")}
              </label>
              <input id="audit-to" name="to" type="date" defaultValue={filters.to} className={CONTROL} />
            </div>
          </div>
        </fieldset>
        <div className="sm:col-span-2">
          <label htmlFor="audit-type" className={LABEL}>
            {t("changeType")}
          </label>
          <select id="audit-type" name="type" defaultValue={filters.type} className={CONTROL}>
            <option value="">{t("anyChange")}</option>
            {filters.type && !known && <option value={filters.type}>{filters.type}</option>}
            {[...groups].map(([entity, actions]) => (
              <optgroup key={entity} label={labels.entity(entity)}>
                <option value={changeTypeValue(entity)}>{t("allOfEntity", { entity: labels.entity(entity) })}</option>
                {actions.map((action) => (
                  <option key={action} value={changeTypeValue(entity, action)}>
                    {labels.action(action)}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button type="submit" className={PRIMARY_BUTTON}>
          {t("apply")}
        </button>
        <Link
          href="/admin/audit"
          className="inline-flex min-h-11 items-center rounded-xl px-3 font-semibold text-accent underline-offset-4 hover:underline focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          {t("clear")}
        </Link>
      </div>
    </form>
  );
}
