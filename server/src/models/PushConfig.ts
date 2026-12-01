import mongoose, { Schema } from "mongoose"

export interface IPushConfig {
  key: string
  publicKey: string
  privateKey: string
  subject: string
}

const pushConfigSchema = new Schema<IPushConfig>(
  {
    key: { type: String, required: true, unique: true },
    publicKey: { type: String, required: true },
    privateKey: { type: String, required: true },
    subject: { type: String, required: true },
  },
  { timestamps: true },
)

export const PushConfig = mongoose.model<IPushConfig>("PushConfig", pushConfigSchema)
