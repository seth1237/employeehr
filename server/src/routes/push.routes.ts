import { Router } from "express"
import { authMiddleware, orgMiddleware } from "../middleware/auth"
import { tenantIsolation } from "../middleware/tenantIsolation.middleware"
import { PushController } from "../controllers/pushController"

const router = Router()

router.use(authMiddleware, orgMiddleware, tenantIsolation)

router.get("/vapid-public-key", PushController.publicKey)
router.get("/status", PushController.status)
router.post("/subscribe", PushController.subscribe)
router.delete("/subscribe", PushController.unsubscribe)

export default router
