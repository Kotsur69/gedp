import type { Metadata } from "next";
import { cookies } from "next/headers";
import { connection } from "next/server";
import { type ReactNode, Suspense } from "react";
import { NextIntlClientProvider } from "next-intl";
import { getLocale, getMessages, getTranslations } from "next-intl/server";
import { LOCALES } from "@/i18n/config";
import { resolveTheme, THEME_COOKIE } from "@/theme/config";
import { brandFont } from "../fonts";
import "../globals.css";

// Both languages are known routes; proxy.ts picks the language from the cookie.
export function generateStaticParams() {
  return LOCALES.map((locale) => ({ locale }));
}

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("common");
  return { title: t("appName"), description: t("metaDescription") };
}

// Nonce-based CSP (SEC-05, proxy.ts) needs every script tag rendered per request: a prerendered
// shell has no nonce and the browser blocks it. Suspense around the whole document plus
// connection() makes each route fully dynamic, so Next stamps the request nonce everywhere.
export default function RootLayout({ children }: LayoutProps<"/[locale]">) {
  return (
    <Suspense>
      <RootDocument>{children}</RootDocument>
    </Suspense>
  );
}

async function RootDocument({ children }: { children: ReactNode }) {
  await connection();
  const [locale, store, messages] = await Promise.all([getLocale(), cookies(), getMessages()]);
  // The theme comes from the cookie on the server, so the first paint is already right (no flash).
  // The switcher sets the same attribute after hydration and saves the cookie, so they stay equal.
  const theme = resolveTheme(store.get(THEME_COOKIE)?.value);
  return (
    <html lang={locale} data-theme={theme} className={`${brandFont.variable} h-full antialiased`}>
      <body className="flex min-h-full flex-col font-sans">
        {/* Only the errors namespace reaches the client: error.tsx is a Client Component. */}
        <NextIntlClientProvider messages={{ errors: messages.errors }}>{children}</NextIntlClientProvider>
      </body>
    </html>
  );
}
