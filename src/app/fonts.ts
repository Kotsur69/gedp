import localFont from "next/font/local";

// Gilroy: ArcelorMittal brand typeface (Branding/fonts). Regular for text, SemiBold for headings.
// Shared by the two documents: the root layout and global-error.tsx.
export const gilroy = localFont({
  variable: "--font-gilroy",
  display: "swap",
  src: [
    { path: "./fonts/Gilroy-Regular.woff2", weight: "400", style: "normal" },
    { path: "./fonts/Gilroy-SemiBold.woff2", weight: "600", style: "normal" },
  ],
});
