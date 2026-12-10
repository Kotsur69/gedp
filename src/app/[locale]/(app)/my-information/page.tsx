import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { SURFACE_TILE, SURFACE_TILE_ICON } from "@/components/home/home-tiles";
import { screenMetadata } from "@/components/shell/empty-tab";
import { BarChartIcon, IdCardIcon } from "@/components/shell/icons";

export function generateMetadata() {
  return screenMetadata("myInformation");
}

// v2-20 (plan v2 D13, screenshot M1): the "Moje informacje" tab is a row of tiles - CV and Oceny.
// Thrive is skipped for now (D13), so it has no tile. Same tiles as the dashboard (home-tiles.tsx);
// no per-person data here, so the page needs no Suspense.
export default async function MyInformationPage() {
  const t = await getTranslations();
  const tiles = [
    { href: "/my-information/cv", label: t("myInformation.cv"), Icon: IdCardIcon },
    { href: "/my-information/ratings", label: t("myInformation.ratings"), Icon: BarChartIcon },
  ];
  return (
    <section aria-labelledby="screen-title">
      {/* The tab strip already names the screen (M1 shows only the tiles); the h1 is for screen readers. */}
      <h1 id="screen-title" className="sr-only">
        {t("nav.myInformation")}
      </h1>
      <ul className="grid grid-cols-2 gap-4 sm:max-w-xl">
        {tiles.map(({ href, label, Icon }) => (
          <li key={href}>
            <Link href={href} className={SURFACE_TILE}>
              <span aria-hidden="true" className={SURFACE_TILE_ICON}>
                <Icon className="size-6" />
              </span>
              <span className="text-lg leading-tight font-semibold">{label}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
