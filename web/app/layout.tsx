import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import iconPng from "../assets/manolo-icon.png";
import "./globals.css";

export const metadata: Metadata = {
  title: "Manolo · Next workspace",
  description: "The Manolo household workspace.",
  // The tab icon is a bundled asset rather than a file at the export root. A packaged workspace ships only
  // `index.html` and `_next/static/...`, so an icon outside that namespace is refused by both the export check and
  // the artifact packager; importing it here lets the bundler emit it under `_next/static/media/`, which the
  // revision-prefixed URL then reaches in either build.
  icons: { icon: [{ url: iconPng.src, type: "image/png", sizes: "64x64" }] },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
};

// Runs while the body is parsed, before the shell paints, so a Solarized owner never sees a dark flash. It reads only the
// legacy preference key and falls back to the dark palette; the relay hashes it like every other inline script.
const THEME_BOOTSTRAP =
  'try{var t=localStorage.getItem("manolo.theme");' +
  'if(t==="dark"||t==="solarized-light"||t==="solarized-dark")document.documentElement.dataset.theme=t}catch(e){}';

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="bg-background text-foreground antialiased">
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP }} />
        {children}
      </body>
    </html>
  );
}
