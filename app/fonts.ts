import localFont from "next/font/local"
import { GeistSans } from "geist/font/sans"
import { GeistMono } from "geist/font/mono"

export { GeistSans, GeistMono }

export const tinos = localFont({
  src: "./fonts/Tinos-Regular.ttf",
  variable: "--font-serif",
  display: "swap",
  weight: "400",
})
