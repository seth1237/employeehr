import type { Request, Response } from "express"
import emailService from "../services/email.service"
import {
  ELEVATE_EMAIL,
  interestConfirmEmail,
  interestLeadEmail,
} from "../lib/email-templates"

const INBOX = String(process.env.INTEREST_INBOX || ELEVATE_EMAIL.contactEmail).trim()
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function clean(value: unknown, max = 120) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
}

function formatConvenientTime(value: string) {
  const text = clean(value, 80)
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text)) {
    const parsed = new Date(text)
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toLocaleString("en-KE", {
        weekday: "long",
        day: "numeric",
        month: "long",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    }
  }
  return text
}

export class InterestController {
  static async submit(req: Request, res: Response) {
    try {
      if (clean(req.body?.companyWebsite, 200)) {
        return res.status(200).json({ success: true })
      }

      const name = clean(req.body?.name, 80)
      const email = clean(req.body?.email, 120).toLowerCase()
      const convenientTime = formatConvenientTime(req.body?.convenientTime)

      if (name.length < 2) {
        return res.status(400).json({ success: false, message: "Please enter your name." })
      }
      if (!EMAIL_RE.test(email)) {
        return res.status(400).json({ success: false, message: "Please enter a valid email." })
      }
      if (convenientTime.length < 2) {
        return res.status(400).json({ success: false, message: "Please choose a convenient time." })
      }

      const signupUrl = `${ELEVATE_EMAIL.website}/auth/signup`
      const toInbox = await emailService.sendEmail({
        to: INBOX,
        subject: `Call request from ${name}`,
        html: interestLeadEmail({ name, email, convenientTime }),
        text: `${name} (${email}) asked for a call at ${convenientTime}.`,
        headers: { "Reply-To": email },
      })
      if (!toInbox) {
        return res.status(500).json({
          success: false,
          message: "Could not send your request. Please try again in a moment.",
        })
      }

      await emailService.sendEmail({
        to: email,
        subject: "We received your Elevate call request",
        html: interestConfirmEmail({ name, signupUrl }),
        text: `Thank you, ${name}. Someone from Elevate will reach out soon. Create a free account at ${signupUrl}`,
      })

      return res.status(200).json({ success: true })
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Could not send your request.",
      })
    }
  }
}
