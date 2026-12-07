import { notFound } from "next/navigation";

// Unknown URLs: proxy.ts rewrites every page request into /[locale], so an unmatched path lands
// here instead of Next's unstyled built-in 404, and [locale]/not-found.tsx renders it.
export default function UnknownPage(): never {
  notFound();
}
