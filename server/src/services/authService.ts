import bcrypt from "bcryptjs"
import { syncUserToQueue, syncCompanyToQueue } from "../utils/queueHelper"
import { User } from "../models/User"
import { Company } from "../models/Company"
import { generateToken } from "../config/auth"
import type { IUser, ICompany, IJWTPayload, IAPIResponse } from "../types/interfaces"
import { emailService } from "./emailService"
import { loginOtpEmail, passwordResetOtpEmail } from "../lib/email-templates"
import { PasswordReset } from "../models/PasswordReset"
import { LoginOtp } from "../models/LoginOtp"
import { randomInt, randomUUID } from "crypto"

const LOGIN_OTP_WINDOW_MS = 15 * 60 * 1000
const LOGIN_OTP_MAX_PER_WINDOW = 5
const LOGIN_OTP_RESEND_COOLDOWN_MS = 45 * 1000

class LoginOtpRateLimitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "LoginOtpRateLimitError"
  }
}

function generateSixDigitOtp() {
  return String(randomInt(100000, 1000000))
}

type LoginOtpType = "standard" | "company" | "employee"

function hostOrgMismatch(
  actualOrgId?: string | null,
  expectedOrgId?: string,
  role?: string,
) {
  if (!expectedOrgId) return null
  if (role === "super_admin") return null
  if (String(actualOrgId || "") === String(expectedOrgId)) return null
  return "This portal is for another company. Sign in from your company domain."
}

interface LoginOtpChallenge {
  requiresOtp: true
  challengeId: string
  email: string
  loginType: LoginOtpType
}

interface LoginSuccessPayload {
  user: IUser
  token: string
  company?: ICompany
}

export class AuthService {
  private static async issueLoginOtpChallenge(params: {
    user: IUser
    loginType: LoginOtpType
    companySlug?: string
  }): Promise<string> {
    const email = params.user.email.toLowerCase()
    const recentCount = await LoginOtp.countDocuments({
      email,
      createdAt: { $gte: new Date(Date.now() - LOGIN_OTP_WINDOW_MS) },
    })
    if (recentCount >= LOGIN_OTP_MAX_PER_WINDOW) {
      throw new LoginOtpRateLimitError("Too many verification codes requested. Wait a few minutes and try again.")
    }

    const latest = await LoginOtp.findOne({ email }).sort({ createdAt: -1 })
    if (latest?.createdAt && Date.now() - new Date(latest.createdAt).getTime() < LOGIN_OTP_RESEND_COOLDOWN_MS) {
      throw new LoginOtpRateLimitError("A code was just sent. Check your inbox or wait a minute before requesting another.")
    }

    const otp = generateSixDigitOtp()
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000)
    const challengeId = randomUUID()

    await LoginOtp.updateMany(
      {
        email,
        loginType: params.loginType,
        used: false,
      },
      { $set: { used: true } },
    )

    await LoginOtp.create({
      challengeId,
      email,
      userId: params.user._id?.toString(),
      org_id: params.user.org_id,
      loginType: params.loginType,
      companySlug: params.companySlug,
      otp,
      expiresAt,
      used: false,
    })

    const html = loginOtpEmail(otp)

    const sent = await emailService.sendEmail({
      to: params.user.email,
      subject: "Your ElevateHub login code",
      html,
      companyId: params.user.org_id,
    })

    if (!sent) {
      throw new Error(
        "Could not send login verification email. Check company SMTP settings or system email configuration.",
      )
    }

    // Log challenge creation for debugging (do not log the OTP itself)
    console.log(`Login OTP challenge issued`, { challengeId, email: params.user.email, loginType: params.loginType })

    return challengeId
  }

  private static async completePasswordLogin(
    user: any,
    extras?: { company?: any },
  ): Promise<IAPIResponse<LoginSuccessPayload>> {
    user.lastLoginAt = new Date()
    await user.save()
    const token = this.getTokenFromUser(user.toObject() as any)
    return {
      success: true,
      message: "Login successful",
      data: {
        user: user.toObject() as any,
        token,
        ...(extras?.company ? { company: extras.company } : {}),
      },
    }
  }

  private static skipsLoginOtp(user: { role?: string; email?: string }) {
    const role = String(user.role || "")
    const email = String(user.email || "").toLowerCase()
    if (role === "pos_cashier" || role === "portal_client") return true
    if (email.endsWith(".local.test") || email.endsWith("@local.test")) return true
    return false
  }

  private static async issueOtpOrCompleteLogin(params: {
    user: any
    loginType: LoginOtpType
    companySlug?: string
    company?: any
    requireOtp?: boolean
  }): Promise<IAPIResponse<LoginSuccessPayload | LoginOtpChallenge>> {
    if (!params.requireOtp || this.skipsLoginOtp(params.user)) {
      return this.completePasswordLogin(params.user, {
        company: params.company,
      })
    }

    try {
      const challengeId = await this.issueLoginOtpChallenge({
        user: params.user.toObject
          ? (params.user.toObject() as any)
          : params.user,
        loginType: params.loginType,
        companySlug: params.companySlug,
      })
      return {
        success: true,
        message: "OTP sent to your email",
        data: {
          requiresOtp: true,
          challengeId,
          email: params.user.email,
          loginType: params.loginType,
        },
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to send login OTP"

      if (error instanceof LoginOtpRateLimitError) {
        return {
          success: false,
          message,
        }
      }

      // In production, OTP email failure blocks login. Local/dev may fall through.
      const strictOtp =
        process.env.LOGIN_OTP_STRICT === "true" ||
        (process.env.LOGIN_OTP_STRICT !== "false" &&
          process.env.NODE_ENV === "production")

      if (strictOtp) {
        return {
          success: false,
          message,
        }
      }

      console.warn(
        "Login OTP email failed; completing login after password verification",
        { email: params.user.email, loginType: params.loginType, message },
      )
      return this.completePasswordLogin(params.user, {
        company: params.company,
      })
    }
  }

  private static getTokenFromUser(user: IUser): string {
    const payload: IJWTPayload = {
      userId: user._id?.toString() || "",
      org_id: user.org_id,
      email: user.email,
      role: user.role,
    }

    return generateToken(payload)
  }

  // Company Registration
  static async registerCompany(
    data: Partial<ICompany> & { adminEmail: string; adminPassword: string; adminName: string },
  ): Promise<IAPIResponse<{ company: ICompany; user: IUser; token: string }>> {
    try {
      if (!data.name) {
        return {
          success: false,
          message: "Company name is required",
        }
      }

      // Check if company email already exists
      const existingCompany = await Company.findOne({ email: data.email })
      if (existingCompany) {
        return {
          success: false,
          message: "Company with this email already exists",
        }
      }

      // Generate unique slug from company name
      const baseSlug = data.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
      
      let slug = baseSlug
      let slugCounter = 1
      
      // Ensure slug is unique
      while (await Company.findOne({ slug })) {
        slug = `${baseSlug}-${slugCounter}`
        slugCounter++
      }

      // Create company
      const company = new Company({
        name: data.name,
        slug,
        email: data.email,
        phone: data.phone,
        website: data.website,
        industry: data.industry,
        employeeCount: data.employeeCount,
      })

      const savedCompany = await company.save()

      // Create admin user
      const hashedPassword = await bcrypt.hash(data.adminPassword, 10)
      const [firstName, ...lastNameParts] = data.adminName.split(" ")
      const lastName = lastNameParts.join(" ") || "Admin"

      const user = new User({
        org_id: savedCompany._id.toString(),
        firstName,
        lastName,
        email: data.adminEmail,
        password: hashedPassword,
        role: "company_admin",
        status: "active",
      })

      const savedUser = await user.save()

      void syncCompanyToQueue(savedCompany.toObject(), "CREATE")
      void syncUserToQueue(savedUser.toObject(), "CREATE")

      // Generate token
      const payload: IJWTPayload = {
        userId: savedUser._id.toString(),
        org_id: savedCompany._id.toString(),
        email: savedUser.email,
        role: savedUser.role,
      }

      const token = generateToken(payload)

      return {
        success: true,
        message: "Company registered successfully",
        data: {
          company: savedCompany.toObject(),
          user: savedUser.toObject() as any,
          token,
        },
      }
    } catch (error) {
      return {
        success: false,
        message: "Registration failed",
        error: error instanceof Error ? error.message : "Unknown error",
      }
    }
  }

  // User Login
  static async login(
    email: string,
    password: string,
    options?: { requireOtp?: boolean; expectedOrgId?: string },
  ): Promise<IAPIResponse<LoginSuccessPayload | LoginOtpChallenge>> {
    try {
      const user = await User.findOne({ email: email.toLowerCase() })

      if (!user) {
        console.warn(`[AuthService] Login failed: user not found for ${email.toLowerCase()}`)
        return {
          success: false,
          message: "User not found",
        }
      }

      // Verify password
      const isPasswordValid = await bcrypt.compare(password, user.password)
      if (!isPasswordValid) {
        console.warn(`[AuthService] Login failed: invalid password for ${email.toLowerCase()}`)
        return {
          success: false,
          message: "Invalid credentials",
        }
      }

      // Check if user is active
      if (user.status !== "active") {
        console.warn(`[AuthService] Login failed: inactive account for ${email.toLowerCase()}`)
        return {
          success: false,
          message: "User account is inactive",
        }
      }

      // Check if company is frozen
      const company = await Company.findById(user.org_id)
      const hostMismatch = hostOrgMismatch(user.org_id, options?.expectedOrgId, user.role)
      if (hostMismatch) {
        console.warn(`[AuthService] Login failed: host company mismatch for ${email.toLowerCase()}`)
        return {
          success: false,
          message: hostMismatch,
        }
      }
      if (company?.isFrozen) {
        console.warn(`[AuthService] Login failed: frozen company for ${email.toLowerCase()}`)
        return {
          success: false,
          message: "Your account has been Frozen by the System owner. Contact him for Unlocking",
        }
      }

      return this.issueOtpOrCompleteLogin({
        user,
        loginType: "standard",
        requireOtp: options?.requireOtp,
      })
    } catch (error) {
      return {
        success: false,
        message: "Login failed",
        error: error instanceof Error ? error.message : "Unknown error",
      }
    }
  }

  static async verifyLoginOtp(
    email: string,
    otp: string,
    challengeId: string,
    loginType: LoginOtpType,
    expectedOrgId?: string,
  ): Promise<IAPIResponse<LoginSuccessPayload>> {
    try {
      const challenge = await LoginOtp.findOne({
        email: email.toLowerCase(),
        otp,
        challengeId,
        loginType,
        used: false,
        expiresAt: { $gt: new Date() },
      }).sort({ createdAt: -1 })

      if (!challenge) {
        return {
          success: false,
          message: "Invalid or expired OTP",
        }
      }

      const user = await User.findById(challenge.userId)
      if (!user) {
        return {
          success: false,
          message: "User not found",
        }
      }

      if (user.status !== "active") {
        return {
          success: false,
          message: "User account is inactive",
        }
      }

      const company = await Company.findById(user.org_id)
      if (!company) {
        return {
          success: false,
          message: "Company not found",
        }
      }

      const hostMismatch = hostOrgMismatch(user.org_id, expectedOrgId, user.role)
      if (hostMismatch) {
        return {
          success: false,
          message: hostMismatch,
        }
      }

      if (company.isFrozen) {
        return {
          success: false,
          message: "Your account has been Frozen by the System owner. Contact him for Unlocking",
        }
      }

      if (company.status !== "active") {
        return {
          success: false,
          message: "Company account is not active",
        }
      }

      challenge.used = true
      await challenge.save()

      user.lastLoginAt = new Date()
      await user.save()

      const token = this.getTokenFromUser(user.toObject() as any)

      return {
        success: true,
        message: "Login successful",
        data: {
          user: user.toObject() as any,
          token,
          ...(loginType === "standard" ? {} : { company: company.toObject() as any }),
        },
      }
    } catch (error) {
      return {
        success: false,
        message: "Failed to verify login OTP",
        error: error instanceof Error ? error.message : "Unknown error",
      }
    }
  }

  static async resendLoginOtp(
    email: string,
    challengeId: string,
    loginType: LoginOtpType,
  ): Promise<IAPIResponse<LoginOtpChallenge>> {
    try {
      const currentChallenge = await LoginOtp.findOne({
        email: email.toLowerCase(),
        challengeId,
        loginType,
        used: false,
        expiresAt: { $gt: new Date() },
      }).sort({ createdAt: -1 })

      if (!currentChallenge) {
        return {
          success: false,
          message: "Challenge expired. Please login again.",
        }
      }

      const user = await User.findById(currentChallenge.userId)
      if (!user) {
        return {
          success: false,
          message: "User not found",
        }
      }

      if (user.status !== "active") {
        return {
          success: false,
          message: "User account is inactive",
        }
      }

      const company = await Company.findById(user.org_id)
      if (!company) {
        return {
          success: false,
          message: "Company not found",
        }
      }

      if (company.isFrozen) {
        return {
          success: false,
          message: "Your account has been Frozen by the System owner. Contact him for Unlocking",
        }
      }

      if (company.status !== "active") {
        return {
          success: false,
          message: "Company account is not active",
        }
      }

      currentChallenge.used = true
      await currentChallenge.save()

      const nextChallengeId = await this.issueLoginOtpChallenge({
        user: user.toObject() as any,
        loginType,
      })

      return {
        success: true,
        message: "OTP resent to your email",
        data: {
          requiresOtp: true,
          challengeId: nextChallengeId,
          email: user.email,
          loginType,
        },
      }
    } catch (error) {
      return {
        success: false,
        message: "Failed to resend login OTP",
        error: error instanceof Error ? error.message : "Unknown error",
      }
    }
  }

  // Create Employee User
  static async createEmployee(
    org_id: string,
    data: Partial<IUser> & { email: string; password?: string; inviter_name?: string; loginOrigin?: string },
  ): Promise<IAPIResponse<IUser>> {
    try {
      // Check if user already exists
      const existingUser = await User.findOne({
        org_id,
        email: data.email.toLowerCase(),
      })

      if (existingUser) {
        return {
          success: false,
          message: "User with this email already exists in organization",
        }
      }

      const tempPassword = data.password || Math.random().toString(36).slice(-8)
      const hashedPassword = await bcrypt.hash(tempPassword, 10)

      // Support both camelCase and snake_case field names
      const firstName = data.firstName || (data as any).first_name
      const lastName = data.lastName || (data as any).last_name

      const user = new User({
        org_id,
        firstName,
        lastName,
        email: data.email.toLowerCase(),
        password: hashedPassword,
        role: data.role || "employee",
        department: data.department,
        position: data.position || (data as any).position,
        manager_id: data.manager_id,
        employee_id: (data as any).employee_id || undefined,
        phone: data.phone,
        dateOfJoining: data.dateOfJoining
          ? new Date(data.dateOfJoining as any)
          : undefined,
        employmentType: data.employmentType,
        grade: data.grade,
        workLocation: data.workLocation,
        probationEndDate: data.probationEndDate
          ? new Date(data.probationEndDate as any)
          : undefined,
        noticePeriodDays: data.noticePeriodDays,
        salary: data.salary,
        status: data.status || "active",
      })

      const savedUser = await user.save()

      void syncUserToQueue(savedUser.toObject(), "CREATE")

      // Send invitation email
      try {
      const companyForLink = await Company.findById(org_id).select("customDomain").lean()
      const customHost = String((companyForLink as { customDomain?: string } | null)?.customDomain || "").trim()
      const loginUrl = customHost
        ? `https://${customHost.replace(/^https?:\/\//, "").replace(/\/$/, "")}`
        : (data.loginOrigin || process.env.FRONTEND_URL || "https://www.elevatehub.co.ke").replace(/\/$/, "")
        await emailService.sendInvitationEmail({
          recipientEmail: savedUser.email,
          recipientName: `${savedUser.firstName} ${savedUser.lastName}`,
          inviterName: data.inviter_name || "Administrator",
          role: savedUser.role,
          temporaryPassword: tempPassword,
          loginUrl: `${loginUrl}/auth/login`,
          companyId: org_id,
        })
        console.log(`Invitation email sent to ${savedUser.email}`)
      } catch (emailError) {
        console.error("Failed to send invitation email:", emailError)
        // Don't fail the user creation if email fails
      }

      return {
        success: true,
        message: "Employee created successfully",
        data: savedUser.toObject() as any,
      }
    } catch (error) {
      return {
        success: false,
        message: "Failed to create employee",
        error: error instanceof Error ? error.message : "Unknown error",
      }
    }
  }

  // Change Password
  static async changePassword(userId: string, oldPassword: string, newPassword: string): Promise<IAPIResponse<null>> {
    try {
      const user = await User.findById(userId)

      if (!user) {
        return {
          success: false,
          message: "User not found",
        }
      }

      // Verify old password
      const isPasswordValid = await bcrypt.compare(oldPassword, user.password)
      if (!isPasswordValid) {
        return {
          success: false,
          message: "Current password is incorrect",
        }
      }

      // Hash and save new password
      const hashedPassword = await bcrypt.hash(newPassword, 10)
      user.password = hashedPassword
      await user.save()

      return {
        success: true,
        message: "Password changed successfully",
      }
    } catch (error) {
      return {
        success: false,
        message: "Failed to change password",
        error: error instanceof Error ? error.message : "Unknown error",
      }
    }
  }

  // Forgot Password - generate and send OTP
  static async forgotPassword(email: string): Promise<IAPIResponse<null>> {
    try {
      const user = await User.findOne({ email: email.toLowerCase() })

      // Always respond with success to avoid user enumeration
      if (!user) {
        return {
          success: true,
          message: "If an account with that email exists, an OTP has been sent",
        }
      }

      const otp = generateSixDigitOtp()
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000) // 15 minutes

      await PasswordReset.create({ email: user.email.toLowerCase(), otp, expiresAt, used: false })

      const html = passwordResetOtpEmail(otp)

      await emailService.sendEmail({ to: user.email, subject: "Your ElevateHub password reset code", html, companyId: user.org_id })

      return {
        success: true,
        message: "If an account with that email exists, an OTP has been sent",
      }
    } catch (error) {
      return {
        success: false,
        message: "Failed to process forgot password",
        error: error instanceof Error ? error.message : "Unknown error",
      }
    }
  }

  // Verify OTP
  static async verifyOtp(email: string, otp: string): Promise<IAPIResponse<null>> {
    try {
      const token = await PasswordReset.findOne({ email: email.toLowerCase(), otp, used: false, expiresAt: { $gt: new Date() } }).sort({ createdAt: -1 })

      if (!token) {
        return { success: false, message: "Invalid or expired OTP" }
      }

      return { success: true, message: "OTP verified" }
    } catch (error) {
      return {
        success: false,
        message: "Failed to verify OTP",
        error: error instanceof Error ? error.message : "Unknown error",
      }
    }
  }

  // Reset password using OTP
  static async resetPassword(email: string, otp: string, newPassword: string): Promise<IAPIResponse<null>> {
    try {
      const token = await PasswordReset.findOne({ email: email.toLowerCase(), otp, used: false, expiresAt: { $gt: new Date() } }).sort({ createdAt: -1 })

      if (!token) {
        return { success: false, message: "Invalid or expired OTP" }
      }

      const user = await User.findOne({ email: email.toLowerCase() })
      if (!user) {
        return { success: false, message: "User not found" }
      }

      const hashed = await bcrypt.hash(newPassword, 10)
      user.password = hashed
      await user.save()

      token.used = true
      await token.save()

      return { success: true, message: "Password reset successfully" }
    } catch (error) {
      return {
        success: false,
        message: "Failed to reset password",
        error: error instanceof Error ? error.message : "Unknown error",
      }
    }
  }

  // Company-specific login (for employees via company slug)
  static async companyLogin(
    slug: string,
    email: string,
    password: string,
    options?: { requireOtp?: boolean; expectedOrgId?: string },
  ): Promise<IAPIResponse<LoginSuccessPayload | LoginOtpChallenge>> {
    try {
      // First, find the company by slug
      const company = await Company.findOne({ slug: slug.toLowerCase() })

      if (!company) {
        return {
          success: false,
          message: "Company not found",
        }
      }

      if (company.status !== "active") {
        return {
          success: false,
          message: "Company account is not active",
        }
      }

      // Check if company is frozen
      if (company.isFrozen) {
        return {
          success: false,
          message: "Your account has been Frozen by the System owner. Contact him for Unlocking",
        }
      }

      const hostMismatch = hostOrgMismatch(String(company._id), options?.expectedOrgId)
      if (hostMismatch) {
        return {
          success: false,
          message: hostMismatch,
        }
      }

      // Find user in that company
      const user = await User.findOne({
        email: email.toLowerCase(),
        org_id: company._id.toString(),
      })

      if (!user) {
        return {
          success: false,
          message: "Invalid credentials",
        }
      }

      // Verify password
      const isPasswordValid = await bcrypt.compare(password, user.password)
      if (!isPasswordValid) {
        return {
          success: false,
          message: "Invalid credentials",
        }
      }

      // Check if user is active
      if (user.status !== "active") {
        return {
          success: false,
          message: "User account is inactive",
        }
      }

      return this.issueOtpOrCompleteLogin({
        user,
        loginType: "company",
        companySlug: slug.toLowerCase(),
        company: { ...company.toObject() } as ICompany,
        requireOtp: options?.requireOtp,
      })
    } catch (error) {
      return {
        success: false,
        message: "Login failed",
        error: error instanceof Error ? error.message : "Unknown error",
      }
    }
  }

  // Validate company exists
  static async validateCompany(slug: string): Promise<IAPIResponse<{ company: Partial<ICompany> }>> {
    try {
      const company = await Company.findOne(
        { slug: slug.toLowerCase() },
        { name: 1, slug: 1, logo: 1, primaryColor: 1, secondaryColor: 1, status: 1 }
      )

      if (!company) {
        return {
          success: false,
          message: "Company not found",
        }
      }

      if (company.status !== "active") {
        return {
          success: false,
          message: "Company is not active",
        }
      }

      return {
        success: true,
        message: "Company found",
        data: {
          company: company.toObject() as any,
        },
      }
    } catch (error) {
      return {
        success: false,
        message: "Validation failed",
        error: error instanceof Error ? error.message : "Unknown error",
      }
    }
  }

  // Employee ID login (for /employee route)
  static async employeeIdLogin(
    employee_id: string,
    password: string,
    options?: { requireOtp?: boolean; expectedOrgId?: string },
  ): Promise<IAPIResponse<LoginSuccessPayload | LoginOtpChallenge>> {
    try {
      // Find user by employee_id
      const user = await User.findOne({ employee_id: employee_id.toUpperCase() })

      if (!user) {
        return {
          success: false,
          message: "Invalid employee ID or password",
        }
      }

      // Verify password
      const isPasswordValid = await bcrypt.compare(password, user.password)
      if (!isPasswordValid) {
        return {
          success: false,
          message: "Invalid employee ID or password",
        }
      }

      // Check if user is active
      if (user.status !== "active") {
        return {
          success: false,
          message: "Employee account is inactive",
        }
      }

      // Get company info
      const company = await Company.findById(user.org_id)
      if (!company) {
        return {
          success: false,
          message: "Company not found",
        }
      }

      const hostMismatch = hostOrgMismatch(user.org_id, options?.expectedOrgId, user.role)
      if (hostMismatch) {
        return {
          success: false,
          message: hostMismatch,
        }
      }

      if (company.status !== "active") {
        return {
          success: false,
          message: "Company account is not active",
        }
      }

      if (company.isFrozen) {
        return {
          success: false,
          message: "Your account has been Frozen by the System owner. Contact him for Unlocking",
        }
      }

      return this.issueOtpOrCompleteLogin({
        user,
        loginType: "employee",
        company: { ...company.toObject() } as ICompany,
        requireOtp: options?.requireOtp,
      })
    } catch (error) {
      return {
        success: false,
        message: "Login failed",
        error: error instanceof Error ? error.message : "Unknown error",
      }
    }
  }
}
