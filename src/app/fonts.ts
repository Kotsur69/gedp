import localFont from "next/font/local";

// Plus Jakarta Sans (SIL OFL): geometric sans-serif bundled locally for offline/CI builds.
// Shared by the two documents: the root layout and global-error.tsx.
export const brandFont = localFont({
  variable: "--font-brand",
  display: "swap",
  src: [
    { path: "./fonts/PlusJakartaSans-Regular.woff2", weight: "400", style: "normal" },
    { path: "./fonts/PlusJakartaSans-SemiBold.woff2", weight: "600", style: "normal" },
  ],
});
