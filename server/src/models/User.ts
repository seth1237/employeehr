import mongoose, { Schema } from "mongoose"
import type { IUser } from "../types/interfaces"

const userSchema = new Schema<IUser>(
  {
    org_id: { type: String, required: true },
    employee_id: { type: String, unique: true, sparse: true }, // Unique employee ID for login (e.g., EMP001)
    firstName: { type: String, required: true },
    lastName: { type: String, required: true },
    email: { type: String, required: true, unique: true, lowercase: true },
    password: { type: String, required: true },
    role: {
      type: String,
      enum: ["super_admin", "company_admin", "admin", "manager", "employee", "hr", "sales_rep", "technical_service_engineer", "technical_service_lead", "dispatch", "pos_cashier", "portal_client"],
      default: "employee",
    },
    department: { type: String },
    position: { type: String }, // Job title
    manager_id: { type: String },
    avatar: { type: String },
    signatureUrl: { type: String },
    // Preference: whether user wants to be prompted for stamps when downloading PDFs
    promptStampOnPdf: { type: Boolean, default: false },
    phone: { type: String },
    dateOfJoining: { type: Date },
    status: {
      type: String,
      enum: [
        "active",
        "inactive",
        "pending",
        "preboarding",
        "probation",
        "notice",
        "terminated",
        "alumni",
      ],
      default: "active",
    },
    employmentType: {
      type: String,
      enum: ["permanent", "contract", "intern", "casual", "consultant"],
    },
    grade: { type: String },
    workLocation: { type: String },
    branchId: { type: String },
    probationEndDate: { type: Date },
    noticePeriodDays: { type: Number },
    lastWorkingDay: { type: Date },
    offboardingReason: { type: String },
    emergencyContact: {
      name: { type: String },
      phone: { type: String },
      relationship: { type: String },
    },
    employmentNotes: { type: String },
    salary: { type: Number },
    sha_id: { type: String },
    kra_pin: { type: String },
    national_id: { type: String },
    nssf_number: { type: String },
    bankDetails: {
      accountName: { type: String },
      accountNumber: { type: String },
      bankName: { type: String },
      bankBranch: { type: String },
    },
    lastLoginAt: { type: Date },
    lastActiveAt: { type: Date },
    engineerNotify: {
      mode: { type: String, enum: ["all", "selective", "off"], default: "all" },
      types: {
        assignedDuty: { type: Boolean, default: true },
        scheduledReminder: { type: Boolean, default: true },
        leaveApproval: { type: Boolean, default: true },
        ticketAssigned: { type: Boolean, default: true },
        jobUpdates: { type: Boolean, default: true },
        expenseUpdates: { type: Boolean, default: true },
        toolUpdates: { type: Boolean, default: true },
      },
    },
  },
  { timestamps: true },
)

// Indexes for better query performance
userSchema.index({ org_id: 1 }) // For getAllUsers query
userSchema.index({ org_id: 1, email: 1 }) // Compound index for org_id and email
userSchema.index({ org_id: 1, manager_id: 1 }) // For getTeamMembers query
userSchema.index({ org_id: 1, status: 1 }) // For filtering by status
userSchema.index({ org_id: 1, branchId: 1 })

export const User = mongoose.model<IUser>("User", userSchema)
