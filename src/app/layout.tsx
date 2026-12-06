import type { ReactNode } from "react";
import "./globals.css";

export const metadata = { title: "OneMargin — prediction positions as perp margin", description: "Use pm-AMM YES/NO tokens as Phoenix perp margin." };
// Without this, phones lay the page out at desktop width (~980px) and scale
// it down — tables overflow off-screen and text is unreadable.
export const viewport = { width: "device-width", initialScale: 1 };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
