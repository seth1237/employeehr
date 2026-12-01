import crypto from "crypto"
import { EmailSuppression, type EmailSuppressionReason } from "../models/EmailSuppression"
import { EmailEvent, type EmailEventType } from "../models/EmailEvent"

export function normalizeMarketingEmail(email: string) {
  return String(email || "").trim().toLowerCase()
}

export function hasValidMarketingEmail(email: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizeMarketingEmail(email))
}

export function parseManualEmails(raw: string | string[] | undefined) {
  const chunks = Array.isArray(raw) ? raw : [String(raw || "")]
  const found = chunks
    .flatMap((value) => String(value || "").split(/[\s,;]+/g))
    .map((value) => normalizeMarketingEmail(value))
    .filter((value) => hasValidMarketingEmail(value))
  return Array.from(new Set(found))
}

export async function suppressedEmailSet(orgId: string) {
  const rows = await EmailSuppression.find({ org_id: orgId, active: true }).select("email").lean()
  return new Set(rows.map((row) => normalizeMarketingEmail(row.email)))
}

export async function suppressMarketingEmail(params: {
  orgId: string
  email: string
  reason: EmailSuppressionReason
  source?: string
  notes?: string
}) {
  const email = normalizeMarketingEmail(params.email)
  if (!email) return
  await EmailSuppression.findOneAndUpdate(
    { org_id: params.orgId, email },
    {
      $set: {
        reason: params.reason,
        source: params.source || "",
        notes: params.notes || "",
        active: true,
      },
    },
    { upsert: true },
  )
}

export async function recordEmailEvent(params: {
  orgId: string
  campaignId: string
  recipientKey: string
  email: string
  eventType: EmailEventType
  url?: string
  meta?: Record<string, unknown>
}) {
  const eventKey = [
    params.campaignId,
    params.recipientKey,
    params.eventType,
    params.url || "",
    params.eventType === "opened" || params.eventType === "clicked"
      ? Math.floor(Date.now() / 1000)
      : "once",
  ].join(":")
  try {
    await EmailEvent.create({
      org_id: params.orgId,
      campaignId: params.campaignId,
      recipientKey: params.recipientKey,
      email: normalizeMarketingEmail(params.email),
      eventType: params.eventType,
      eventKey,
      url: params.url || "",
      meta: params.meta,
      eventAt: new Date(),
    })
  } catch (error: any) {
    if (error?.code !== 11000) throw error
  }
}

export function unsubscribeToken(campaignId: string, recipientKey: string) {
  const secret = String(process.env.JWT_SECRET || "elevate-email-unsub")
  return crypto
    .createHmac("sha256", secret)
    .update(`${campaignId}:${recipientKey}`)
    .digest("hex")
    .slice(0, 24)
}

export function unsubscribeUrl(assetBaseUrl: string, campaignId: string, recipientKey: string) {
  const token = unsubscribeToken(campaignId, recipientKey)
  const base = String(assetBaseUrl || "").replace(/\/$/, "")
  return `${base}/api/stock/public/email/unsubscribe/${encodeURIComponent(campaignId)}/${encodeURIComponent(recipientKey)}?t=${token}`
}
