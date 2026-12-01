import { getTranslations } from "next-intl/server";
import { GOALS_IMPORT_DATA_TYPES } from "@/domain/goals-import";
import { GOALS_COLUMNS, GOALS_SHEET_NAMES, type GoalsColumn } from "@/server/import/goals-columns";
import { MAX_IMPORT_ROWS } from "@/server/import/table";

// "How to prepare the file" on the goals and documents import tab (PL/EN from the glossary). Sheet
// names and columns are generated from goals-columns.ts, so the instruction always matches what the
// importer accepts. The format is a proposal until HR answers Q-14.

const RULE_KEYS = ["format", "template", "key", "matching", "optional", "values", "documents", "scope"] as const;

const CELL = "border-b border-line px-3 py-2 align-top";
const HEAD = `${CELL} text-left font-semibold text-ink`;

export async function GoalsImportGuide() {
  const t = await getTranslations("admin.import.goals.guide");
  const tGuide = await getTranslations("admin.import.guide");
  const requiredLabel = (column: GoalsColumn) => (column.columnRequired ? tGuide("required") : tGuide("optional"));

  return (
    <details className="mt-6 rounded-2xl border border-line bg-canvas p-5">
      <summary className="min-h-11 cursor-pointer content-center font-semibold text-ink">{t("title")}</summary>
      <h3 className="mt-3 font-semibold text-ink">{tGuide("rulesTitle")}</h3>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-ink">
        {RULE_KEYS.map((key) => (
          <li key={key}>{t(`rules.${key}`, { maxRows: MAX_IMPORT_ROWS })}</li>
        ))}
      </ul>

      {GOALS_IMPORT_DATA_TYPES.map((type) => (
        <section key={type} className="mt-5">
          <h3 className="font-semibold text-ink">
            {t("sheetTitle")} <code>{GOALS_SHEET_NAMES[type]}</code>
          </h3>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr>
                  <th scope="col" className={HEAD}>{tGuide("columnHeader")}</th>
                  <th scope="col" className={HEAD}>{tGuide("requiredHeader")}</th>
                  <th scope="col" className={HEAD}>{tGuide("descriptionHeader")}</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(GOALS_COLUMNS[type] as Readonly<Record<string, GoalsColumn>>).map(([field, column]) => (
                  <tr key={field}>
                    <td className={CELL}>
                      <code className="font-semibold">{column.header}</code>
                    </td>
                    <td className={CELL}>{requiredLabel(column)}</td>
                    {/* Keys are built from GOALS_COLUMNS; goals-messages.test.ts checks the glossary has every one. */}
                    <td className={CELL}>{t(`columns.${type}.${field}` as "columns.groupGoals.year")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}
      <p className="mt-3 text-sm text-ink-soft">{t("formatNote")}</p>
    </details>
  );
}
