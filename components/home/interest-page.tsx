"use client"

import { FormEvent, useMemo, useState } from "react"
import Link from "next/link"
import { LOGIN_HREF, NAV, SIGNUP_HREF } from "@/lib/landing/site"
import { tinos } from "@/app/fonts"
import { getApiUrl } from "@/lib/apiBase"

function minDateTime() {
  const date = new Date()
  date.setMinutes(date.getMinutes() - (date.getMinutes() % 15), 0, 0)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

const fieldClass =
  "mt-1.5 h-12 w-full rounded-xl border border-[#e1e0e5] bg-white px-3.5 text-[15px] text-[#10151d] outline-none transition placeholder:text-[#9a9aa1] focus:border-[#296ff0] focus:ring-2 focus:ring-[#296ff0]/25"
const pillLink =
  "inline-flex h-11 items-center justify-center rounded-full px-5 text-sm no-underline transition"
const primaryBtn =
  "inline-flex h-12 w-full items-center justify-center rounded-full bg-[#296ff0] px-5 text-[15px] font-semibold text-white shadow-[0_3px_6px_rgba(0,0,0,0.18),0_0_0_1px_#296ff0] transition hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-55"

export function InterestPage() {
  const earliest = useMemo(() => minDateTime(), [])
  const [name, setName] = useState("")
  const [email, setEmail] = useState("")
  const [convenientTime, setConvenientTime] = useState("")
  const [honeypot, setHoneypot] = useState("")
  const [sending, setSending] = useState(false)
  const [error, setError] = useState("")
  const [thanks, setThanks] = useState("")

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (sending) return
    setError("")
    setSending(true)
    try {
      const response = await fetch(`${getApiUrl()}/api/public/interest`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          email: email.trim(),
          convenientTime,
          companyWebsite: honeypot,
        }),
      })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok || payload?.success === false) {
        throw new Error(payload?.message || "Could not send your request.")
      }
      setThanks(name.trim().split(/\s+/)[0] || "")
      setName("")
      setEmail("")
      setConvenientTime("")
      setHoneypot("")
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send your request.")
    } finally {
      setSending(false)
    }
  }

  return (
    <div className={`${tinos.variable} min-h-svh bg-[#f1f0f3] text-[#10151d]`}>
      <header className="flex h-[70px] items-center gap-5 border-b border-[#e1e0e5] bg-[#f1f0f3] px-6">
        <Link href="/" className="inline-flex items-center" aria-label="Elevate home">
          <img src="/elevate-logo.png" alt="Elevate" className="h-8 w-auto" />
        </Link>
        <nav className="ml-auto flex items-center gap-5 text-sm text-[#66656b]" aria-label="Main">
          {NAV.map((item) => (
            <Link key={item.href} href={item.href} className="hidden no-underline hover:text-[#1d5dde] md:inline">
              {item.label}
            </Link>
          ))}
          <Link href={LOGIN_HREF} className="no-underline hover:text-[#1d5dde]">
            Login
          </Link>
          <Link
            href={SIGNUP_HREF}
            className={`${pillLink} h-9 bg-[#296ff0] text-white hover:brightness-105`}
          >
            Signup
          </Link>
        </nav>
      </header>

      <main className="mx-auto w-[min(520px,calc(100%-48px))] py-16 md:py-[4.5rem]">
        <p className={`${tinos.className} m-0 text-center text-[1.05rem] tracking-[-0.03em] text-[#3d74f5]`}>
          Schedule a call
        </p>
        <h1
          className={`${tinos.className} mt-2 text-center text-[clamp(2.1rem,5vw,3.1rem)] font-normal leading-[1.08] tracking-[-0.06em] text-[#10151d]`}
        >
          Tell us when to reach you
        </h1>
        <p className="mx-auto mt-4 max-w-[34rem] text-center text-[1.02rem] leading-[1.45] text-[#606065]">
          Three fields. We email you back, and someone from Elevate will call at a time that works.
        </p>

        <form
          className="mt-10 rounded-[22px] border border-[#e8e7eb] bg-gradient-to-b from-white to-[#fbfbfc] p-6 shadow-[0_-1px_1px_rgba(0,0,0,0.04),0_1px_2px_#fff] sm:p-8"
          onSubmit={(event) => void submit(event)}
          noValidate
        >
          <label htmlFor="interest-name" className="block text-[0.86rem] text-[#3a3d44]">
            Name <span className="text-[#b42318]">*</span>
          </label>
          <input
            id="interest-name"
            name="name"
            autoComplete="name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Your name"
            required
            className={fieldClass}
          />

          <label htmlFor="interest-email" className="mt-5 block text-[0.86rem] text-[#3a3d44]">
            Email <span className="text-[#b42318]">*</span>
          </label>
          <input
            id="interest-email"
            name="email"
            type="email"
            autoComplete="email"
            inputMode="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="you@company.com"
            required
            className={fieldClass}
          />

          <label htmlFor="interest-time" className="mt-5 block text-[0.86rem] text-[#3a3d44]">
            Convenient time <span className="text-[#b42318]">*</span>
          </label>
          <input
            id="interest-time"
            name="convenientTime"
            type="datetime-local"
            min={earliest}
            step={900}
            value={convenientTime}
            onChange={(event) => setConvenientTime(event.target.value)}
            required
            className={fieldClass}
          />
          <p className="mt-1.5 text-[0.8rem] text-[#7a7b80]">Pick a day and time that is easy for a call.</p>

          <div className="absolute -left-[9999px] h-0 overflow-hidden" aria-hidden="true">
            <label htmlFor="interest-company">Company website</label>
            <input
              id="interest-company"
              name="companyWebsite"
              tabIndex={-1}
              autoComplete="off"
              value={honeypot}
              onChange={(event) => setHoneypot(event.target.value)}
            />
          </div>

          {error ? <p className="mt-4 text-[0.9rem] text-[#b42318]">{error}</p> : null}

          <button className={`${primaryBtn} mt-6`} type="submit" disabled={sending}>
            {sending ? "Sending…" : "Request a call"}
          </button>
        </form>
      </main>

      <footer className="mx-auto mt-auto w-[min(1040px,calc(100%-48px))] border-t border-[#e1e0e5] py-8 text-[#66656b]">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-4">
          <Link href="/" className="inline-flex items-center" aria-label="Elevate home">
            <img src="/elevate-logo.png" alt="Elevate logo" className="h-8 w-auto" />
          </Link>
          <nav className="flex flex-wrap gap-x-5 gap-y-2 text-sm md:ml-auto" aria-label="Footer">
            {NAV.map((item) => (
              <Link key={item.href} href={item.href} className="no-underline hover:text-[#1d5dde]">
                {item.label}
              </Link>
            ))}
            <Link href={LOGIN_HREF} className="no-underline hover:text-[#1d5dde]">
              Login
            </Link>
            <Link href={SIGNUP_HREF} className="no-underline hover:text-[#1d5dde]">
              Signup
            </Link>
          </nav>
        </div>
        <p className="mt-4 text-[0.84rem] leading-snug">
          Elevate — inventory, payroll, procurement, and manufacturing in one hub.
        </p>
      </footer>

      {thanks ? (
        <div
          className="fixed inset-0 z-50 grid place-items-center bg-[#10151d]/40 p-6"
          role="dialog"
          aria-modal="true"
          aria-labelledby="interest-thanks-title"
        >
          <div className="w-[min(420px,100%)] rounded-[22px] border border-[#e8e7eb] bg-white p-8 text-center shadow-[0_18px_50px_rgba(16,21,29,0.18)]">
            <p className={`${tinos.className} m-0 text-[1.05rem] tracking-[-0.03em] text-[#3d74f5]`}>
              Request received
            </p>
            <h2
              id="interest-thanks-title"
              className={`${tinos.className} mt-2 text-[2rem] font-normal leading-tight tracking-[-0.05em] text-[#10151d]`}
            >
              Thank you{thanks ? `, ${thanks}` : ""}
            </h2>
            <p className="mt-3 text-base leading-relaxed text-[#606065]">
              Someone will reach out soon to schedule your call.
            </p>
            <div className="mt-6 flex flex-col gap-2.5">
              <Link className={primaryBtn} href={SIGNUP_HREF}>
                Create a free account
              </Link>
              <button
                type="button"
                className="inline-flex h-12 w-full items-center justify-center rounded-full border border-[#d7d7df] bg-gradient-to-b from-white to-[#fbfbfc] px-5 text-[15px] font-semibold text-[#10151d]"
                onClick={() => setThanks("")}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
