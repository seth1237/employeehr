import mongoose, { Schema } from "mongoose";

interface IInstalledMachine {
  _id?: string;
  org_id: string;
  client: {
    name: string;
    number?: string;
    location?: string;
    contactPerson?: string;
  };
  productId: string;
  productName: string;
  category?: string;
  serialNumber?: string;
  installationLocation?: string;
  installationDepartment?: string;
  installationDate?: Date;
  warrantyUntil?: Date;
  status?:
    | "active"
    | "maintenance"
    | "ended"
    | "installation_pending"
    | "decommissioned"
    | "in_workshop";
  assetTag?: string;
  assetClass?: "client_equipment" | "infrastructure" | "tool";
  /**
   * Who owns the machine while it sits at the client.
   * sold = belongs to the client; placement/piloting = still company-owned.
   */
  ownershipPlan?: "sold" | "placement" | "piloting";
  criticality?: "A" | "B" | "C";
  manufacturer?: string;
  model?: string;
  commissionedDate?: Date;
  parentAssetId?: string;
  invoiceId?: string;
  quotationId?: string;
  isActive?: boolean;
  notes?: string;
  nextServiceDate?: Date;
  installedBy?: string;
  technicianId?: string;
  attendant?: string;
  attendantNumber?: string;
  attendantRole?: string;
  isTrained?: boolean;
  photoUrl?: string;
  serviceContractUrl?: string;
  serviceContractName?: string;
  serviceContractUploadedAt?: Date;
  serviceContractStartDate?: Date;
  serviceContractEndDate?: Date;
  visitId?: string;
  qrToken?: string;
  qrGeneratedAt?: Date;
  qrScanCount?: number;
  lastQrScanAt?: Date;
  createdBy?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

const installedMachineSchema = new Schema<IInstalledMachine>(
  {
    org_id: { type: String, required: true, index: true },
    client: {
      name: { type: String, required: true },
      number: { type: String },
      location: { type: String },
      contactPerson: { type: String },
    },
    productId: { type: String, required: true, index: true },
    productName: { type: String, required: true },
    category: { type: String, index: true },
    serialNumber: { type: String, index: true },
    installationLocation: { type: String },
    installationDepartment: { type: String },
    installationDate: { type: Date },
    warrantyUntil: { type: Date },
    status: {
      type: String,
      enum: [
        "active",
        "maintenance",
        "ended",
        "installation_pending",
        "decommissioned",
        "in_workshop",
      ],
      default: "active",
    },
    assetTag: { type: String, index: true },
    assetClass: {
      type: String,
      enum: ["client_equipment", "infrastructure", "tool"],
      default: "client_equipment",
      index: true,
    },
    ownershipPlan: {
      type: String,
      enum: ["sold", "placement", "piloting"],
      default: "sold",
      index: true,
    },
    criticality: {
      type: String,
      enum: ["A", "B", "C"],
      default: "B",
    },
    manufacturer: { type: String },
    model: { type: String },
    commissionedDate: { type: Date },
    parentAssetId: { type: String },
    invoiceId: { type: String, index: true },
    quotationId: { type: String, index: true },
    isActive: { type: Boolean, default: true, index: true },
    notes: { type: String },
    nextServiceDate: { type: Date },
    installedBy: { type: String },
    technicianId: { type: String, index: true },
    attendant: { type: String },
    attendantNumber: { type: String },
    attendantRole: { type: String },
    isTrained: { type: Boolean, default: false },
    photoUrl: { type: String },
    serviceContractUrl: { type: String },
    serviceContractName: { type: String },
    serviceContractUploadedAt: { type: Date },
    serviceContractStartDate: { type: Date },
    serviceContractEndDate: { type: Date },
    visitId: { type: String, index: true },
    qrToken: { type: String, unique: true, sparse: true, index: true },
    qrGeneratedAt: { type: Date },
    qrScanCount: { type: Number, default: 0 },
    lastQrScanAt: { type: Date },
    createdBy: { type: String },
  },
  { timestamps: true },
);

installedMachineSchema.index(
  { org_id: 1, productId: 1, serialNumber: 1 },
  { unique: false },
);

export const InstalledMachine = mongoose.model<IInstalledMachine>(
  "InstalledMachine",
  installedMachineSchema,
);
