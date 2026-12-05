import type { ReactNode } from "react";
import "./globals.css";

export const metadata = { title: "OneMargin — prediction positions as perp margin", description: "Use pm-AMM YES/NO tokens as Phoenix perp margin." };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
