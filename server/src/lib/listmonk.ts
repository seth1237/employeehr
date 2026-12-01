import { EmailCampaign } from "../models/EmailCampaign"

const PASSTHROUGH_TEMPLATE = "Elevate raw HTML"
const TEST_LIST_NAME = "Elevate ERP tests"

type ListmonkConfig = {
  url: string
  username: string
  token: string
}

export type ListmonkEngineStatus = {
  engine: "listmonk" | "smtp"
  connected: boolean
  url?: string
  error?: string
}

export type ListmonkSubscriberInput = {
  email: string
  name: string
  contactName?: string
  contactRole?: string
  location?: string
  key?: string
}

function listmonkConfig(): ListmonkConfig | null {
  const url = String(process.env.LISTMONK_URL || "").replace(/\/$/, "").trim()
  const username = String(
    process.env.LISTMONK_API_USER ||
      process.env.LISTMONK_USERNAME ||
      process.env.LISTMONK_USER ||
      "",
  ).trim()
  const token = String(
    process.env.LISTMONK_API_TOKEN ||
      process.env.LISTMONK_TOKEN ||
      process.env.LISTMONK_PASSWORD ||
      "",
  ).trim()
  const disabled = String(process.env.LISTMONK_ENABLED || "true").toLowerCase() === "false"
  if (disabled || !url || !username || !token) return null
  return { url, username, token }
}

function listmonkAuthHeader(config: ListmonkConfig) {
  return `Basic ${Buffer.from(`${config.username}:${config.token}`).toString("base64")}`
}

function listmonkUrlCandidates(config: ListmonkConfig) {
  const publicUrl = String(process.env.LISTMONK_PUBLIC_URL || "").replace(/\/$/, "").trim()
  return Array.from(new Set([config.url, publicUrl].filter(Boolean)))
}

let resolvedListmonkUrl: string | null = null

async function resolveListmonkUrl(config: ListmonkConfig) {
  if (resolvedListmonkUrl) return resolvedListmonkUrl
  let lastError = "Listmonk is unreachable"
  for (const base of listmonkUrlCandidates(config)) {
    try {
      const response = await fetch(`${base}/api/lists?page=1&per_page=1&minimal=true`, {
        headers: { Authorization: listmonkAuthHeader(config) },
        signal: AbortSignal.timeout(4000),
      })
      if (response.ok) {
        resolvedListmonkUrl = base
        return base
      }
      lastError = `Listmonk ${base} returned ${response.status}`
    } catch (error: any) {
      lastError = error?.message || lastError
    }
  }
  throw new Error(lastError)
}

export function isListmonkEnabled() {
  return Boolean(listmonkConfig())
}

export function toListmonkTemplate(template: string) {
  return String(template || "")
    .replace(/\{Contact person name\}/gi, "{{ .Subscriber.Attribs.contactName }}")
    .replace(/\{Contact person\}/gi, "{{ .Subscriber.Attribs.contactName }}")
    .replace(/\{contact_person_name\}/gi, "{{ .Subscriber.Attribs.contactName }}")
    .replace(/\{contact_name\}/gi, "{{ .Subscriber.Attribs.contactName }}")
    .replace(/\{first_name\}/gi, "{{ .Subscriber.FirstName }}")
    .replace(/\{First name\}/gi, "{{ .Subscriber.FirstName }}")
    .replace(/\{client_name\}/gi, "{{ .Subscriber.Attribs.clientName }}")
    .replace(/\{Client name\}/gi, "{{ .Subscriber.Attribs.clientName }}")
    .replace(/\{facility\}/gi, "{{ .Subscriber.Attribs.clientName }}")
    .replace(/\{Facility\}/gi, "{{ .Subscriber.Attribs.clientName }}")
    .replace(/\{location\}/gi, "{{ .Subscriber.Attribs.location }}")
    .replace(/\{Location\}/gi, "{{ .Subscriber.Attribs.location }}")
    .replace(/\{role\}/gi, "{{ .Subscriber.Attribs.role }}")
    .replace(/\{Role\}/gi, "{{ .Subscriber.Attribs.role }}")
    .replace(/\{name\}/gi, "{{ .Subscriber.Name }}")
    .replace(/\{email\}/gi, "{{ .Subscriber.Email }}")
    .replace(/\{phone\}/gi, "{{ .Subscriber.Attribs.phone }}")
}

async function listmonkRequest<T = any>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const config = listmonkConfig()
  if (!config) throw new Error("Listmonk is not configured")
  const base = await resolveListmonkUrl(config)
  const headers: Record<string, string> = {
    Authorization: listmonkAuthHeader(config),
  }
  if (body !== undefined) headers["Content-Type"] = "application/json"
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await response.text()
  let json: any = {}
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    json = { message: text }
  }
  if (!response.ok) {
    throw new Error(json.message || `Listmonk ${method} ${path} failed (${response.status})`)
  }
  return (json.data ?? json) as T
}

function unwrapCampaign(data: any) {
  if (Array.isArray(data)) return data[0]
  return data
}

async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>) {
  const out: R[] = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) || 1 }, async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      out[index] = await fn(items[index])
    }
  })
  await Promise.all(workers)
  return out
}

export async function getListmonkStatus(): Promise<ListmonkEngineStatus> {
  const config = listmonkConfig()
  if (!config) {
    return { engine: "smtp", connected: false }
  }
  const publicUrl = String(process.env.LISTMONK_PUBLIC_URL || "").replace(/\/$/, "").trim()
  try {
    const connectedUrl = await resolveListmonkUrl(config)
    return { engine: "listmonk", connected: true, url: publicUrl || connectedUrl }
  } catch (error: any) {
    return {
      engine: "listmonk",
      connected: false,
      url: publicUrl || config.url,
      error: error.message || "Listmonk is unreachable",
    }
  }
}

async function ensurePassthroughTemplate() {
  const templates = (await listmonkRequest<any[]>("GET", "/api/templates")) || []
  const existing = templates.find(
    (item) => item?.name === PASSTHROUGH_TEMPLATE && item?.type === "campaign",
  )
  if (existing?.id) return Number(existing.id)
  const created = unwrapCampaign(
    await listmonkRequest("POST", "/api/templates", {
      name: PASSTHROUGH_TEMPLATE,
      type: "campaign",
      body: '{{ template "content" . }}',
    }),
  )
  return Number(created?.id)
}

async function findListByName(name: string) {
  const data = await listmonkRequest<any>(
    "GET",
    `/api/lists?query=${encodeURIComponent(name)}&per_page=all&minimal=true`,
  )
  const results = Array.isArray(data?.results) ? data.results : Array.isArray(data) ? data : []
  return results.find((item: any) => String(item?.name || "") === name)
}

export async function ensureListmonkList(name: string, tags: string[] = []) {
  const existing = await findListByName(name)
  if (existing?.id) return Number(existing.id)
  const created = await listmonkRequest<any>("POST", "/api/lists", {
    name,
    type: "private",
    optin: "single",
    tags,
    description: "Created by Elevate ERP email marketing",
  })
  return Number(created.id)
}

async function findSubscriberByEmail(email: string) {
  const safe = email.replace(/'/g, "''")
  const data = await listmonkRequest<any>(
    "GET",
    `/api/subscribers?query=${encodeURIComponent(`subscribers.email = '${safe}'`)}&per_page=1`,
  )
  const results = Array.isArray(data?.results) ? data.results : []
  return results[0] || null
}

async function upsertSubscriber(listId: number, row: ListmonkSubscriberInput) {
  const email = String(row.email || "").trim().toLowerCase()
  const contactName = String(row.contactName || row.name || "").trim()
  const payload = {
    email,
    name: contactName || row.name,
    status: "enabled",
    lists: [listId],
    preconfirm_subscriptions: true,
    attribs: {
      contactName,
      firstName: contactName.split(/\s+/).filter(Boolean)[0] || contactName,
      clientName: row.name,
      location: row.location || "",
      role: row.contactRole || "",
      elevateKey: row.key || "",
    },
  }
  try {
    const created = await listmonkRequest<any>("POST", "/api/subscribers", payload)
    return Number(created?.id)
  } catch (error: any) {
    const existing = await findSubscriberByEmail(email)
    if (!existing?.id) throw error
    await listmonkRequest("PATCH", `/api/subscribers/${existing.id}`, {
      name: payload.name,
      status: "enabled",
      attribs: payload.attribs,
      preconfirm_subscriptions: true,
    })
    await listmonkRequest("PUT", "/api/subscribers/lists", {
      ids: [existing.id],
      action: "add",
      target_list_ids: [listId],
      status: "confirmed",
    })
    return Number(existing.id)
  }
}

export async function syncListmonkSubscribers(listId: number, rows: ListmonkSubscriberInput[]) {
  await mapPool(rows, 6, (row) => upsertSubscriber(listId, row))
}

export async function sendListmonkTest(params: {
  subject: string
  html: string
  to: string
  fromEmail?: string
}) {
  const templateId = await ensurePassthroughTemplate()
  const listId = await ensureListmonkList(TEST_LIST_NAME, ["elevate", "test"])
  const subject = `[TEST] ${toListmonkTemplate(params.subject)}`
  const body = toListmonkTemplate(params.html)
  const campaign = unwrapCampaign(
    await listmonkRequest("POST", "/api/campaigns", {
      name: `Elevate test ${new Date().toISOString()}`,
      subject,
      lists: [listId],
      from_email: params.fromEmail || undefined,
      type: "regular",
      content_type: "html",
      body,
      template_id: templateId,
      tags: ["elevate-test"],
      messenger: "email",
    }),
  )
  try {
    await listmonkRequest("POST", `/api/campaigns/${campaign.id}/test`, {
      subscribers: [params.to],
      name: campaign.name,
      subject,
      lists: [listId],
      from_email: params.fromEmail || undefined,
      type: "regular",
      content_type: "html",
      body,
      template_id: templateId,
      messenger: "email",
    })
  } finally {
    await listmonkRequest("DELETE", `/api/campaigns/${campaign.id}`).catch(() => undefined)
  }
}

export async function launchListmonkCampaign(params: {
  name: string
  subject: string
  html: string
  fromEmail?: string
  orgId: string
  recipients: ListmonkSubscriberInput[]
}) {
  const templateId = await ensurePassthroughTemplate()
  const listName = `Elevate: ${params.name}`.slice(0, 90)
  const listId = await ensureListmonkList(listName, ["elevate", params.orgId])
  await syncListmonkSubscribers(listId, params.recipients)
  const campaign = unwrapCampaign(
    await listmonkRequest("POST", "/api/campaigns", {
      name: listName,
      subject: toListmonkTemplate(params.subject),
      lists: [listId],
      from_email: params.fromEmail || undefined,
      type: "regular",
      content_type: "html",
      body: toListmonkTemplate(params.html),
      template_id: templateId,
      tags: ["elevate", params.orgId],
      messenger: "email",
    }),
  )
  const started = unwrapCampaign(
    await listmonkRequest("PUT", `/api/campaigns/${campaign.id}/status`, { status: "running" }),
  )
  return {
    listId,
    campaignId: Number(started?.id || campaign.id),
    uuid: String(started?.uuid || campaign.uuid || ""),
    status: String(started?.status || "running"),
    toSend: Number(started?.to_send || params.recipients.length),
  }
}

export async function setListmonkCampaignStatus(
  campaignId: number,
  status: "running" | "paused" | "cancelled",
) {
  return unwrapCampaign(
    await listmonkRequest("PUT", `/api/campaigns/${campaignId}/status`, { status }),
  )
}

function mapListmonkStatus(status: string) {
  if (status === "running") return "sending"
  if (status === "paused") return "paused"
  if (status === "finished") return "completed"
  if (status === "cancelled") return "failed"
  if (status === "scheduled") return "scheduled"
  if (status === "draft") return "queued"
  return "sending"
}

export async function syncListmonkCampaignById(campaignMongoId: string) {
  const doc = await EmailCampaign.findById(campaignMongoId)
  if (!doc?.listmonkCampaignId) return doc
  try {
    const data = await listmonkRequest<any>(
      "GET",
      `/api/campaigns/${doc.listmonkCampaignId}?no_body=true`,
    )
    const nextStatus = mapListmonkStatus(String(data.status || ""))
    doc.listmonkStatus = String(data.status || "")
    doc.sentCount = Number(data.sent || 0)
    doc.openedCount = Number(data.views || doc.openedCount || 0)
    doc.clickedCount = Number(data.clicks || doc.clickedCount || 0)
    doc.bouncedCount = Number(data.bounces || doc.bouncedCount || 0)
    doc.queuedCount = Math.max(0, Number(data.to_send || 0) - Number(data.sent || 0))
    doc.status = nextStatus as any
    if (nextStatus === "completed" || nextStatus === "failed") {
      for (const recipient of doc.recipients) {
        if (recipient.status === "queued") {
          recipient.status = nextStatus === "failed" ? "failed" : "sent"
          if (nextStatus !== "failed") recipient.sentAt = recipient.sentAt || new Date()
        }
      }
    }
    await doc.save()
  } catch (error: any) {
    console.error("[Listmonk] sync failed", campaignMongoId, error.message || error)
  }
  return doc
}

export async function syncListmonkCampaigns(orgId: string) {
  if (!isListmonkEnabled()) return
  const rows = await EmailCampaign.find({
    org_id: orgId,
    engine: "listmonk",
    listmonkCampaignId: { $gt: 0 },
    status: { $in: ["queued", "sending", "paused"] },
  })
    .select("_id")
    .limit(20)
    .lean()
  for (const row of rows) {
    await syncListmonkCampaignById(String(row._id))
  }
}

export function listmonkFromEmail(branding: { name?: string; email?: string }) {
  const email = String(branding.email || process.env.LISTMONK_FROM_EMAIL || "").trim()
  if (!email) return undefined
  const name = String(branding.name || "Elevate").replace(/[<>]/g, "")
  return `${name} <${email}>`
}
