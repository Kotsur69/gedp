"use client";

import { useSyncExternalStore } from "react";
import { PRIMARY_ACTION, SECONDARY_ACTION, StatusCard } from "@/components/status-card";
import { LOCALE_COOKIE, resolveLocale } from "@/i18n/config";
import { resolveTheme, THEME_COOKIE } from "@/theme/config";
import messages from "../../messages/global-error.json";
import { brandFont } from "./fonts";
import "./globals.css";

// Last-resort 500 page: shown only when the root layout ([locale]/layout.tsx) itself fails, so it
// renders its own <html>, global styles and font. next-intl is not available here; the texts come
// from messages/global-error.json (kept equal to errors.* by src/i18n/messages.test.ts) and the
// language and theme from the same cookies the app uses.

type GlobalErrorProps = {
  /** Server errors reach the browser without their message; `digest` matches the server log entry. */
  error: Error & { digest?: string };
  retry: () => void;
};

/** Cookie value by name; undefined on the server and when the cookie is missing. */
function readCookie(name: string): string | undefined {
  const prefix = `${name}=`;
  return document.cookie
    .split("; ")
    .find((part) => part.startsWith(prefix))
    ?.slice(prefix.length);
}

// Cookies do not notify on change; the values are read once per render, which is all this page needs.
const subscribeNever = () => () => {};
const clientLocale = () => resolveLocale(readCookie(LOCALE_COOKIE));
const clientTheme = () => resolveTheme(readCookie(THEME_COOKIE));

export default function GlobalError({ error, retry }: GlobalErrorProps) {
  // Server snapshot = the app defaults (Polish, light); the browser then applies the cookies.
  const locale = useSyncExternalStore(subscribeNever, clientLocale, () => resolveLocale(undefined));
  const theme = useSyncExternalStore(subscribeNever, clientTheme, () => resolveTheme(undefined));
  const t = messages[locale];
  const { digest } = error;
  // A function replacer: "$&" or "$1" in the digest must stay literal text.
  const footnote = digest ? t.reference.replace("{digest}", () => digest) : undefined;

  return (
    <html lang={locale} data-theme={theme} className={`${brandFont.variable} h-full antialiased`}>
      <body className="flex min-h-full flex-col font-sans">
        <title>{t.serverError}</title>
        <StatusCard
          code="500"
          title={t.serverError}
          description={t.serverErrorDescription}
          footnote={footnote}
          focusTitle
        >
          <button type="button" onClick={() => retry()} className={PRIMARY_ACTION}>
            {t.retry}
          </button>
          {/* A full reload on purpose: a client navigation would reuse the root layout that just failed. */}
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <a href="/" className={SECONDARY_ACTION}>
            {t.backHome}
          </a>
        </StatusCard>
      </body>
    </html>
  );
}
