import { RootProvider } from "fumadocs-ui/provider/next";
import "./global.css";
import { Inter, Plus_Jakarta_Sans } from "next/font/google";
import { GeistMono } from "geist/font/mono";
import type { Metadata, Viewport } from "next";

// A local preview of the docs for contributors. tmux-ide.com renders these same
// pages in its own app; nothing here is deployed.
//
// Faces by role: Inter carries body and interface text, Plus Jakarta Sans
// carries every heading, Geist Mono carries machine tokens. global.css maps
// these variables onto roles.
const inter = Inter({ subsets: ["latin"], display: "swap", variable: "--font-inter" });
const jakarta = Plus_Jakarta_Sans({
  subsets: ["latin"],
  display: "swap",
  variable: "--font-plus-jakarta",
});

export const metadata: Metadata = {
  title: { default: "tmux-ide docs (preview)", template: "%s | tmux-ide docs (preview)" },
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  colorScheme: "light dark",
};

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="en"
      className={`${inter.variable} ${jakarta.variable} ${GeistMono.variable}`}
      suppressHydrationWarning
    >
      <body className="flex flex-col min-h-screen">
        <a href="#main-content" className="marketing-skip-action skip-link">
          Skip to content
        </a>
        <RootProvider>{children}</RootProvider>
      </body>
    </html>
  );
}
