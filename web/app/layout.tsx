import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "Manolo · Next workspace",
  description: "The Manolo household workspace.",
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
