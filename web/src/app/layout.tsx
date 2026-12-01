import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "ZaloKC Bot — Sổ Công Nợ CTV Kim Cương & AI Đọc Bill Chuyển Khoản",
  description:
    "Bot Zalo quản lý bán Kim Cương theo rate từng nhóm CTV và tự động đọc ảnh bill chuyển khoản đối soát STK bằng Gemini AI.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="vi">
      <body className="min-h-screen bg-slate-50 text-slate-900 antialiased">
        {children}
      </body>
    </html>
  );
}
