import type { Response } from "express"
import path from "path"
import { promises as fs } from "fs"
import sharp from "sharp"
import type { AuthenticatedRequest } from "../middleware/auth"
import { EmailAsset, EMAIL_ASSET_CATEGORIES } from "../models/EmailAsset"
import { EmailCampaign } from "../models/EmailCampaign"
import { Company } from "../models/Company"
import { isAdminRole } from "./stock/stockShared"
import emailService from "../services/email.service"
import { enqueueEmailCampaign } from "../lib/emailCampaignQueue"
import {
  getListmonkStatus,
  isListmonkEnabled,
  launchListmonkCampaign,
  listmonkFromEmail,
  sendListmonkTest,
  setListmonkCampaignStatus,
  syncListmonkCampaignById,
} from "../lib/listmonk"
import {
  extractMarketingEmail,
  normalizeMarketingEmail,
  parseManualEmails,
  recordEmailEvent,
  suppressMarketingEmail,
  suppressedEmailSet,
  unsubscribeToken,
} from "../lib/email-suppression"
import {
  personalizeMarketingText,
  renderMarketingEmail,
  normalizeWebsiteUrl,
  type EmailBlock,
  type MarketingBranding,
} from "../lib/marketing-email"
import { companyAppOrigin } from "../lib/hostOrigins"

const TRANSPARENT_GIF = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64",
)

function publicApiBase(req: AuthenticatedRequest) {
  if (process.env.API_URL) return String(process.env.API_URL).replace(/\/$/, "")
  const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "http").split(",")[0]
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "localhost:5010").split(",")[0]
  return `${proto}://${host}`.replace(/\/$/, "")
}

async function companyBranding(orgId: string, assetBaseUrl: string): Promise<MarketingBranding> {
  const company = await Company.findById(orgId)
    .select("name logo website instagram facebook linkedin email phone city country primaryColor secondaryColor")
    .lean()
  if (!company) return {}
  const logo = company.logo
    ? company.logo.startsWith("http")
      ? company.logo
      : `${assetBaseUrl}/uploads/logos/${company.logo}`
    : undefined
  return {
    name: company.name,
    logo,
    website: normalizeWebsiteUrl(company.website),
    instagram: normalizeWebsiteUrl(company.instagram),
    facebook: normalizeWebsiteUrl(company.facebook),
    linkedin: normalizeWebsiteUrl(company.linkedin),
    email: company.email,
    phone: company.phone,
    city: company.city,
    country: company.country,
    primaryColor: company.primaryColor,
    secondaryColor: company.secondaryColor,
  }
}

function sanitizeBlocks(raw: any): EmailBlock[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((block) => block && typeof block === "object" && typeof block.type === "string")
    .map((block) => ({
      id: String(block.id || ""),
      type: block.type,
      text: block.text,
      url: normalizeWebsiteUrl(block.url) || block.url,
      src: block.src,
      alt: block.alt,
      name: block.name,
      price: block.price,
      description: block.description,
      productId: block.productId,
      imageSrc: block.imageSrc,
      companyName: block.companyName,
      address: block.address,
      extra: block.extra,
      instagram: normalizeWebsiteUrl(block.instagram) || block.instagram,
      facebook: normalizeWebsiteUrl(block.facebook) || block.facebook,
      linkedin: normalizeWebsiteUrl(block.linkedin) || block.linkedin,
      website: normalizeWebsiteUrl(block.website) || block.website,
    }))
}

export function renderCampaignHtml(params: {
  blocks: EmailBlock[]
  htmlBody?: string
  branding: MarketingBranding
  subject: string
  assetBaseUrl: string
  trackingPixelUrl?: string
  wrapLink?: (url: string) => string
  unsubscribeUrl?: string
}) {
  if (params.blocks.length > 0) {
    return renderMarketingEmail({
      blocks: params.blocks,
      branding: params.branding,
      subject: params.subject,
      assetBaseUrl: params.assetBaseUrl,
      trackingPixelUrl: params.trackingPixelUrl,
      wrapLink: params.wrapLink,
      unsubscribeUrl: params.unsubscribeUrl,
    })
  }
  const fallback = String(params.htmlBody || "").trim()
  if (!fallback) return renderMarketingEmail({
    blocks: [],
    branding: params.branding,
    subject: params.subject,
    assetBaseUrl: params.assetBaseUrl,
    unsubscribeUrl: params.unsubscribeUrl,
  })
  return renderMarketingEmail({
    blocks: [{ id: "legacy", type: "text", text: fallback.replace(/<[^>]+>/g, "") }],
    branding: params.branding,
    subject: params.subject,
    assetBaseUrl: params.assetBaseUrl,
    trackingPixelUrl: params.trackingPixelUrl,
    wrapLink: params.wrapLink,
    unsubscribeUrl: params.unsubscribeUrl,
  })
}

async function resolveLaunchAudience(
  orgId: string,
  filters: Record<string, any>,
  selectedRecipientKeys: string[],
  extraEmails: string[] = [],
) {
  const { buildBulkSmsAudience } = await import("./stockController")
  const audience = await buildBulkSmsAudience(orgId, filters || {}, "email")
  const blocked = await suppressedEmailSet(orgId)
  const selected = new Set(selectedRecipientKeys.map((key) => String(key)))
  const extras = parseManualEmails(extraEmails)
  let matching = audience.clients
  if (selected.size > 0) {
    matching = matching.filter((row: any) => selected.has(String(row.key)))
  } else {
    matching = []
  }
  for (const email of extras) {
    matching.push({
      key: `manual:${email}`,
      name: email.split("@")[0] || email,
      email,
      phone: "",
      location: "",
      contactPerson: email.split("@")[0] || email,
      contactName: email.split("@")[0] || email,
      contactRole: "Manual",
      sources: ["manual"],
    })
  }
  const seen = new Map<string, { key: string; name: string }>()
  const eligible: any[] = []
  const duplicates: any[] = []
  const suppressed: any[] = []
  for (const row of matching) {
    const email = extractMarketingEmail(String(row.email || ""))
    if (!email) continue
    if (blocked.has(email)) {
      suppressed.push(row)
      continue
    }
    const existing = seen.get(email)
    if (existing) {
      duplicates.push({ ...row, duplicateOfKey: existing.key, duplicateOfName: existing.name })
      continue
    }
    seen.set(email, { key: row.key, name: row.name })
    eligible.push(row)
  }
  return {
    matching: matching.length,
    eligible,
    duplicates,
    suppressed,
    regions: audience.meta?.regions || [],
  }
}

function campaignWarnings(params: {
  name: string
  subject: string
  blocks: EmailBlock[]
  htmlBody?: string
  eligibleCount: number
  testConfirmed?: boolean
  confirmCount?: number
  forLaunch?: boolean
}) {
  const warnings: string[] = []
  if (!params.name.trim()) warnings.push("Campaign name is required")
  if (!params.subject.trim()) warnings.push("Subject is required")
  if (params.blocks.length === 0 && !String(params.htmlBody || "").trim()) {
    warnings.push("Email content is required")
  }
  if (params.eligibleCount === 0) warnings.push("No eligible recipients after suppression and duplicates")
  if (params.forLaunch && !params.testConfirmed) warnings.push("Send a test email before launching")
  if (params.forLaunch && Number(params.confirmCount) !== params.eligibleCount) {
    warnings.push(`Type ${params.eligibleCount} to confirm the recipient count`)
  }
  return warnings
}

export class EmailMarketingController {
  static async listAssets(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id
      if (!org_id) return res.status(401).json({ success: false, message: "Unauthorized" })
      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({ success: false, message: "Only admin/HR can manage email assets" })
      }
      const category = String(req.query.category || "").trim()
      const query: Record<string, any> = { org_id }
      if (category && EMAIL_ASSET_CATEGORIES.includes(category as any)) query.category = category
      const assets = await EmailAsset.find(query).sort({ createdAt: -1 }).limit(200).lean()
      return res.status(200).json({ success: true, data: assets })
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message || "Failed to list assets" })
    }
  }

  static async uploadAsset(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id
      const userId = req.user?.userId
      if (!org_id || !userId) return res.status(401).json({ success: false, message: "Unauthorized" })
      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({ success: false, message: "Only admin/HR can upload email assets" })
      }
      const file = req.file
      if (!file) return res.status(400).json({ success: false, message: "Image file is required" })

      const categoryRaw = String(req.body?.category || "campaign")
      const category = EMAIL_ASSET_CATEGORIES.includes(categoryRaw as any) ? categoryRaw : "campaign"
      const name = String(req.body?.name || file.originalname || "Untitled").trim()
      const filename = `email-${Date.now()}-${Math.round(Math.random() * 1e9)}.webp`
      const uploadDir = path.join(process.cwd(), "uploads/email")
      await fs.mkdir(uploadDir, { recursive: true })
      const uploadPath = path.join(uploadDir, filename)

      const maxWidth = category === "banner" || category === "campaign" ? 1200 : 900
      const pipeline = sharp(file.buffer).rotate().resize({
        width: maxWidth,
        withoutEnlargement: true,
      })
      const output = await pipeline.webp({ quality: 78 }).toFile(uploadPath)
      const url = `/uploads/email/${filename}`

      const asset = await EmailAsset.create({
        org_id,
        name: name.slice(0, 120),
        category,
        url,
        filename,
        mimeType: "image/webp",
        size: output.size,
        width: output.width,
        height: output.height,
        createdBy: String(userId),
      })

      return res.status(201).json({ success: true, data: asset })
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message || "Failed to upload asset" })
    }
  }

  static async deleteAsset(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id
      if (!org_id) return res.status(401).json({ success: false, message: "Unauthorized" })
      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({ success: false, message: "Only admin/HR can delete email assets" })
      }
      const asset = await EmailAsset.findOne({ _id: req.params.id, org_id })
      if (!asset) return res.status(404).json({ success: false, message: "Asset not found" })
      const filePath = path.join(process.cwd(), asset.url.replace(/^\//, ""))
      await fs.unlink(filePath).catch(() => undefined)
      await asset.deleteOne()
      return res.status(200).json({ success: true, message: "Asset deleted" })
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message || "Failed to delete asset" })
    }
  }

  static async preview(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id
      if (!org_id) return res.status(401).json({ success: false, message: "Unauthorized" })
      const assetBaseUrl = publicApiBase(req)
      const branding = await companyBranding(org_id, assetBaseUrl)
      const subject = String(req.body?.subject || "Preview")
      const html = renderCampaignHtml({
        blocks: sanitizeBlocks(req.body?.blocks),
        htmlBody: req.body?.htmlBody,
        branding,
        subject,
        assetBaseUrl,
      })
      return res.status(200).json({ success: true, data: { html } })
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message || "Failed to preview email" })
    }
  }

  static async sendTest(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id
      if (!org_id) return res.status(401).json({ success: false, message: "Unauthorized" })
      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({ success: false, message: "Only admin/HR can send test emails" })
      }
      const to = extractMarketingEmail(req.body?.to || "")
      const subject = String(req.body?.subject || "").trim()
      if (!to) {
        return res.status(400).json({ success: false, message: "A valid test email address is required" })
      }
      if (!subject) return res.status(400).json({ success: false, message: "Subject is required" })

      const assetBaseUrl = publicApiBase(req)
      const branding = await companyBranding(org_id, assetBaseUrl)
      const html = personalizeMarketingText(
        renderCampaignHtml({
          blocks: sanitizeBlocks(req.body?.blocks),
          htmlBody: req.body?.htmlBody,
          branding,
          subject,
          assetBaseUrl,
        }),
        {
          contactName: "Jane Doe",
          firstName: "Jane",
          clientName: "Sample Clinic",
          location: "Nairobi",
          role: "Lab Manager",
          email: to,
        },
      )
      const personalizedSubject = personalizeMarketingText(subject, {
        contactName: "Jane Doe",
        firstName: "Jane",
        clientName: "Sample Clinic",
        location: "Nairobi",
        role: "Lab Manager",
      })

      if (await isListmonkEnabled(org_id)) {
        await sendListmonkTest({
          orgId: org_id,
          to,
          subject: personalizedSubject,
          html,
          fromEmail: await listmonkFromEmail(org_id, branding),
        })
        return res.status(200).json({
          success: true,
          message: `Test email sent to ${to} via Listmonk`,
          meta: { engine: "listmonk" },
        })
      }

      const sent = await emailService.sendEmail({
        to,
        subject: `[TEST] ${personalizedSubject}`,
        html,
        companyId: org_id,
        mailKey: "sales",
      })
      if (!sent) {
        return res.status(500).json({
          success: false,
          message:
            "SMTP did not accept the test email. Configure company SMTP under email settings, or connect Listmonk for this organization.",
        })
      }
      return res.status(200).json({
        success: true,
        message: `Test email sent to ${to} via company SMTP`,
        meta: { engine: "smtp" },
      })
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message || "Failed to send test email" })
    }
  }

  static async saveSocialProfiles(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id
      if (!org_id) return res.status(401).json({ success: false, message: "Unauthorized" })
      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({ success: false, message: "Only admin/HR can save social profiles" })
      }
      const website = normalizeWebsiteUrl(req.body?.website)
      const instagram = normalizeWebsiteUrl(req.body?.instagram)
      const facebook = normalizeWebsiteUrl(req.body?.facebook)
      const linkedin = normalizeWebsiteUrl(req.body?.linkedin)
      const company = await Company.findByIdAndUpdate(
        org_id,
        { $set: { website, instagram, facebook, linkedin } },
        { new: true, select: "website instagram facebook linkedin" },
      )
      if (!company) return res.status(404).json({ success: false, message: "Company not found" })
      return res.status(200).json({
        success: true,
        message: "Social profiles saved",
        data: {
          website: company.website,
          instagram: company.instagram,
          facebook: company.facebook,
          linkedin: company.linkedin,
        },
      })
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message || "Failed to save social profiles" })
    }
  }

  static async trackOpen(req: AuthenticatedRequest, res: Response) {
    try {
      const { campaignId, recipientKey } = req.params
      const campaign = await EmailCampaign.findById(campaignId)
      if (campaign) {
        const recipient = campaign.recipients.find((item) => item.key === decodeURIComponent(recipientKey))
        if (recipient && recipient.status !== "opened" && recipient.status !== "clicked") {
          if (recipient.status === "sent" || recipient.status === "delivered") {
            recipient.status = "opened"
            recipient.openedAt = new Date()
            campaign.openedCount = (campaign.openedCount || 0) + 1
            await campaign.save()
            await recordEmailEvent({
              orgId: campaign.org_id,
              campaignId: String(campaign._id),
              recipientKey: recipient.key,
              email: recipient.email,
              eventType: "opened",
            })
          }
        }
      }
    } catch (error) {
      console.error("[EmailMarketing] open tracking failed", error)
    }
    res.setHeader("Content-Type", "image/gif")
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate")
    return res.status(200).send(TRANSPARENT_GIF)
  }

  static async trackClick(req: AuthenticatedRequest, res: Response) {
    const target = normalizeWebsiteUrl(String(req.query.u || "").trim())
    try {
      const { campaignId, recipientKey } = req.params
      const campaign = await EmailCampaign.findById(campaignId)
      if (campaign) {
        const key = decodeURIComponent(recipientKey)
        const recipient = campaign.recipients.find((item) => item.key === key)
        campaign.clickedCount = (campaign.clickedCount || 0) + 1
        const linkStats = Array.isArray(campaign.linkClicks) ? campaign.linkClicks : []
        const existing = linkStats.find((item) => item.url === target)
        if (existing) existing.clicks += 1
        else linkStats.push({ url: target, clicks: 1 })
        campaign.linkClicks = linkStats

        if (recipient) {
          const alreadyClicked = (recipient.clickCount || 0) > 0
          recipient.clickCount = (recipient.clickCount || 0) + 1
          recipient.clickedAt = new Date()
          recipient.clickedUrls = Array.from(new Set([...(recipient.clickedUrls || []), target].filter(Boolean)))
          if (recipient.status === "sent" || recipient.status === "delivered" || recipient.status === "opened") {
            recipient.status = "clicked"
          }
          if (!alreadyClicked) {
            campaign.uniqueClickedCount = (campaign.uniqueClickedCount || 0) + 1
          }
        }
        await campaign.save()
        if (recipient) {
          await recordEmailEvent({
            orgId: campaign.org_id,
            campaignId: String(campaign._id),
            recipientKey: recipient.key,
            email: recipient.email,
            eventType: "clicked",
            url: target,
          })
        }
      }
    } catch (error) {
      console.error("[EmailMarketing] click tracking failed", error)
    }
    if (!target || !/^https?:\/\//i.test(target)) {
      return res.redirect(302, companyAppOrigin(req))
    }
    return res.redirect(302, target)
  }

  static async getEngine(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id
      if (!org_id) return res.status(401).json({ success: false, message: "Unauthorized" })
      const data = await getListmonkStatus(org_id)
      return res.status(200).json({ success: true, data })
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message || "Failed to check email engine" })
    }
  }

  static async validateLaunch(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id
      if (!org_id) return res.status(401).json({ success: false, message: "Unauthorized" })
      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({ success: false, message: "Only admin/HR can validate campaigns" })
      }
      const name = String(req.body?.name || "").trim()
      const subject = String(req.body?.subject || "").trim()
      const blocks = sanitizeBlocks(req.body?.blocks)
      const selectedRecipientKeys = Array.isArray(req.body?.selectedRecipientKeys)
        ? req.body.selectedRecipientKeys.map((key: any) => String(key))
        : []
      const extraEmails = parseManualEmails(req.body?.manualEmails)
      const audience = await resolveLaunchAudience(
        org_id,
        req.body?.filters || {},
        selectedRecipientKeys,
        extraEmails,
      )
      const engine = await getListmonkStatus(org_id)
      const warnings = campaignWarnings({
        name,
        subject,
        blocks,
        htmlBody: req.body?.htmlBody,
        eligibleCount: audience.eligible.length,
      })
      if (engine.engine === "listmonk" && !engine.connected) {
        warnings.push(engine.error || "Listmonk is configured but unreachable")
      }
      return res.status(200).json({
        success: true,
        data: {
          matching: audience.matching,
          eligible: audience.eligible.length,
          excluded: audience.suppressed.length,
          duplicates: audience.duplicates.length,
          engine,
          warnings,
          ready: warnings.length === 0,
          preview: audience.eligible.slice(0, 8).map((row: any) => ({
            name: row.name,
            email: row.email,
            contactName: row.contactName || row.contactPerson,
          })),
        },
      })
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message || "Failed to validate campaign" })
    }
  }

  static async launchCampaign(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id
      const userId = req.user?.userId
      if (!org_id || !userId) return res.status(401).json({ success: false, message: "Unauthorized" })
      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({ success: false, message: "Only admin/HR can send bulk email campaigns" })
      }

      const name = String(req.body?.name || "").trim()
      const subject = String(req.body?.subject || "").trim()
      const htmlBody = String(req.body?.htmlBody || "").trim()
      const blocks = sanitizeBlocks(req.body?.blocks)
      const templateId = String(req.body?.templateId || "").trim()
      const filters = req.body?.filters || {}
      const selectedRecipientKeys = Array.isArray(req.body?.selectedRecipientKeys)
        ? req.body.selectedRecipientKeys.map((key: any) => String(key))
        : []
      const extraEmails = parseManualEmails(req.body?.manualEmails)
      const testConfirmed = Boolean(req.body?.testConfirmed)
      const confirmCount = Number(req.body?.confirmCount)

      const audience = await resolveLaunchAudience(org_id, filters, selectedRecipientKeys, extraEmails)
      const warnings = campaignWarnings({
        name,
        subject,
        blocks,
        htmlBody,
        eligibleCount: audience.eligible.length,
        testConfirmed,
        confirmCount,
        forLaunch: true,
      })
      if (warnings.length > 0) {
        return res.status(400).json({ success: false, message: warnings[0], data: { warnings } })
      }

      const assetBaseUrl = publicApiBase(req)
      const branding = await companyBranding(org_id, assetBaseUrl)
      const renderedHtml = renderCampaignHtml({
        blocks,
        htmlBody,
        branding,
        subject,
        assetBaseUrl,
      })
      const now = new Date()
      const recipients = [
        ...audience.eligible.map((row: any) => ({
          key: row.key,
          name: row.name,
          email: extractMarketingEmail(row.email) || normalizeMarketingEmail(row.email),
          location: row.location,
          contactName: row.contactName || row.contactPerson,
          contactRole: row.contactRole,
          status: "queued" as const,
          queuedAt: now,
        })),
        ...audience.duplicates.map((row: any) => ({
          key: row.key,
          name: row.name,
          email: extractMarketingEmail(row.email) || normalizeMarketingEmail(row.email),
          location: row.location,
          contactName: row.contactName || row.contactPerson,
          contactRole: row.contactRole,
          status: "skipped" as const,
          skipReason: "duplicate" as const,
          duplicateOfKey: row.duplicateOfKey,
          duplicateOfName: row.duplicateOfName,
        })),
        ...audience.suppressed.map((row: any) => ({
          key: row.key,
          name: row.name,
          email: extractMarketingEmail(row.email) || normalizeMarketingEmail(row.email),
          location: row.location,
          contactName: row.contactName || row.contactPerson,
          contactRole: row.contactRole,
          status: "skipped" as const,
          skipReason: "suppressed" as const,
        })),
      ]

      const useListmonk = await isListmonkEnabled(org_id)
      const campaign = await EmailCampaign.create({
        org_id,
        name,
        subject,
        htmlBody: renderedHtml,
        blocks,
        templateId: templateId || undefined,
        filters,
        audienceCount: audience.eligible.length,
        queuedCount: audience.eligible.length,
        skippedCount: audience.duplicates.length + audience.suppressed.length,
        duplicateCount: audience.duplicates.length,
        suppressedCount: audience.suppressed.length,
        confirmCount: audience.eligible.length,
        testConfirmed: true,
        assetBaseUrl,
        engine: useListmonk ? "listmonk" : "smtp",
        status: "queued",
        createdBy: String(userId),
        recipients,
      })

      await Promise.all(
        audience.eligible.map((row: any) =>
          recordEmailEvent({
            orgId: org_id,
            campaignId: String(campaign._id),
            recipientKey: row.key,
            email: row.email,
            eventType: "queued",
          }),
        ),
      )

      if (useListmonk) {
        try {
          const launched = await launchListmonkCampaign({
            name,
            subject,
            html: renderCampaignHtml({
              blocks,
              htmlBody,
              branding,
              subject,
              assetBaseUrl,
              trackingPixelUrl: `${assetBaseUrl}/api/stock/public/email/open/${campaign._id}/{{ .Subscriber.Attribs.elevateKey }}`,
              wrapLink: (url) =>
                `${assetBaseUrl}/api/stock/public/email/click/${campaign._id}/{{ .Subscriber.Attribs.elevateKey }}?u=${encodeURIComponent(url)}`,
              unsubscribeUrl: "{{ UnsubscribeURL }}",
            }),
            fromEmail: await listmonkFromEmail(org_id, branding),
            orgId: org_id,
            recipients: audience.eligible.map((row: any) => ({
              email: row.email,
              name: row.name,
              contactName: row.contactName || row.contactPerson,
              contactRole: row.contactRole,
              location: row.location,
              key: row.key,
            })),
          })
          campaign.listmonkCampaignId = launched.campaignId
          campaign.listmonkListId = launched.listId
          campaign.listmonkUuid = launched.uuid
          campaign.listmonkStatus = launched.status
          campaign.status = "sending"
          await campaign.save()
          return res.status(201).json({
            success: true,
            message: `Campaign started in Listmonk for ${audience.eligible.length} recipient${audience.eligible.length === 1 ? "" : "s"}`,
            data: campaign,
            meta: {
              engine: "listmonk",
              excluded: audience.suppressed.length,
              duplicates: audience.duplicates.length,
            },
          })
        } catch (error: any) {
          campaign.status = "failed"
          campaign.failedCount = audience.eligible.length
          await campaign.save()
          return res.status(502).json({
            success: false,
            message: error.message || "Listmonk rejected the campaign",
            data: campaign,
          })
        }
      }

      const queued = await enqueueEmailCampaign(String(campaign._id), audience.eligible.length)
      return res.status(201).json({
        success: true,
        message: `Campaign queued for ${audience.eligible.length} recipient${audience.eligible.length === 1 ? "" : "s"}`,
        data: campaign,
        meta: { queue: queued.mode, excluded: audience.suppressed.length, duplicates: audience.duplicates.length },
      })
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to launch email campaign",
      })
    }
  }

  static async pauseCampaign(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id
      if (!org_id) return res.status(401).json({ success: false, message: "Unauthorized" })
      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({ success: false, message: "Only admin/HR can pause campaigns" })
      }
      const campaign = await EmailCampaign.findOne({ _id: req.params.id, org_id })
      if (!campaign) return res.status(404).json({ success: false, message: "Campaign not found" })
      if (!["queued", "sending"].includes(campaign.status)) {
        return res.status(400).json({ success: false, message: "Only queued or sending campaigns can be paused" })
      }
      if (campaign.engine === "listmonk" && campaign.listmonkCampaignId) {
        await setListmonkCampaignStatus(org_id, campaign.listmonkCampaignId, "paused")
        campaign.listmonkStatus = "paused"
      }
      campaign.status = "paused"
      campaign.pausedAt = new Date()
      await campaign.save()
      return res.status(200).json({ success: true, message: "Campaign paused", data: campaign })
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message || "Failed to pause campaign" })
    }
  }

  static async resumeCampaign(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id
      if (!org_id) return res.status(401).json({ success: false, message: "Unauthorized" })
      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({ success: false, message: "Only admin/HR can resume campaigns" })
      }
      const campaign = await EmailCampaign.findOne({ _id: req.params.id, org_id })
      if (!campaign) return res.status(404).json({ success: false, message: "Campaign not found" })
      if (campaign.status !== "paused") {
        return res.status(400).json({ success: false, message: "Only paused campaigns can be resumed" })
      }
      if (campaign.engine === "listmonk" && campaign.listmonkCampaignId) {
        await setListmonkCampaignStatus(org_id, campaign.listmonkCampaignId, "running")
        campaign.listmonkStatus = "running"
        campaign.status = "sending"
        campaign.pausedAt = undefined
        await campaign.save()
        return res.status(200).json({ success: true, message: "Campaign resumed in Listmonk", data: campaign })
      }
      const remaining = campaign.recipients.filter((item) => item.status === "queued").length
      campaign.status = remaining > 0 ? "queued" : "completed"
      campaign.pausedAt = undefined
      await campaign.save()
      if (remaining > 0) {
        await enqueueEmailCampaign(String(campaign._id), campaign.recipients.length)
      }
      return res.status(200).json({ success: true, message: "Campaign resumed", data: campaign })
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message || "Failed to resume campaign" })
    }
  }

  static async getCampaign(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id
      if (!org_id) return res.status(401).json({ success: false, message: "Unauthorized" })
      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({ success: false, message: "Only admin/HR can view campaigns" })
      }
      const existing = await EmailCampaign.findOne({ _id: req.params.id, org_id }).select("_id engine")
      if (!existing) return res.status(404).json({ success: false, message: "Campaign not found" })
      if (existing.engine === "listmonk" && (await isListmonkEnabled(org_id))) {
        await syncListmonkCampaignById(String(existing._id))
      }
      const campaign = await EmailCampaign.findOne({ _id: req.params.id, org_id }).lean()
      if (!campaign) return res.status(404).json({ success: false, message: "Campaign not found" })
      return res.status(200).json({ success: true, data: campaign })
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message || "Failed to load campaign" })
    }
  }

  static async unsubscribeGet(req: AuthenticatedRequest, res: Response) {
    const { campaignId, recipientKey } = req.params
    const token = String(req.query.t || "")
    const expected = unsubscribeToken(campaignId, decodeURIComponent(recipientKey))
    if (!token || token !== expected) {
      return res.status(400).send(unsubscribePage("This unsubscribe link is invalid or expired."))
    }
    const campaign = await EmailCampaign.findById(campaignId).select("name org_id recipients")
    const recipient = campaign?.recipients.find((item) => item.key === decodeURIComponent(recipientKey))
    if (!campaign || !recipient) {
      return res.status(404).send(unsubscribePage("We could not find this subscription."))
    }
    return res.status(200).send(
      unsubscribePage(
        `Unsubscribe ${recipient.email} from marketing emails?`,
        true,
        `/api/stock/public/email/unsubscribe/${encodeURIComponent(campaignId)}/${encodeURIComponent(recipient.key)}?t=${token}`,
      ),
    )
  }

  static async unsubscribePost(req: AuthenticatedRequest, res: Response) {
    try {
      const { campaignId, recipientKey } = req.params
      const token = String(req.query.t || req.body?.t || "")
      const key = decodeURIComponent(recipientKey)
      const expected = unsubscribeToken(campaignId, key)
      if (!token || token !== expected) {
        return res.status(400).json({ success: false, message: "Invalid unsubscribe token" })
      }
      const campaign = await EmailCampaign.findById(campaignId)
      if (!campaign) return res.status(404).json({ success: false, message: "Campaign not found" })
      const recipient = campaign.recipients.find((item) => item.key === key)
      const email = normalizeMarketingEmail(recipient?.email || String(req.body?.email || ""))
      if (!email) return res.status(400).json({ success: false, message: "Email not found" })

      await suppressMarketingEmail({
        orgId: campaign.org_id,
        email,
        reason: "unsubscribed",
        source: String(campaign._id),
      })
      if (recipient && recipient.status !== "unsubscribed") {
        recipient.status = "unsubscribed"
        recipient.skipReason = "unsubscribed"
        await campaign.save()
      }
      await recordEmailEvent({
        orgId: campaign.org_id,
        campaignId: String(campaign._id),
        recipientKey: key,
        email,
        eventType: "unsubscribed",
      })
      if (String(req.headers.accept || "").includes("application/json") || req.body?.oneClick) {
        return res.status(200).json({ success: true, message: "Unsubscribed" })
      }
      return res.status(200).send(unsubscribePage("You have been unsubscribed from marketing emails."))
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message || "Failed to unsubscribe" })
    }
  }
}

function unsubscribePage(message: string, confirm = false, action = "") {
  const safe = String(message || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
  const safeAction = String(action || "").replace(/"/g, "&quot;")
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Unsubscribe</title>
</head>
<body style="margin:0;font-family:Arial,Helvetica,sans-serif;background:#f8fafc;color:#0f172a;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:48px 16px;">
    <tr>
      <td align="center">
        <div style="max-width:440px;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:28px 24px;text-align:center;">
          <p style="margin:0 0 16px;font-size:16px;line-height:1.5;">${safe}</p>
          ${
            confirm
              ? `<form method="POST" action="${safeAction}">
                  <button type="submit" style="border:0;background:#0f766e;color:#fff;border-radius:8px;padding:10px 18px;font-size:14px;font-weight:700;cursor:pointer;">Unsubscribe</button>
                </form>`
              : ""
          }
        </div>
      </td>
    </tr>
  </table>
</body>
</html>`
}

export { publicApiBase, companyBranding, sanitizeBlocks }
