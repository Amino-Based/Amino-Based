// Global 404 for URLs that match no route at all.
//
// This project has two root layouts — `app/(frontend)/layout.tsx` for the
// storefront and `app/(payload)/layout.tsx` for the Payload admin — so there is
// no single layout Next can compose a site-wide 404 from. Without this file an
// unmatched URL falls back to Next's bare built-in 404 page instead of the
// branded one. See `not-found.md` ("global-not-found.js") in the installed Next
// docs; it is enabled by `experimental.globalNotFound` in next.config.mjs.
//
// This file bypasses layout rendering, so it has to bring its own <html>/<body>,
// global stylesheet and fonts. Route-level `notFound()` calls still render
// `app/(frontend)/not-found.tsx` inside the storefront layout as before.
import type { Metadata } from "next";
import { Syncopate, Michroma, Open_Sans, Cormorant_Garamond } from "next/font/google";
import "./globals.css";
import NotFoundContent from "./(frontend)/not-found";

const futuristicFont = Syncopate({
  subsets: ["latin"],
  weight: ["400", "700"],
  variable: "--font-futuristic",
});

const michromaFont = Michroma({
  subsets: ["latin"],
  weight: ["400"],
  variable: "--font-michroma",
});

const openSansFont = Open_Sans({
  subsets: ["latin"],
  weight: ["300", "400", "500", "600", "700", "800"],
  variable: "--font-opensans",
});

const cormorantFont = Cormorant_Garamond({
  subsets: ["latin"],
  weight: ["300", "400", "500", "600", "700"],
  variable: "--font-cormorant",
});

export const metadata: Metadata = {
  title: "Page Not Found | Amino Based",
  description:
    "The requested page or research protocol could not be located in the Amino Based archive.",
  robots: { index: false, follow: false },
};

export default function GlobalNotFound() {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, maximum-scale=5, viewport-fit=cover"
        />
      </head>
      <body
        suppressHydrationWarning
        className={`${futuristicFont.variable} ${michromaFont.variable} ${openSansFont.variable} ${cormorantFont.variable} font-opensans antialiased bg-black text-white`}
      >
        <NotFoundContent />
      </body>
    </html>
  );
}
