import mongoose, { Schema } from "mongoose"

export type EmailEventType =
  | "queued"
  | "sent"
  | "delivered"
  | "deferred"
  | "bounced"
  | "opened"
  | "clicked"
  | "unsubscribed"
  | "complained"
  | "failed"

export interface IEmailEvent {
  org_id: string
  campaignId: string
  recipientKey: string
  email: string
  eventType: EmailEventType
  eventKey: string
  url?: string
  meta?: Record<string, unknown>
  eventAt: Date
}

const emailEventSchema = new Schema<IEmailEvent>(
  {
    org_id: { type: String, required: true, index: true },
    campaignId: { type: String, required: true, index: true },
    recipientKey: { type: String, required: true },
    email: { type: String, required: true },
    eventType: { type: String, required: true },
    eventKey: { type: String, required: true, unique: true },
    url: { type: String, default: "" },
    meta: { type: Schema.Types.Mixed },
    eventAt: { type: Date, default: Date.now },
  },
  { timestamps: true },
)

emailEventSchema.index({ campaignId: 1, recipientKey: 1, eventType: 1 })

export const EmailEvent = mongoose.model<IEmailEvent>("EmailEvent", emailEventSchema)
