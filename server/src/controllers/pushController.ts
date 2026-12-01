import type { Response } from "express"
import type { AuthenticatedRequest } from "../middleware/auth"
import { PushSubscription } from "../models/PushSubscription"
import { getVapidPublicKey } from "../lib/web-push"

function asSubscription(body: any) {
  const endpoint = String(body?.endpoint || "").trim()
  const p256dh = String(body?.keys?.p256dh || body?.p256dh || "").trim()
  const auth = String(body?.keys?.auth || body?.auth || "").trim()
  return { endpoint, p256dh, auth }
}

export class PushController {
  static async publicKey(_req: AuthenticatedRequest, res: Response) {
    try {
      const publicKey = await getVapidPublicKey()
      return res.status(200).json({ success: true, data: { publicKey } })
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Could not load push keys",
      })
    }
  }

  static async status(req: AuthenticatedRequest, res: Response) {
    try {
      const userId = String(req.user?.userId || "")
      const org_id = String(req.user?.org_id || "")
      if (!userId || !org_id) {
        return res.status(401).json({ success: false, message: "Unauthorized" })
      }
      const count = await PushSubscription.countDocuments({ userId, org_id })
      return res.status(200).json({
        success: true,
        data: { enabled: count > 0, devices: count },
      })
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Could not check push status",
      })
    }
  }

  static async subscribe(req: AuthenticatedRequest, res: Response) {
    try {
      const userId = String(req.user?.userId || "")
      const org_id = String(req.user?.org_id || "")
      if (!userId || !org_id) {
        return res.status(401).json({ success: false, message: "Unauthorized" })
      }
      const { endpoint, p256dh, auth } = asSubscription(req.body)
      if (!endpoint || !p256dh || !auth) {
        return res.status(400).json({
          success: false,
          message: "endpoint, keys.p256dh and keys.auth are required",
        })
      }
      const platform = String(req.body?.platform || "engineer").trim() || "engineer"
      const userAgent = String(req.get("user-agent") || req.body?.userAgent || "").slice(0, 400)
      const row = await PushSubscription.findOneAndUpdate(
        { endpoint },
        {
          $set: {
            org_id,
            userId,
            endpoint,
            keys: { p256dh, auth },
            platform,
            userAgent,
          },
        },
        { upsert: true, new: true },
      )
      return res.status(200).json({ success: true, data: { id: String(row._id) } })
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Could not save push subscription",
      })
    }
  }

  static async unsubscribe(req: AuthenticatedRequest, res: Response) {
    try {
      const userId = String(req.user?.userId || "")
      if (!userId) {
        return res.status(401).json({ success: false, message: "Unauthorized" })
      }
      const endpoint = String(req.body?.endpoint || req.query.endpoint || "").trim()
      if (endpoint) {
        await PushSubscription.deleteOne({ userId, endpoint })
      } else {
        await PushSubscription.deleteMany({ userId })
      }
      return res.status(200).json({ success: true })
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Could not remove push subscription",
      })
    }
  }
}
