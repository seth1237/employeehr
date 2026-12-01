import { User } from "../models/User"
import { Notification } from "../models/Notification"
import emailService from "../services/email.service"
import { sendPushToUsers } from "./web-push"

function hrefForNotifyType(type: EngineerNotifyType) {
  if (type === "ticketAssigned") return "/engineer/requests"
  if (type === "expenseUpdates") return "/engineer/expenses"
  if (type === "toolUpdates") return "/engineer/tools"
  if (type === "leaveApproval") return "/engineer/leave"
  if (type === "scheduledReminder") return "/engineer/duties"
  return "/engineer/work-orders"
}

export const ENGINEER_NOTIFY_TYPES = [
  "assignedDuty",
  "scheduledReminder",
  "leaveApproval",
  "ticketAssigned",
  "jobUpdates",
  "expenseUpdates",
  "toolUpdates",
] as const

export type EngineerNotifyType = (typeof ENGINEER_NOTIFY_TYPES)[number]
export type EngineerNotifyMode = "all" | "selective" | "off"

export type EngineerNotifyPrefs = {
  mode: EngineerNotifyMode
  types: Record<EngineerNotifyType, boolean>
}

function defaultTypes(): Record<EngineerNotifyType, boolean> {
  return {
    assignedDuty: true,
    scheduledReminder: true,
    leaveApproval: true,
    ticketAssigned: true,
    jobUpdates: true,
    expenseUpdates: true,
    toolUpdates: true,
  }
}

export function normalizeEngineerNotifyPrefs(value?: any): EngineerNotifyPrefs {
  const mode = value?.mode === "selective" || value?.mode === "off" ? value.mode : "all"
  const types = defaultTypes()
  for (const key of ENGINEER_NOTIFY_TYPES) {
    if (typeof value?.types?.[key] === "boolean") types[key] = value.types[key]
  }
  return { mode, types }
}

export function engineerWantsNotify(prefs: EngineerNotifyPrefs, type: EngineerNotifyType) {
  if (prefs.mode === "off") return false
  if (prefs.mode === "all") return true
  return prefs.types[type] !== false
}

function wrapHtml(title: string, message: string, href?: string) {
  const link = href
    ? `<p><a href="${href}" style="color:#0f766e">Open in Technical Service</a></p>`
    : ""
  return `<p>${title}</p><p>${message.replace(/\n/g, "<br/>")}</p>${link}`
}

export async function notifyTechnicalService(params: {
  org_id: string
  type: EngineerNotifyType
  title: string
  message: string
  userIds?: string[]
  actorId?: string
  related_entity_type?: string
  related_entity_id?: string
  href?: string
  html?: string
  skipLeads?: boolean
}) {
  const org_id = String(params.org_id || "")
  if (!org_id) return
  const recipientIds = Array.from(new Set((params.userIds || []).map((id) => String(id || "").trim()).filter(Boolean)))
  const [recipients, leads] = await Promise.all([
    recipientIds.length
      ? User.find({ _id: { $in: recipientIds }, org_id }).select("firstName lastName email role engineerNotify").lean()
      : Promise.resolve([]),
    params.skipLeads
      ? Promise.resolve([])
      : User.find({
          org_id,
          role: "technical_service_lead",
          status: { $ne: "inactive" },
        })
          .select("firstName lastName email role engineerNotify")
          .lean(),
  ])

  const emailed = new Set<string>()
  const pushIds: string[] = []
  const href = params.href || hrefForNotifyType(params.type)
  const html = params.html || wrapHtml(params.title, params.message, href)

  for (const user of recipients) {
    const id = String(user._id)
    const prefs = normalizeEngineerNotifyPrefs((user as any).engineerNotify)
    if (!engineerWantsNotify(prefs, params.type)) continue
    await Notification.create({
      org_id,
      user_id: id,
      title: params.title,
      message: params.message,
      type: params.type === "scheduledReminder" ? "reminder" : "info",
      related_entity_type: params.related_entity_type,
      related_entity_id: params.related_entity_id,
    }).catch(() => undefined)
    pushIds.push(id)
    if (user.email) {
      await emailService
        .sendEmail({
          to: user.email,
          subject: params.title,
          html,
          companyId: org_id,
        })
        .catch(() => false)
      emailed.add(id)
    }
  }

  for (const lead of leads) {
    const id = String(lead._id)
    if (params.actorId && id === String(params.actorId)) continue
    if (!emailed.has(id)) {
      await Notification.create({
        org_id,
        user_id: id,
        title: params.title,
        message: params.message,
        type: "alert",
        related_entity_type: params.related_entity_type,
        related_entity_id: params.related_entity_id,
      }).catch(() => undefined)
    }
    if (!pushIds.includes(id)) pushIds.push(id)
    if (lead.email && !emailed.has(id)) {
      await emailService
        .sendEmail({
          to: lead.email,
          subject: `[Lead] ${params.title}`,
          html,
          companyId: org_id,
        })
        .catch(() => false)
      emailed.add(id)
    }
  }

  if (pushIds.length) {
    void sendPushToUsers(pushIds, {
      title: params.title,
      body: params.message,
      url: href,
      type: params.type,
      tag: params.related_entity_id ? `${params.type}-${params.related_entity_id}` : params.type,
    }).catch(() => undefined)
  }
}
