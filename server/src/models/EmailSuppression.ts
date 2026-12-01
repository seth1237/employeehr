import mongoose, { Schema } from "mongoose"

export type EmailSuppressionReason =
  | "unsubscribed"
  | "complaint"
  | "hard_bounce"
  | "invalid"
  | "manual"

export interface IEmailSuppression {
  org_id: string
  email: string
  reason: EmailSuppressionReason
  source?: string
  notes?: string
  active: boolean
  createdAt?: Date
  updatedAt?: Date
}

const emailSuppressionSchema = new Schema<IEmailSuppression>(
  {
    org_id: { type: String, required: true, index: true },
    email: { type: String, required: true, index: true },
    reason: {
      type: String,
      enum: ["unsubscribed", "complaint", "hard_bounce", "invalid", "manual"],
      required: true,
    },
    source: { type: String, default: "" },
    notes: { type: String, default: "" },
    active: { type: Boolean, default: true, index: true },
  },
  { timestamps: true },
)

emailSuppressionSchema.index({ org_id: 1, email: 1 }, { unique: true })

export const EmailSuppression = mongoose.model<IEmailSuppression>(
  "EmailSuppression",
  emailSuppressionSchema,
)
