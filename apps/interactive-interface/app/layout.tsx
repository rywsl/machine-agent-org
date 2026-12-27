import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "交互界面 · MAO",
  description: "MAO production interactive interface",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}

