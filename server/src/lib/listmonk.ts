import { Company } from "../models/Company"
import { EmailCampaign } from "../models/EmailCampaign"
import { ListmonkTenantMap } from "../models/ListmonkTenantMap"
import { decryptSecret } from "../utils/encryption"
import { extractMarketingEmail } from "./email-suppression"

export type ListmonkConfig = {
  url: string
  username: string
  token: string
  fromEmail?: string
  publicUrl?: string
  authMode: "token" | "basic"
  source: "tenant" | "system"
}

export type ListmonkEngineStatus = {
  engine: "listmonk" | "smtp"
  connected: boolean
  source?: "tenant" | "system"
  url?: string
  fromEmail?: string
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

const PASSTHROUGH_TEMPLATE = "Elevate raw HTML"
const urlCache = new Map<string, string>()

function authMode(): "token" | "basic" {
  return String(process.env.LISTMONK_AUTH || "token").toLowerCase() === "basic" ? "basic" : "token"
}

function systemListmonkConfig(): ListmonkConfig | null {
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
  return {
    url,
    username,
    token,
    fromEmail: String(process.env.LISTMONK_FROM_EMAIL || "").trim() || undefined,
    publicUrl: String(process.env.LISTMONK_PUBLIC_URL || "").replace(/\/$/, "").trim() || undefined,
    authMode: authMode(),
    source: "system",
  }
}

function tenantListmonkConfig(company: {
  emailConfig?: {
    listmonk?: {
      enabled?: boolean
      url?: string
      apiUser?: string
      apiToken?: string
      fromEmail?: string
    }
  }
} | null): ListmonkConfig | null {
  const row = company?.emailConfig?.listmonk
  if (!row || row.enabled === false) return null
  const url = String(row.url || "").replace(/\/$/, "").trim()
  const username = String(row.apiUser || "").trim()
  const token = String(row.apiToken ? decryptSecret(row.apiToken) : "").trim()
  if (!url || !username || !token) return null
  return {
    url,
    username,
    token,
    fromEmail: String(row.fromEmail || "").trim() || undefined,
    authMode: authMode(),
    source: "tenant",
  }
}

/**
 * Resolve Listmonk credentials for a tenant.
 * Tenants without their own Listmonk setup must use company SMTP — do not fall back
 * to the shared system Listmonk instance for marketing sends.
 * System Listmonk is only returned when orgId is omitted (platform/admin checks).
 */
export async function resolveListmonkConfig(orgId?: string): Promise<ListmonkConfig | null> {
  if (orgId) {
    const company = await Company.findById(orgId).select("emailConfig.listmonk").lean()
    return tenantListmonkConfig(company)
  }
  return systemListmonkConfig()
}

export function isSystemListmonkConfigured() {
  return Boolean(systemListmonkConfig())
}

/** True only when this org has its own Listmonk credentials enabled. */
export async function isListmonkEnabled(orgId?: string) {
  if (!orgId) return Boolean(systemListmonkConfig())
  return Boolean(await resolveListmonkConfig(orgId))
}

function listmonkAuthHeader(config: ListmonkConfig) {
  if (config.authMode === "basic") {
    return `Basic ${Buffer.from(`${config.username}:${config.token}`).toString("base64")}`
  }
  return `token ${config.username}:${config.token}`
}

function tenantListName(orgId: string) {
  const id = String(orgId || "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 32)
  return `t${id}-clients`
}

async function resolveListmonkUrl(config: ListmonkConfig) {
  const cacheKey = `${config.url}|${config.username}`
  const cached = urlCache.get(cacheKey)
  if (cached) return cached
  const publicUrl = String(config.publicUrl || "").replace(/\/$/, "").trim()
  const bases = Array.from(new Set([config.url, publicUrl].filter(Boolean)))
  let lastError = "Listmonk is unreachable"
  for (const base of bases) {
    try {
      const response = await fetch(`${base}/api/lists?page=1&per_page=1&minimal=true`, {
        headers: { Authorization: listmonkAuthHeader(config) },
        signal: AbortSignal.timeout(4000),
      })
      if (response.ok) {
        urlCache.set(cacheKey, base)
        return base
      }
      lastError = `Listmonk ${base} returned ${response.status}`
    } catch (error: any) {
      lastError = error?.message || lastError
    }
  }
  throw new Error(lastError)
}

async function listmonkRequest<T = any>(
  config: ListmonkConfig,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const base = await resolveListmonkUrl(config)
  const requestPath = path.startsWith("/api") ? path : `/api${path}`
  const exec = (mode: "token" | "basic") =>
    fetch(`${base}${requestPath}`, {
      method,
      headers: {
        Authorization: listmonkAuthHeader({ ...config, authMode: mode }),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  let response = await exec(config.authMode)
  if (response.status === 401) {
    response = await exec(config.authMode === "basic" ? "token" : "basic")
  }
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

export async function getListmonkStatus(orgId?: string): Promise<ListmonkEngineStatus> {
  const config = await resolveListmonkConfig(orgId)
  if (!config) {
    return {
      engine: "smtp",
      connected: true,
      source: undefined,
      fromEmail: undefined,
    }
  }
  try {
    const connectedUrl = await resolveListmonkUrl(config)
    const fromEmail = await listmonkFromEmail(orgId || "", {}).catch(() => config.fromEmail)
    return {
      engine: "listmonk",
      connected: true,
      source: config.source,
      url: config.publicUrl || connectedUrl,
      fromEmail,
    }
  } catch (error: any) {
    return {
      engine: "listmonk",
      connected: false,
      source: config.source,
      url: config.publicUrl || config.url,
      error: error.message || "Listmonk is unreachable",
    }
  }
}

async function ensurePassthroughTemplate(config: ListmonkConfig) {
  const templates = (await listmonkRequest<any[]>(config, "GET", "/api/templates")) || []
  const existing = templates.find(
    (item) => item?.name === PASSTHROUGH_TEMPLATE && item?.type === "campaign",
  )
  if (existing?.id) return Number(existing.id)
  const created = unwrapCampaign(
    await listmonkRequest(config, "POST", "/api/templates", {
      name: PASSTHROUGH_TEMPLATE,
      type: "campaign",
      body: '{{ template "content" . }}',
    }),
  )
  return Number(created?.id)
}

async function findListByName(config: ListmonkConfig, name: string) {
  const data = await listmonkRequest<any>(
    config,
    "GET",
    `/api/lists?query=${encodeURIComponent(name)}&per_page=all&minimal=true`,
  )
  const results = Array.isArray(data?.results) ? data.results : Array.isArray(data) ? data : []
  return results.find((item: any) => String(item?.name || "") === name)
}

export async function ensureTenantClientList(orgId: string) {
  const config = await resolveListmonkConfig(orgId)
  if (!config) throw new Error("Listmonk is not configured")
  const listName = tenantListName(orgId)
  const mapped = await ListmonkTenantMap.findOne({ org_id: orgId })
  if (mapped?.listmonk_list_id) {
    if (mapped.using_tenant_credentials === (config.source === "tenant") && mapped.list_name === listName) {
      return mapped.listmonk_list_id
    }
  }
  const existing = await findListByName(config, listName)
  const listId = existing?.id
    ? Number(existing.id)
    : Number(
        (
          await listmonkRequest<any>(config, "POST", "/api/lists", {
            name: listName,
            type: "private",
            optin: "single",
            tags: ["elevate", orgId],
            description: `ERP tenant ${orgId}`,
          })
        )?.id,
      )
  await ListmonkTenantMap.findOneAndUpdate(
    { org_id: orgId },
    {
      $set: {
        list_name: listName,
        listmonk_list_id: listId,
        using_tenant_credentials: config.source === "tenant",
      },
    },
    { upsert: true },
  )
  return listId
}

async function assertListOwned(orgId: string, listId: number) {
  const mapped = await ListmonkTenantMap.findOne({ org_id: orgId, listmonk_list_id: listId })
  if (mapped) return
  const config = await resolveListmonkConfig(orgId)
  if (!config) throw new Error("Listmonk is not configured")
  try {
    const list = await listmonkRequest<any>(config, "GET", `/api/lists/${listId}`)
    const tags = Array.isArray(list?.tags) ? list.tags.map((tag: any) => String(tag)) : []
    if (tags.includes(orgId)) return
  } catch {
    // fall through
  }
  const fallback = await ensureTenantClientList(orgId)
  if (fallback !== listId) throw new Error("List does not belong to this tenant")
}

async function createCampaignList(config: ListmonkConfig, orgId: string, campaignName: string) {
  const stamp = Date.now().toString(36)
  const created = await listmonkRequest<any>(config, "POST", "/api/lists", {
    name: `Elevate ${String(campaignName || "campaign").slice(0, 48)} ${stamp}`.slice(0, 90),
    type: "private",
    optin: "single",
    tags: ["elevate", orgId, "campaign"],
    description: `Campaign audience for ERP tenant ${orgId}`,
  })
  return Number(created?.id)
}

export async function assertCampaignOwned(orgId: string, listmonkCampaignId: number) {
  const campaign = await EmailCampaign.findOne({
    org_id: orgId,
    listmonkCampaignId,
  }).select("_id org_id listmonkCampaignId listmonkListId")
  if (!campaign) throw new Error("Campaign does not belong to this tenant")
  return campaign
}

async function findSubscriberByEmail(config: ListmonkConfig, email: string) {
  const safe = email.replace(/'/g, "''")
  const data = await listmonkRequest<any>(
    config,
    "GET",
    `/api/subscribers?query=${encodeURIComponent(`subscribers.email = '${safe}'`)}&per_page=1`,
  )
  const results = Array.isArray(data?.results) ? data.results : []
  return results[0] || null
}

async function confirmSubscriberOnList(config: ListmonkConfig, subscriberId: number, listId: number) {
  if (!subscriberId || !listId) return
  await listmonkRequest(config, "PUT", "/api/subscribers/lists", {
    ids: [subscriberId],
    action: "add",
    target_list_ids: [listId],
    status: "confirmed",
  })
}

async function upsertSubscriber(
  config: ListmonkConfig,
  orgId: string,
  listId: number,
  row: ListmonkSubscriberInput,
) {
  await assertListOwned(orgId, listId)
  const email = extractMarketingEmail(row.email || "")
  if (!email) throw new Error("Invalid subscriber email")
  const contactName = String(row.contactName || row.name || "").trim()
  const payload = {
    email,
    name: contactName || row.name,
    status: "enabled",
    lists: [listId],
    preconfirm_subscriptions: true,
    attribs: {
      orgId,
      contactName,
      firstName: contactName.split(/\s+/).filter(Boolean)[0] || contactName,
      clientName: row.name,
      location: row.location || "",
      role: row.contactRole || "",
      elevateKey: row.key || "",
    },
  }
  let subscriberId = 0
  try {
    const created = await listmonkRequest<any>(config, "POST", "/api/subscribers", payload)
    subscriberId = Number(created?.id)
  } catch (error: any) {
    const existing = await findSubscriberByEmail(config, email)
    if (!existing?.id) throw error
    subscriberId = Number(existing.id)
    await listmonkRequest(config, "PATCH", `/api/subscribers/${subscriberId}`, {
      name: payload.name,
      status: "enabled",
      attribs: payload.attribs,
      preconfirm_subscriptions: true,
    })
  }
  await confirmSubscriberOnList(config, subscriberId, listId)
  return subscriberId
}

export async function syncListmonkSubscribers(
  orgId: string,
  listId: number,
  rows: ListmonkSubscriberInput[],
) {
  const config = await resolveListmonkConfig(orgId)
  if (!config) throw new Error("Listmonk is not configured")
  await assertListOwned(orgId, listId)
  await mapPool(rows, 6, (row) => upsertSubscriber(config, orgId, listId, row))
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

export async function sendListmonkTest(params: {
  orgId: string
  subject: string
  html: string
  to: string
  fromEmail?: string
}) {
  const config = await resolveListmonkConfig(params.orgId)
  if (!config) throw new Error("Listmonk is not configured")
  const to = extractMarketingEmail(params.to)
  if (!to) throw new Error("A valid test email address is required")

  const templateId = await ensurePassthroughTemplate(config)
  const listId = await ensureTenantClientList(params.orgId)

  // Listmonk only sends campaign tests to emails that already exist as subscribers.
  // Gmail addresses often already exist from client sync; domain inboxes usually do not.
  await upsertSubscriber(config, params.orgId, listId, {
    email: to,
    name: "Sample Clinic",
    contactName: "Jane Doe",
    contactRole: "Lab Manager",
    location: "Nairobi",
    key: `elevate-test:${to}`,
  })

  const fromEmail = await smtpSafeFromEmail(params.orgId, params.fromEmail)
  const subject = `[TEST] ${toListmonkTemplate(params.subject)}`
  const body = toListmonkTemplate(params.html)
  const campaign = unwrapCampaign(
    await listmonkRequest(config, "POST", "/api/campaigns", {
      name: `Elevate test ${params.orgId} ${new Date().toISOString()}`,
      subject,
      lists: [listId],
      from_email: fromEmail,
      type: "regular",
      content_type: "html",
      body,
      template_id: templateId,
      tags: ["elevate-test", params.orgId],
      messenger: "email",
    }),
  )
  try {
    await listmonkRequest(config, "POST", `/api/campaigns/${campaign.id}/test`, {
      subscribers: [to],
      name: campaign.name,
      subject,
      lists: [listId],
      from_email: fromEmail,
      type: "regular",
      content_type: "html",
      body,
      template_id: templateId,
      messenger: "email",
    })
  } finally {
    await listmonkRequest(config, "DELETE", `/api/campaigns/${campaign.id}`).catch(() => undefined)
  }
}

export async function launchListmonkCampaign(params: {
  name: string
  subject: string
  html: string
  fromEmail?: string
  orgId: string
  sendAt?: string
  recipients: ListmonkSubscriberInput[]
}) {
  const config = await resolveListmonkConfig(params.orgId)
  if (!config) throw new Error("Listmonk is not configured")
  const templateId = await ensurePassthroughTemplate(config)
  const fromEmail = await smtpSafeFromEmail(params.orgId, params.fromEmail)
  const listId = await createCampaignList(config, params.orgId, params.name)
  await syncListmonkSubscribers(params.orgId, listId, params.recipients)
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const list = await listmonkRequest<any>(config, "GET", `/api/lists/${listId}`)
    const confirmed = Number(list?.subscriber_statuses?.confirmed || list?.subscriber_count || 0)
    if (confirmed >= params.recipients.length) break
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  const campaign = unwrapCampaign(
    await listmonkRequest(config, "POST", "/api/campaigns", {
      name: String(params.name).slice(0, 90),
      subject: toListmonkTemplate(params.subject),
      lists: [listId],
      from_email: fromEmail,
      type: "regular",
      content_type: "html",
      body: toListmonkTemplate(params.html),
      template_id: templateId,
      tags: ["elevate", params.orgId],
      messenger: "email",
      send_at: params.sendAt || undefined,
    }),
  )
  const campaignId = Number(campaign?.id)
  if (!campaignId) throw new Error("Listmonk did not return a campaign id")
  let started = campaign
  if (!params.sendAt) {
    started = unwrapCampaign(
      await listmonkRequest(config, "PUT", `/api/campaigns/${campaignId}/status`, { status: "running" }),
    )
  }
  return {
    listId,
    campaignId: Number(started?.id || campaignId),
    uuid: String(started?.uuid || campaign.uuid || ""),
    status: String(started?.status || (params.sendAt ? "scheduled" : "running")),
    toSend: Number(started?.to_send || params.recipients.length),
  }
}

export async function setListmonkCampaignStatus(
  orgId: string,
  listmonkCampaignId: number,
  status: "running" | "paused" | "cancelled",
) {
  await assertCampaignOwned(orgId, listmonkCampaignId)
  const config = await resolveListmonkConfig(orgId)
  if (!config) throw new Error("Listmonk is not configured")
  return unwrapCampaign(
    await listmonkRequest(config, "PUT", `/api/campaigns/${listmonkCampaignId}/status`, { status }),
  )
}

export async function sendListmonkTx(orgId: string, payload: {
  subscriber_email: string
  template_id?: number
  from_email?: string
  data?: Record<string, unknown>
  body?: string
  content_type?: string
}) {
  const config = await resolveListmonkConfig(orgId)
  if (!config) throw new Error("Listmonk is not configured")
  return listmonkRequest(config, "POST", "/api/tx", payload)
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
  const config = await resolveListmonkConfig(doc.org_id)
  if (!config) return doc
  await assertCampaignOwned(doc.org_id, doc.listmonkCampaignId)
  try {
    const data = await listmonkRequest<any>(
      config,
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
    if (nextStatus === "completed" && Number(data.sent || 0) === 0 && Number(data.to_send || 0) > 0) {
      doc.status = "completed_with_errors"
      doc.failedCount = Number(data.to_send || doc.recipients.length)
    } else {
      doc.status = nextStatus as any
    }
    if (nextStatus === "completed" || nextStatus === "failed") {
      const delivered = Number(data.sent || 0) > 0 && nextStatus !== "failed"
      const sendError = delivered ? "" : await listmonkLastSendError(config)
      for (const recipient of doc.recipients) {
        if (recipient.status === "queued") {
          recipient.status = delivered ? "sent" : "failed"
          if (delivered) recipient.sentAt = recipient.sentAt || new Date()
          else {
            recipient.errorMessage =
              recipient.errorMessage || sendError || "Listmonk finished without sending"
          }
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
  if (!(await isListmonkEnabled(orgId))) return
  const rows = await EmailCampaign.find({
    org_id: orgId,
    engine: "listmonk",
    listmonkCampaignId: { $gt: 0 },
    status: { $in: ["queued", "scheduled", "sending", "paused"] },
  })
    .select("_id")
    .limit(40)
    .lean()
  for (const row of rows) {
    await syncListmonkCampaignById(String(row._id))
  }
}

function firstFromEmail(value: unknown) {
  if (Array.isArray(value)) return String(value[0] || "").trim()
  return String(value || "").trim()
}

function fromEmailAddress(value: string) {
  const angled = String(value || "").match(/<([^>]+)>/)
  return String(angled?.[1] || value || "")
    .trim()
    .toLowerCase()
}

async function listmonkLastSendError(config: ListmonkConfig) {
  try {
    const lines = await listmonkRequest<any>(config, "GET", "/api/logs")
    const rows = Array.isArray(lines) ? lines : []
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const line = String(rows[index] || "")
      const match = line.match(/error sending message[^:]*:\s*(?:subscriber \d+:\s*)?(.+)/i)
      if (match?.[1]) return match[1].replace(/\s+/g, " ").trim()
    }
  } catch {
    // ignore log lookup failures
  }
  return ""
}

async function smtpSafeFromEmail(orgId: string, requested?: string) {
  const allowed = await listmonkFromEmail(orgId, {})
  const requestedAddr = fromEmailAddress(String(requested || ""))
  const allowedAddr = fromEmailAddress(String(allowed || ""))
  if (requestedAddr && allowedAddr && requestedAddr === allowedAddr) {
    return String(requested || allowed)
  }
  return allowed
}

export async function listmonkFromEmail(orgId: string, branding: { name?: string; email?: string } = {}) {
  const config = await resolveListmonkConfig(orgId)
  let smtpUser = ""
  let configured = ""
  if (config) {
    try {
      const settings = await listmonkRequest<any>(config, "GET", "/api/settings")
      configured = firstFromEmail(settings?.["app.from_email"])
      const smtp = Array.isArray(settings?.smtp) ? settings.smtp.find((row: any) => row?.enabled) : null
      smtpUser = String(smtp?.username || "").trim().toLowerCase()
    } catch {
      // use local fallbacks
    }
  }
  const fallback = String(
    config?.fromEmail || process.env.LISTMONK_FROM_EMAIL || process.env.SMTP_FROM || "",
  ).trim()
  const name = String(branding.name || "Elevate").replace(/[<>]/g, "")
  const configuredAddr = fromEmailAddress(configured)
  if (configured && (!smtpUser || configuredAddr === smtpUser)) return configured
  const fallbackAddr = fromEmailAddress(fallback)
  if (fallback && (!smtpUser || fallbackAddr === smtpUser)) {
    return /</.test(fallback) ? fallback : `${name} <${fallback}>`
  }
  if (smtpUser) return `${name} <${smtpUser}>`
  if (configured) return configured
  if (fallback) return /</.test(fallback) ? fallback : `${name} <${fallback}>`
  return undefined
}

export async function listmonkGetBounces(orgId: string) {
  const config = await resolveListmonkConfig(orgId)
  if (!config) return []
  const data = await listmonkRequest<any>(config, "GET", "/api/bounces?per_page=100")
  return Array.isArray(data?.results) ? data.results : Array.isArray(data) ? data : []
}

export async function listmonkGetBlocklisted(orgId: string) {
  const config = await resolveListmonkConfig(orgId)
  if (!config) return []
  const data = await listmonkRequest<any>(
    config,
    "GET",
    `/api/subscribers?query=${encodeURIComponent("subscribers.status = 'blocklisted'")}&per_page=100`,
  )
  return Array.isArray(data?.results) ? data.results : []
}
