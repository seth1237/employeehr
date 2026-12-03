import localFont from "next/font/local"

export const GeistSans = localFont({
  src: "./fonts/Geist-Variable.woff2",
  variable: "--font-geist-sans",
  display: "swap",
  weight: "100 900",
})

export const GeistMono = localFont({
  src: "./fonts/GeistMono-Variable.woff2",
  variable: "--font-geist-mono",
  display: "swap",
  adjustFontFallback: false,
  weight: "100 900",
})

export const tinos = localFont({
  src: "./fonts/Tinos-Regular.ttf",
  variable: "--font-serif",
  display: "swap",
  weight: "400",
})
