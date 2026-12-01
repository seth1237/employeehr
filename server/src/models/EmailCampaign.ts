import mongoose, { Schema } from "mongoose"

interface IEmailRecipient {
  key: string
  name: string
  email: string
  location?: string
  contactName?: string
  contactRole?: string
  status:
    | "queued"
    | "sent"
    | "delivered"
    | "failed"
    | "skipped"
    | "opened"
    | "clicked"
    | "bounced"
    | "unsubscribed"
  skipReason?: "duplicate" | "invalid_email" | "suppressed" | "unsubscribed" | "other"
  duplicateOfKey?: string
  duplicateOfName?: string
  providerMessageId?: string
  providerRawResponse?: string
  errorMessage?: string
  attempts?: number
  queuedAt?: Date
  sentAt?: Date
  deliveredAt?: Date
  openedAt?: Date
  clickedAt?: Date
  clickCount?: number
  clickedUrls?: string[]
}

export interface IEmailCampaign {
  _id?: string
  org_id: string
  name: string
  subject: string
  htmlBody: string
  blocks?: any[]
  templateId?: string
  filters?: Record<string, any>
  audienceCount: number
  sentCount: number
  deliveredCount?: number
  openedCount?: number
  clickedCount?: number
  uniqueClickedCount?: number
  linkClicks?: Array<{ url: string; clicks: number }>
  bouncedCount?: number
  failedCount: number
  skippedCount: number
  duplicateCount?: number
  suppressedCount?: number
  queuedCount?: number
  confirmCount?: number
  testConfirmed?: boolean
  assetBaseUrl?: string
  engine?: "listmonk" | "smtp"
  listmonkCampaignId?: number
  listmonkListId?: number
  listmonkUuid?: string
  listmonkStatus?: string
  status:
    | "draft"
    | "ready"
    | "queued"
    | "scheduled"
    | "sending"
    | "paused"
    | "completed"
    | "completed_with_errors"
    | "failed"
  pausedAt?: Date
  recipients: IEmailRecipient[]
  createdBy: string
  scheduledAt?: Date
  createdAt?: Date
  updatedAt?: Date
}

const emailRecipientSchema = new Schema<IEmailRecipient>(
  {
    key: { type: String, required: true },
    name: { type: String, required: true },
    email: { type: String, required: true },
    location: { type: String },
    contactName: { type: String },
    contactRole: { type: String },
    status: {
      type: String,
      enum: [
        "queued",
        "sent",
        "delivered",
        "failed",
        "skipped",
        "opened",
        "clicked",
        "bounced",
        "unsubscribed",
      ],
      required: true,
    },
    skipReason: {
      type: String,
      enum: ["duplicate", "invalid_email", "suppressed", "unsubscribed", "other"],
    },
    duplicateOfKey: { type: String },
    duplicateOfName: { type: String },
    providerMessageId: { type: String },
    providerRawResponse: { type: String },
    errorMessage: { type: String },
    attempts: { type: Number, default: 0, min: 0 },
    queuedAt: { type: Date },
    sentAt: { type: Date },
    deliveredAt: { type: Date },
    openedAt: { type: Date },
    clickedAt: { type: Date },
    clickCount: { type: Number, default: 0, min: 0 },
    clickedUrls: { type: [String], default: [] },
  },
  { _id: false },
)

const emailCampaignSchema = new Schema<IEmailCampaign>(
  {
    org_id: { type: String, required: true, index: true },
    name: { type: String, required: true },
    subject: { type: String, required: true },
    htmlBody: { type: String, required: true },
    blocks: { type: Schema.Types.Mixed, default: [] },
    templateId: { type: String },
    filters: { type: Schema.Types.Mixed },
    audienceCount: { type: Number, default: 0, min: 0 },
    sentCount: { type: Number, default: 0, min: 0 },
    deliveredCount: { type: Number, default: 0, min: 0 },
    openedCount: { type: Number, default: 0, min: 0 },
    clickedCount: { type: Number, default: 0, min: 0 },
    uniqueClickedCount: { type: Number, default: 0, min: 0 },
    linkClicks: {
      type: [
        {
          url: { type: String, required: true },
          clicks: { type: Number, default: 0, min: 0 },
        },
      ],
      default: [],
    },
    bouncedCount: { type: Number, default: 0, min: 0 },
    failedCount: { type: Number, default: 0, min: 0 },
    skippedCount: { type: Number, default: 0, min: 0 },
    duplicateCount: { type: Number, default: 0, min: 0 },
    suppressedCount: { type: Number, default: 0, min: 0 },
    queuedCount: { type: Number, default: 0, min: 0 },
    confirmCount: { type: Number, default: 0, min: 0 },
    testConfirmed: { type: Boolean, default: false },
    assetBaseUrl: { type: String, default: "" },
    engine: { type: String, enum: ["listmonk", "smtp"], default: "smtp" },
    listmonkCampaignId: { type: Number },
    listmonkListId: { type: Number },
    listmonkUuid: { type: String, default: "" },
    listmonkStatus: { type: String, default: "" },
    status: {
      type: String,
      enum: [
        "draft",
        "ready",
        "queued",
        "scheduled",
        "sending",
        "paused",
        "completed",
        "completed_with_errors",
        "failed",
      ],
      default: "draft",
      index: true,
    },
    pausedAt: { type: Date },
    recipients: { type: [emailRecipientSchema], default: [] },
    createdBy: { type: String, required: true },
    scheduledAt: { type: Date },
  },
  { timestamps: true },
)

emailCampaignSchema.index({ org_id: 1, createdAt: -1 })
emailCampaignSchema.index({ org_id: 1, listmonkCampaignId: 1 })
emailCampaignSchema.index({ "recipients.providerMessageId": 1 })
emailCampaignSchema.index({ "recipients.email": 1 })

export const EmailCampaign = mongoose.model<IEmailCampaign>(
  "EmailCampaign",
  emailCampaignSchema,
)