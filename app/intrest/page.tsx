import type { Metadata } from "next"
import { InterestPage } from "@/components/home/interest-page"

export const metadata: Metadata = {
  title: "Schedule a call — Elevate",
  description:
    "Share your name, email, and a convenient time. Elevate will reach out to schedule a call.",
}

export default function IntrestRoute() {
  return <InterestPage />
}
