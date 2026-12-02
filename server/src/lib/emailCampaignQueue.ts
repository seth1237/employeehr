import net from "node:net"
import { Queue, Worker } from "bullmq"
import { EmailCampaign } from "../models/EmailCampaign"
import emailService from "../services/email.service"
import { personalizeMarketingText } from "./marketing-email"
import {
  extractMarketingEmail,
  hasValidMarketingEmail,
  recordEmailEvent,
  suppressMarketingEmail,
  suppressedEmailSet,
  unsubscribeUrl,
} from "./email-suppression"

const QUEUE_NAME = "email-campaign-send"
const BATCH_SIZE = 25
const MAX_ATTEMPTS = 3

const redisConnection = {
  host: process.env.REDIS_HOST || "localhost",
  port: parseInt(process.env.REDIS_PORT || "6379", 10),
  password: process.env.REDIS_PASSWORD || undefined,
  maxRetriesPerRequest: null as number | null,
}

let campaignQueue: Queue | null = null
let campaignWorker: Worker | null = null
const inlineLocks = new Set<string>()

async function isRedisReachable(timeoutMs = 1000) {
  return await new Promise<boolean>((resolve) => {
    const socket = net.createConnection({
      host: redisConnection.host,
      port: redisConnection.port,
    })
    const done = (ok: boolean) => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once("connect", () => done(true))
    socket.once("timeout", () => done(false))
    socket.once("error", () => done(false))
  })
}

async function getQueue() {
  if (campaignQueue) return campaignQueue
  if (!(await isRedisReachable())) return null
  campaignQueue = new Queue(QUEUE_NAME, {
    connection: redisConnection,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: "exponential", delay: 4000 },
      removeOnComplete: { age: 3600 },
      removeOnFail: false,
    },
  })
  return campaignQueue
}

function isHardBounce(message: string) {
  return /550|551|553|user unknown|does not exist|mailbox unavailable|hard bounce|invalid recipient/i.test(
    message,
  )
}

function finishStatus(failedCount: number, sentCount: number) {
  if (sentCount === 0 && failedCount > 0) return "failed"
  if (failedCount > 0) return "completed_with_errors"
  return "completed"
}

function recountRecipients(recipients: Array<{ status?: string; skipReason?: string }>) {
  const sentLike = new Set(["sent", "delivered", "opened", "clicked"])
  let sentCount = 0
  let failedCount = 0
  let skippedCount = 0
  let duplicateCount = 0
  let suppressedCount = 0
  let bouncedCount = 0
  let queuedCount = 0
  for (const item of recipients) {
    if (sentLike.has(String(item.status))) sentCount += 1
    else if (item.status === "failed") failedCount += 1
    else if (item.status === "bounced") bouncedCount += 1
    else if (item.status === "queued") queuedCount += 1
    else if (item.status === "skipped" || item.status === "unsubscribed") {
      skippedCount += 1
      if (item.skipReason === "duplicate") duplicateCount += 1
      if (item.skipReason === "suppressed" || item.skipReason === "unsubscribed") suppressedCount += 1
    }
  }
  return { sentCount, failedCount, skippedCount, duplicateCount, suppressedCount, bouncedCount, queuedCount }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function processCampaignBatch(
  campaignId: string,
  offset = 0,
  limit = BATCH_SIZE,
) {
  const doc = await EmailCampaign.findById(campaignId)
  if (!doc) return false
  if (doc.status === "paused" || doc.status === "failed") return false
  if (doc.status === "completed" || doc.status === "completed_with_errors") return false

  const { companyBranding, renderCampaignHtml } = await import(
    "../controllers/emailMarketingController"
  )
  const assetBaseUrl = String(doc.assetBaseUrl || "").replace(/\/$/, "")
  const branding = await companyBranding(doc.org_id, assetBaseUrl)
  const blocked = await suppressedEmailSet(doc.org_id)
  const end = Math.min(offset + limit, doc.recipients.length)
  const terminal = new Set(["sent", "delivered", "opened", "clicked", "bounced", "unsubscribed"])

  if (doc.status === "queued") {
    doc.status = "sending"
  }

  for (let index = offset; index < end; index += 1) {
    const latest = await EmailCampaign.findById(campaignId).select("status").lean()
    if (!latest || latest.status === "paused" || latest.status === "failed") {
      const counts = recountRecipients(doc.recipients)
      doc.sentCount = counts.sentCount
      doc.failedCount = counts.failedCount
      doc.skippedCount = counts.skippedCount
      doc.duplicateCount = counts.duplicateCount
      doc.suppressedCount = counts.suppressedCount
      doc.bouncedCount = counts.bouncedCount
      doc.queuedCount = counts.queuedCount
      if (latest?.status === "paused") doc.status = "paused"
      await doc.save()
      return false
    }

    const recipient = doc.recipients[index]
    if (!recipient) continue
    if (terminal.has(recipient.status) || (recipient.status === "skipped" && recipient.skipReason !== "other")) {
      continue
    }

    const email = extractMarketingEmail(recipient.email)
    if (!email || !hasValidMarketingEmail(email)) {
      recipient.status = "skipped"
      recipient.skipReason = "invalid_email"
      doc.skippedCount = (doc.skippedCount || 0) + 1
      continue
    }
    if (blocked.has(email)) {
      recipient.status = "skipped"
      recipient.skipReason = "suppressed"
      doc.skippedCount = (doc.skippedCount || 0) + 1
      doc.suppressedCount = (doc.suppressedCount || 0) + 1
      continue
    }

    const contactName = String(recipient.contactName || recipient.name || "there")
    const vars = {
      contactName,
      firstName: contactName.split(/\s+/).filter(Boolean)[0] || contactName,
      clientName: recipient.name || "",
      location: recipient.location || "",
      role: String(recipient.contactRole || "Contact"),
      email,
    }
    const trackingBase = `${assetBaseUrl}/api/stock/public/email`
    const encodedKey = encodeURIComponent(recipient.key)
    const unsub = unsubscribeUrl(assetBaseUrl, String(doc._id), recipient.key)
    const html = personalizeMarketingText(
      renderCampaignHtml({
        blocks: Array.isArray(doc.blocks) ? doc.blocks : [],
        htmlBody: doc.htmlBody,
        branding,
        subject: doc.subject,
        assetBaseUrl,
        trackingPixelUrl: `${trackingBase}/open/${doc._id}/${encodedKey}`,
        wrapLink: (url) =>
          `${trackingBase}/click/${doc._id}/${encodedKey}?u=${encodeURIComponent(url)}`,
        unsubscribeUrl: unsub,
      }),
      vars,
    )
    const personalizedSubject = personalizeMarketingText(doc.subject, vars)
    let lastError = ""
    let accepted = false
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      recipient.attempts = attempt
      try {
        const acceptedMessageId = { id: "" }
        const result = await emailService.sendEmail({
          to: email,
          subject: personalizedSubject,
          html,
          companyId: doc.org_id,
          mailKey: "sales",
          headers: {
            "List-Unsubscribe": `<${unsub}>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          },
          acceptedMessageId,
        })
        if (!result) throw new Error("SMTP did not accept the message")
        recipient.status = "sent"
        recipient.sentAt = new Date()
        recipient.skipReason = undefined
        recipient.errorMessage = undefined
        if (acceptedMessageId.id) recipient.providerMessageId = acceptedMessageId.id
        await recordEmailEvent({
          orgId: doc.org_id,
          campaignId: String(doc._id),
          recipientKey: recipient.key,
          email,
          eventType: "sent",
          meta: { providerMessageId: recipient.providerMessageId, attempt },
        })
        accepted = true
        break
      } catch (error: any) {
        lastError = String(error?.message || "Provider error")
        if (isHardBounce(lastError) || attempt === MAX_ATTEMPTS) break
        await sleep(400 * attempt)
      }
    }

    if (!accepted) {
      recipient.errorMessage = lastError
      if (isHardBounce(lastError)) {
        recipient.status = "bounced"
        await suppressMarketingEmail({
          orgId: doc.org_id,
          email,
          reason: "hard_bounce",
          source: String(doc._id),
          notes: lastError,
        })
        blocked.add(email)
        await recordEmailEvent({
          orgId: doc.org_id,
          campaignId: String(doc._id),
          recipientKey: recipient.key,
          email,
          eventType: "bounced",
          meta: { message: lastError },
        })
      } else {
        recipient.status = "failed"
        await recordEmailEvent({
          orgId: doc.org_id,
          campaignId: String(doc._id),
          recipientKey: recipient.key,
          email,
          eventType: "failed",
          meta: { message: lastError },
        })
      }
    }
  }

  const counts = recountRecipients(doc.recipients)
  doc.sentCount = counts.sentCount
  doc.failedCount = counts.failedCount
  doc.skippedCount = counts.skippedCount
  doc.duplicateCount = counts.duplicateCount
  doc.suppressedCount = counts.suppressedCount
  doc.bouncedCount = counts.bouncedCount
  doc.queuedCount = counts.queuedCount
  const remaining = counts.queuedCount > 0
  if (!remaining) {
    doc.status = finishStatus(counts.failedCount + counts.bouncedCount, counts.sentCount)
  } else if (String(doc.status) !== "paused") {
    doc.status = "sending"
  }
  await doc.save()
  return remaining && end < doc.recipients.length
}

async function processCampaignInProcess(campaignId: string, offset: number) {
  if (inlineLocks.has(`${campaignId}:${offset}`)) return
  inlineLocks.add(`${campaignId}:${offset}`)
  try {
    const more = await processCampaignBatch(campaignId, offset, BATCH_SIZE)
    if (more) {
      setTimeout(() => {
        void processCampaignInProcess(campaignId, offset + BATCH_SIZE)
      }, 400)
    }
  } finally {
    inlineLocks.delete(`${campaignId}:${offset}`)
  }
}

export async function enqueueEmailCampaign(campaignId: string, recipientCount: number) {
  const queue = await getQueue()
  const batches = Math.max(1, Math.ceil(recipientCount / BATCH_SIZE))
  if (queue) {
    const runId = Date.now()
    for (let index = 0; index < batches; index += 1) {
      await queue.add(
        "send-batch",
        { campaignId, offset: index * BATCH_SIZE, limit: BATCH_SIZE },
        {
          jobId: `${campaignId}:${runId}:${index}`,
          delay: index * 350,
        },
      )
    }
    return { mode: "redis" as const, batches }
  }
  setImmediate(() => {
    void processCampaignInProcess(campaignId, 0)
  })
  return { mode: "inline" as const, batches }
}

export async function recoverEmailCampaigns() {
  const stuck = await EmailCampaign.find({
    status: { $in: ["queued", "sending"] },
  })
    .select("_id recipients")
    .lean()
  for (const campaign of stuck) {
    const remaining = (campaign.recipients || []).some((item: any) => item.status === "queued")
    if (!remaining) continue
    await enqueueEmailCampaign(String(campaign._id), campaign.recipients?.length || 0)
  }
  if (stuck.length) {
    console.log(`[EmailMarketing] Recovered ${stuck.length} queued/sending campaign(s)`)
  }
}

export async function startEmailCampaignWorker() {
  if (campaignWorker) return campaignWorker
  if (!(await isRedisReachable())) {
    console.warn(
      `[EmailMarketing] Redis unavailable at ${redisConnection.host}:${redisConnection.port}; campaigns send in-process`,
    )
    await recoverEmailCampaigns()
    return null
  }
  campaignWorker = new Worker(
    QUEUE_NAME,
    async (job) => {
      await processCampaignBatch(
        String(job.data.campaignId),
        Number(job.data.offset || 0),
        Number(job.data.limit || BATCH_SIZE),
      )
    },
    { connection: redisConnection, concurrency: 1 },
  )
  campaignWorker.on("failed", (job, error) => {
    console.error(`[EmailMarketing] Queue job ${job?.id} failed:`, error.message)
  })
  console.log("[EmailMarketing] Campaign worker listening")
  await recoverEmailCampaigns()
  return campaignWorker
}
