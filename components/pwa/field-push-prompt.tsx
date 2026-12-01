"use client"

import { useEffect, useState } from "react"
import { Bell, BellOff } from "lucide-react"
import { Button } from "@/components/ui/button"
import { isStandalonePwa } from "@/lib/pwa-install"
import {
  enablePushNotifications,
  notificationPermission,
  pushSupported,
  shouldOfferPush,
} from "@/lib/push-client"

type Props = {
  appName: string
}

export function FieldPushPrompt({ appName }: Props) {
  const [visible, setVisible] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")

  useEffect(() => {
    if (!pushSupported()) return
    const permission = notificationPermission()
    if (permission === "granted") {
      void enablePushNotifications().catch(() => undefined)
      setVisible(false)
      return
    }
    if (!shouldOfferPush()) return
    const dismissed = window.sessionStorage.getItem("elevate-push-dismissed") === "1"
    if (dismissed) return
    setVisible(isStandalonePwa() || permission === "default")
  }, [])

  if (!visible) return null

  const enable = async () => {
    setBusy(true)
    setMessage("")
    try {
      await enablePushNotifications()
      setVisible(false)
    } catch (error: any) {
      setMessage(error?.message || "Could not enable alerts")
    } finally {
      setBusy(false)
    }
  }

  const dismiss = () => {
    window.sessionStorage.setItem("elevate-push-dismissed", "1")
    setVisible(false)
  }

  return (
    <div className="border-b border-teal-100 bg-teal-50 px-3 py-2">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-teal-950 sm:text-sm">
          Turn on alerts so {appName} can notify you when a ticket, job, or update comes in — even if the app is closed.
        </p>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button size="sm" className="h-8 gap-1.5" onClick={() => void enable()} disabled={busy}>
            <Bell className="h-3.5 w-3.5" />
            {busy ? "Enabling…" : "Enable alerts"}
          </Button>
          <Button size="sm" variant="ghost" className="h-8 px-2 text-teal-900" onClick={dismiss} disabled={busy}>
            <BellOff className="h-3.5 w-3.5" />
            <span className="sr-only">Not now</span>
          </Button>
        </div>
      </div>
      {message ? <p className="mt-1 text-xs text-rose-700">{message}</p> : null}
    </div>
  )
}
