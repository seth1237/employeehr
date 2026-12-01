import * as webPushNs from "web-push"
import { PushConfig } from "../models/PushConfig"
import { PushSubscription } from "../models/PushSubscription"

const webpush = ((webPushNs as any).default || webPushNs) as typeof import("web-push")

export type PushPayload = {
  title: string
  body: string
  url?: string
  tag?: string
  type?: string
}

type VapidKeys = { publicKey: string; privateKey: string; subject: string }

let cached: VapidKeys | null = null
let vapidReady = false

function defaultSubject() {
  return String(process.env.VAPID_SUBJECT || "mailto:system@elevatehub.co.ke").trim()
}

async function loadVapidKeys(): Promise<VapidKeys> {
  if (cached) return cached
  const fromEnvPublic = String(process.env.VAPID_PUBLIC_KEY || "").trim()
  const fromEnvPrivate = String(process.env.VAPID_PRIVATE_KEY || "").trim()
  if (fromEnvPublic && fromEnvPrivate) {
    cached = {
      publicKey: fromEnvPublic,
      privateKey: fromEnvPrivate,
      subject: defaultSubject(),
    }
    return cached
  }

  let row = await PushConfig.findOne({ key: "vapid" }).lean()
  if (!row) {
    const generated = webpush.generateVAPIDKeys()
    row = await PushConfig.findOneAndUpdate(
      { key: "vapid" },
      {
        $setOnInsert: {
          key: "vapid",
          publicKey: generated.publicKey,
          privateKey: generated.privateKey,
          subject: defaultSubject(),
        },
      },
      { upsert: true, new: true },
    ).lean()
  }
  cached = {
    publicKey: String(row?.publicKey || ""),
    privateKey: String(row?.privateKey || ""),
    subject: String(row?.subject || defaultSubject()),
  }
  return cached
}

async function ensureVapid() {
  const keys = await loadVapidKeys()
  if (!keys.publicKey || !keys.privateKey) {
    throw new Error("Push notifications are not configured")
  }
  if (!vapidReady) {
    webpush.setVapidDetails(keys.subject, keys.publicKey, keys.privateKey)
    vapidReady = true
  }
  return keys
}

export async function getVapidPublicKey() {
  const keys = await ensureVapid()
  return keys.publicKey
}

function frontendOrigin() {
  return String(process.env.FRONTEND_URL || "https://www.elevatehub.co.ke").replace(/\/$/, "")
}

export function absoluteAppUrl(path?: string) {
  const href = String(path || "/engineer").trim() || "/engineer"
  if (href.startsWith("http://") || href.startsWith("https://")) return href
  return `${frontendOrigin()}${href.startsWith("/") ? href : `/${href}`}`
}

export async function sendPushToUsers(userIds: string[], payload: PushPayload) {
  const ids = Array.from(new Set((userIds || []).map((id) => String(id || "").trim()).filter(Boolean)))
  if (!ids.length) return
  try {
    await ensureVapid()
  } catch {
    return
  }

  const rows = await PushSubscription.find({ userId: { $in: ids } }).lean()
  if (!rows.length) return

  const body = JSON.stringify({
    title: payload.title,
    body: payload.body,
    url: absoluteAppUrl(payload.url),
    tag: payload.tag || payload.type || "elevate",
    type: payload.type || "",
  })

  await Promise.all(
    rows.map(async (row) => {
      try {
        await webpush.sendNotification(
          {
            endpoint: row.endpoint,
            keys: {
              p256dh: row.keys.p256dh,
              auth: row.keys.auth,
            },
          },
          body,
          { TTL: 60 * 60 * 12, urgency: "high" },
        )
      } catch (error: any) {
        const status = Number(error?.statusCode || 0)
        if (status === 404 || status === 410 || status === 403) {
          await PushSubscription.deleteOne({ _id: row._id }).catch(() => undefined)
        }
      }
    }),
  )
}
