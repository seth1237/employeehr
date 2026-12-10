import mongoose, { Schema } from "mongoose"

export interface IStockProduct {
  _id?: string
  org_id: string
  name: string
  category?: string
  startingPrice: number
  sellingPrice: number
  minAlertQuantity: number
  currentQuantity: number
  reservedQuantity?: number
  averageCost?: number
  assignedUsers: string[]
  isOutsourced?: boolean
  taxable?: boolean
  taxRate?: number
  expiryEnabled?: boolean
  expiryDate?: Date | null
  expiryReminderDays?: number
  expiryLastReminderOn?: string | null
  createdBy: string
  isActive: boolean
  productType: "physical" | "service"
  isRecurring?: boolean
  intervalDays?: number
  description?: string
  kraItemClassificationCode?: string
  manufacturer?: string
  imageUrl?: string
  sku?: string
  barcode?: string
  manufacturerBarcode?: string
  batchNumber?: string
  barcodeSymbology?: "code128" | "ean13" | "qr"
  labelsPrintedAt?: Date
  labelsPrintedCount?: number
  createdAt?: Date
  updatedAt?: Date
}

const stockProductSchema = new Schema<IStockProduct>(
  {
    org_id: { type: String, required: true, index: true },
    name: { type: String, required: true, trim: true },
    category: { type: String, required: false, index: true },
    startingPrice: { type: Number, required: true, min: 0 },
    sellingPrice: { type: Number, required: true, min: 0 },
    minAlertQuantity: { type: Number, required: true, min: 0, default: 0 },
    currentQuantity: { type: Number, required: true, min: 0, default: 0 },
    reservedQuantity: { type: Number, min: 0, default: 0 },
    averageCost: { type: Number, min: 0, default: 0 },
    assignedUsers: [{ type: String }],
    isOutsourced: { type: Boolean, default: false },
    taxable: { type: Boolean, default: false, index: true },
    taxRate: { type: Number, min: 0, max: 100, default: 16 },
    expiryEnabled: { type: Boolean, default: false },
    expiryDate: { type: Date, default: null },
    expiryReminderDays: { type: Number, min: 0, default: 7 },
    expiryLastReminderOn: { type: String, default: null },
    createdBy: { type: String, required: true },
    isActive: { type: Boolean, default: true },
    productType: { type: String, enum: ["physical", "service"], default: "physical" },
    isRecurring: { type: Boolean, default: false },
    intervalDays: { type: Number, default: 0 },
    description: { type: String, trim: true },
    kraItemClassificationCode: { type: String, trim: true },
    manufacturer: { type: String, required: false },
    imageUrl: { type: String, required: false },
    sku: { type: String, trim: true, uppercase: true },
    barcode: { type: String, trim: true, uppercase: true },
    manufacturerBarcode: { type: String, trim: true },
    batchNumber: { type: String, trim: true },
    barcodeSymbology: {
      type: String,
      enum: ["code128", "ean13", "qr"],
      default: "code128",
    },
    labelsPrintedAt: { type: Date },
    labelsPrintedCount: { type: Number, min: 0, default: 0 },
  },
  { timestamps: true, toJSON: { virtuals: true }, toObject: { virtuals: true } },
)

stockProductSchema.virtual("availableQuantity").get(function () {
  return Math.max(0, Number(this.currentQuantity || 0) - Number(this.reservedQuantity || 0))
})

stockProductSchema.index({ org_id: 1, category: 1 })
stockProductSchema.index({ org_id: 1, name: 1 })
stockProductSchema.index({ org_id: 1, expiryEnabled: 1, expiryDate: 1 })
stockProductSchema.index({ org_id: 1, sku: 1 }, { unique: true, sparse: true })
stockProductSchema.index({ org_id: 1, barcode: 1 }, { unique: true, sparse: true })
stockProductSchema.index({ org_id: 1, manufacturerBarcode: 1 }, { sparse: true })
stockProductSchema.index({ org_id: 1, batchNumber: 1 }, { sparse: true })

export const StockProduct = mongoose.model<IStockProduct>("StockProduct", stockProductSchema)
