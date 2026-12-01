import Link from "next/link";
import { getTranslations } from "next-intl/server";

// The two tabs of the HR import page: employee structure (HR-01..03) and goals and documents
// (HR-11, HR-12). Real links (each tab is its own URL), with the current one marked for screen readers.

export type ImportTab = "structure" | "goals";

const TABS: readonly { key: ImportTab; href: string }[] = [
  { key: "structure", href: "/admin/import" },
  { key: "goals", href: "/admin/import/goals" },
];

const TAB =
  "inline-flex min-h-11 items-center border-b-2 px-4 font-semibold transition duration-200 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent motion-reduce:transition-none";

export async function ImportTabs({ active }: { active: ImportTab }) {
  const t = await getTranslations("admin.import.tabs");
  return (
    <nav aria-label={t("label")} className="mb-4">
      <ul className="flex flex-wrap gap-1 border-b border-line">
        {TABS.map(({ key, href }) => {
          const isActive = key === active;
          return (
            <li key={key}>
              <Link
                href={href}
                aria-current={isActive ? "page" : undefined}
                className={`${TAB} ${isActive ? "border-accent text-accent" : "border-transparent text-ink-soft hover:border-line-strong hover:text-ink"}`}
              >
                {t(key)}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
