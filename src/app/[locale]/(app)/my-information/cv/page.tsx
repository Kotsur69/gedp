import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { EmptyTab } from "@/components/shell/empty-tab";

// v2-20: the target of the "CV" tile. The CV model and editor come in v2-21 (D14, D15); until then
// the tile leads here instead of to a 404.

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations();
  return { title: t("header.screen", { app: t("common.appName"), screen: t("myInformation.cv") }) };
}

export default async function CvPage() {
  const t = await getTranslations("myInformation");
  return <EmptyTab tab="myInformation" reason="comingSoon" title={t("cv")} />;
}
