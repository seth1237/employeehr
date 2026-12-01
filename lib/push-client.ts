import { pushApi } from "@/lib/api"
import { isStandalonePwa } from "@/lib/pwa-install"

export function pushSupported() {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  )
}

export function notificationPermission() {
  if (typeof Notification === "undefined") return "unsupported"
  return Notification.permission
}

function urlBase64ToUint8Array(base64String: string) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/")
  const raw = window.atob(base64)
  const output = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i += 1) output[i] = raw.charCodeAt(i)
  return output
}

function currentPlatform() {
  const path = window.location.pathname
  if (path.startsWith("/sales")) return "sales"
  if (path.startsWith("/engineer")) return "engineer"
  return "app"
}

export async function ensureServiceWorker() {
  if (!("serviceWorker" in navigator)) {
    throw new Error("This browser cannot keep the app running in the background")
  }
  const existing = await navigator.serviceWorker.getRegistration("/")
  if (existing) return existing
  return navigator.serviceWorker.register("/sw.js", { scope: "/" })
}

export async function enablePushNotifications() {
  if (!pushSupported()) {
    throw new Error("Notifications are not supported on this device")
  }
  await ensureServiceWorker()
  const permission =
    Notification.permission === "granted" ? "granted" : await Notification.requestPermission()
  if (permission !== "granted") {
    throw new Error("Allow notifications in the phone settings, then try again")
  }
  const registration = await navigator.serviceWorker.ready
  const keyRes = await pushApi.getPublicKey()
  const publicKey = keyRes.data?.publicKey || (keyRes as any).publicKey
  if (!publicKey) throw new Error("Could not load the notification key")

  let subscription = await registration.pushManager.getSubscription()
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    })
  }
  const json = subscription.toJSON()
  const endpoint = json.endpoint || subscription.endpoint
  const p256dh = json.keys?.p256dh || ""
  const auth = json.keys?.auth || ""
  if (!endpoint || !p256dh || !auth) {
    throw new Error("This device did not return a push subscription")
  }
  await pushApi.subscribe({
    endpoint,
    keys: { p256dh, auth },
    platform: currentPlatform(),
  })
  return true
}

export async function disablePushNotifications() {
  if (!pushSupported()) return
  const registration = await navigator.serviceWorker.getRegistration("/")
  const subscription = await registration?.pushManager.getSubscription()
  const endpoint = subscription?.endpoint
  if (subscription) await subscription.unsubscribe().catch(() => undefined)
  await pushApi.unsubscribe(endpoint).catch(() => undefined)
}

export function shouldOfferPush() {
  if (!pushSupported()) return false
  const isIos = /iphone|ipad|ipod/i.test(window.navigator.userAgent)
  if (isIos && !isStandalonePwa()) return false
  return Notification.permission !== "denied"
}
