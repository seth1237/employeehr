import mongoose, { Schema } from "mongoose"

export interface IPushSubscription {
  org_id: string
  userId: string
  endpoint: string
  keys: {
    p256dh: string
    auth: string
  }
  platform?: string
  userAgent?: string
  createdAt?: Date
  updatedAt?: Date
}

const pushSubscriptionSchema = new Schema<IPushSubscription>(
  {
    org_id: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    endpoint: { type: String, required: true, unique: true },
    keys: {
      p256dh: { type: String, required: true },
      auth: { type: String, required: true },
    },
    platform: { type: String, default: "engineer" },
    userAgent: { type: String, default: "" },
  },
  { timestamps: true },
)

pushSubscriptionSchema.index({ org_id: 1, userId: 1 })

export const PushSubscription = mongoose.model<IPushSubscription>(
  "PushSubscription",
  pushSubscriptionSchema,
)
