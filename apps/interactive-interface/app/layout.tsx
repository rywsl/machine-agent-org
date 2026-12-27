import "./globals.css";

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang={process.env.MAO_INTERFACE_LOCALE ?? "und"}><body>{children}</body></html>;
}

