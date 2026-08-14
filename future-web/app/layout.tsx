import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "HumanOS — Personal Operating System",
  description: "A future-mobile interface for your time, energy and personal AI.",
  icons: { icon: "/favicon.svg" },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="zh-CN"><body>{children}</body></html>;
}
