import { EmailCampaign } from "../models/EmailCampaign"
import { ListmonkTenantMap } from "../models/ListmonkTenantMap"
import {
  listmonkGetBlocklisted,
  listmonkGetBounces,
  syncListmonkCampaignById,
} from "./listmonk"
import { recordEmailEvent, suppressMarketingEmail } from "./email-suppression"

function bounceEmail(row: any) {
  return String(row?.email || row?.subscriber?.email || "").trim().toLowerCase()
}

function subscriberOrgId(row: any) {
  return String(row?.attribs?.orgId || row?.subscriber?.attribs?.orgId || "").trim()
}

async function applyBounce(orgId: string, email: string, notes: string) {
  if (!email) return
  await suppressMarketingEmail({
    orgId,
    email,
    reason: "hard_bounce",
    source: "listmonk",
    notes,
  })
  const campaigns = await EmailCampaign.find({
    org_id: orgId,
    "recipients.email": email,
    engine: "listmonk",
  }).limit(20)
  for (const campaign of campaigns) {
    const recipient = campaign.recipients.find((item) => String(item.email).toLowerCase() === email)
    if (!recipient || recipient.status === "bounced") continue
    recipient.status = "bounced"
    campaign.bouncedCount = (campaign.bouncedCount || 0) + 1
    await campaign.save()
    await recordEmailEvent({
      orgId,
      campaignId: String(campaign._id),
      recipientKey: recipient.key,
      email,
      eventType: "bounced",
      meta: { source: "listmonk" },
    })
  }
}

export async function syncListmonkResults() {
  const recent = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
  const campaigns = await EmailCampaign.find({
    engine: "listmonk",
    listmonkCampaignId: { $gt: 0 },
    $or: [
      { status: { $in: ["queued", "scheduled", "sending", "paused"] } },
      { updatedAt: { $gte: recent }, status: { $in: ["completed", "completed_with_errors", "failed"] } },
    ],
  })
    .select("_id org_id")
    .limit(80)
    .lean()

  const seen = new Set<string>()
  for (const row of campaigns) {
    await syncListmonkCampaignById(String(row._id))
    seen.add(String(row.org_id))
  }

  const maps = await ListmonkTenantMap.find({}).select("org_id").lean()
  for (const map of maps) seen.add(String(map.org_id))

  for (const orgId of seen) {
    try {
      const bounces = await listmonkGetBounces(orgId)
      for (const row of bounces) {
        const email = bounceEmail(row)
        const tenant = subscriberOrgId(row) || orgId
        if (tenant !== orgId) continue
        await applyBounce(orgId, email, String(row?.type || row?.source || "bounce"))
      }
      const blocked = await listmonkGetBlocklisted(orgId)
      for (const row of blocked) {
        const tenant = subscriberOrgId(row) || orgId
        if (tenant !== orgId) continue
        const email = bounceEmail(row)
        await suppressMarketingEmail({
          orgId,
          email,
          reason: "unsubscribed",
          source: "listmonk",
          notes: String(row?.status || "blocklisted"),
        })
      }
    } catch (error: any) {
      console.error("[Listmonk] tenant sync failed", orgId, error.message || error)
    }
  }
}
