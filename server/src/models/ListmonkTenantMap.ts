import mongoose, { Schema } from "mongoose"

export interface IListmonkTenantMap {
  org_id: string
  list_name: string
  listmonk_list_id: number
  using_tenant_credentials: boolean
}

const listmonkTenantMapSchema = new Schema<IListmonkTenantMap>(
  {
    org_id: { type: String, required: true, unique: true, index: true },
    list_name: { type: String, required: true },
    listmonk_list_id: { type: Number, required: true, index: true },
    using_tenant_credentials: { type: Boolean, default: false },
  },
  { timestamps: true },
)

listmonkTenantMapSchema.index({ listmonk_list_id: 1, org_id: 1 })

export const ListmonkTenantMap = mongoose.model<IListmonkTenantMap>(
  "ListmonkTenantMap",
  listmonkTenantMapSchema,
)
