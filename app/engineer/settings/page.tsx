"use client"

import { useEffect, useState } from "react"
import { engineeringApi, pushApi } from "@/lib/api"
import {
  disablePushNotifications,
  enablePushNotifications,
  notificationPermission,
  pushSupported,
} from "@/lib/push-client"
import { PageLoadingSkeleton } from "@/components/admin/ui/page-states"
import { EngineerHeader, EngineerPage } from "@/components/engineer/engineer-ui"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Checkbox } from "@/components/ui/checkbox"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { useToast } from "@/hooks/use-toast"
import {
  ENGINEER_NOTIFY_MODES,
  ENGINEER_NOTIFY_TYPES,
  defaultEngineerNotifyPrefs,
  type EngineerNotifyMode,
  type EngineerNotifyPrefs,
} from "@/lib/engineer-notify"

export default function EngineerSettingsPage() {
  const { toast } = useToast()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [leadAlwaysEmailed, setLeadAlwaysEmailed] = useState(false)
  const [email, setEmail] = useState("")
  const [prefs, setPrefs] = useState<EngineerNotifyPrefs>(defaultEngineerNotifyPrefs)
  const [pushEnabled, setPushEnabled] = useState(false)
  const [pushBusy, setPushBusy] = useState(false)
  const [pushError, setPushError] = useState("")

  useEffect(() => {
    Promise.all([
      engineeringApi.getNotificationSettings().catch(() => ({ data: null })),
      pushApi.status().catch(() => ({ data: { enabled: false, devices: 0 } })),
    ])
      .then(([settingsRes, pushRes]) => {
        const data = settingsRes.data || settingsRes
        if (data?.prefs) {
          setPrefs({
            ...defaultEngineerNotifyPrefs(),
            ...data.prefs,
            types: { ...defaultEngineerNotifyPrefs().types, ...(data.prefs.types || {}) },
          })
        }
        setLeadAlwaysEmailed(Boolean(data?.leadAlwaysEmailed))
        setEmail(String(data?.email || ""))
        setPushEnabled(Boolean(pushRes.data?.enabled) && notificationPermission() === "granted")
      })
      .catch(() => undefined)
      .finally(() => setLoading(false))
  }, [])

  const togglePush = async (on: boolean) => {
    setPushBusy(true)
    setPushError("")
    try {
      if (on) {
        await enablePushNotifications()
        setPushEnabled(true)
        toast({ title: "Phone alerts on" })
      } else {
        await disablePushNotifications()
        setPushEnabled(false)
        toast({ title: "Phone alerts off" })
      }
    } catch (error: any) {
      setPushError(error?.message || "Could not update phone alerts")
    } finally {
      setPushBusy(false)
    }
  }

  const save = async () => {
    setSaving(true)
    try {
      await engineeringApi.saveNotificationSettings(prefs)
      toast({ title: "Settings saved" })
    } catch (error: any) {
      toast({
        title: "Could not save settings",
        description: error?.message || "Try again.",
        variant: "destructive",
      })
    } finally {
      setSaving(false)
    }
  }

  if (loading) return <PageLoadingSkeleton title="Settings" />

  return (
    <EngineerPage>
      <EngineerHeader
        title="Settings"
        description="Choose how you are reminded about scheduled duties and other updates."
      />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Phone and desktop alerts</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-slate-600">
            After you install this app, allow alerts so a new ticket, assigned job, or update still reaches you when the app is closed. Email is still sent.
          </p>
          {!pushSupported() ? (
            <p className="text-sm text-amber-800">
              This browser cannot show push alerts. On iPhone, add the app to the Home Screen first, then open it from there.
            </p>
          ) : (
            <div className="flex flex-wrap gap-2">
              <Button
                className="h-11"
                disabled={pushBusy || (pushEnabled && notificationPermission() === "granted")}
                onClick={() => void togglePush(true)}
              >
                {pushBusy ? "Updating…" : pushEnabled ? "Alerts enabled" : "Enable phone alerts"}
              </Button>
              {pushEnabled ? (
                <Button
                  className="h-11"
                  variant="outline"
                  disabled={pushBusy}
                  onClick={() => void togglePush(false)}
                >
                  Turn off
                </Button>
              ) : null}
            </div>
          )}
          {pushError ? <p className="text-sm text-rose-700">{pushError}</p> : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Email notifications</CardTitle>
        </CardHeader>
        <CardContent className="space-y-5">
          {email ? (
            <p className="text-sm text-slate-600">
              Alerts go to <span className="font-medium text-slate-900">{email}</span>
            </p>
          ) : null}
          {leadAlwaysEmailed ? (
            <div className="rounded-lg border border-teal-200 bg-teal-50 px-3 py-2.5 text-sm text-teal-950">
              As technical service lead, every team action is emailed to you even if you turn personal alerts off.
            </div>
          ) : null}

          <RadioGroup
            value={prefs.mode}
            onValueChange={(value) =>
              setPrefs((prev) => ({ ...prev, mode: value as EngineerNotifyMode }))
            }
            className="gap-3"
          >
            {ENGINEER_NOTIFY_MODES.map((item) => (
              <label
                key={item.id}
                className="flex cursor-pointer items-start gap-3 rounded-lg border border-slate-200 bg-white p-3"
              >
                <RadioGroupItem value={item.id} id={`notify-${item.id}`} className="mt-0.5" />
                <span>
                  <span className="block text-sm font-medium text-slate-900">{item.label}</span>
                  <span className="mt-0.5 block text-xs text-slate-500">{item.description}</span>
                </span>
              </label>
            ))}
          </RadioGroup>

          {prefs.mode === "selective" ? (
            <div className="space-y-3 rounded-lg border border-slate-200 p-3">
              <p className="text-sm font-medium text-slate-900">Notify me about</p>
              {ENGINEER_NOTIFY_TYPES.map((item) => (
                <label key={item.id} className="flex items-start gap-3">
                  <Checkbox
                    checked={prefs.types[item.id]}
                    onCheckedChange={(checked) =>
                      setPrefs((prev) => ({
                        ...prev,
                        types: { ...prev.types, [item.id]: checked === true },
                      }))
                    }
                    className="mt-0.5"
                  />
                  <span>
                    <Label className="text-sm font-medium">{item.label}</Label>
                    <p className="text-xs text-slate-500">{item.description}</p>
                  </span>
                </label>
              ))}
            </div>
          ) : null}

          <Button className="h-11 w-full sm:w-auto" disabled={saving} onClick={() => void save()}>
            {saving ? "Saving…" : "Save settings"}
          </Button>
        </CardContent>
      </Card>
    </EngineerPage>
  )
}
