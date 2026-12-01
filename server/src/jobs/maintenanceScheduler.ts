import cron from "node-cron";
import { MaintenancePlan } from "../models/MaintenancePlan";
import { MachineService } from "../models/MachineService";
import { InstalledMachine } from "../models/InstalledMachine";
import { nextWoNumber, isOpenWorkOrderStatus, deriveWorkOrderStatus } from "../lib/workOrder";
import { notifyTechnicalService } from "../lib/engineer-notify";

function daysFromNow(days: number) {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + days);
  return date;
}

export async function generateDueMaintenanceWorkOrders() {
  const dueBefore = daysFromNow(0);
  const plans = await MaintenancePlan.find({
    active: true,
    nextDueAt: { $lte: daysFromNow(7) },
  }).lean();

  let created = 0;
  for (const plan of plans) {
    const lead = Number(plan.leadTimeDays || 7);
    const horizon = daysFromNow(lead);
    if (plan.nextDueAt && new Date(plan.nextDueAt) > horizon) continue;

    const openExisting = await MachineService.findOne({
      org_id: plan.org_id,
      machineId: plan.assetId,
      planId: String(plan._id),
      status: { $nin: ["completed", "cancelled"] },
    }).lean();
    if (openExisting) continue;

    const asset = await InstalledMachine.findOne({
      _id: plan.assetId,
      org_id: plan.org_id,
    })
      .select("productName")
      .lean();
    if (!asset) continue;

    const woNumber = await nextWoNumber(plan.org_id);
    await MachineService.create({
      org_id: plan.org_id,
      machineId: plan.assetId,
      woNumber,
      type: plan.type === "calibration" ? "calibration" : "preventive",
      status: "open",
      priority: "medium",
      serviceType: plan.name,
      scheduledDate: plan.nextDueAt || dueBefore,
      planId: String(plan._id),
      notes: plan.notes || "",
      checklist: (plan.defaultChecklist || []).map((row) => ({
        item: row.item,
        done: false,
      })),
    });
    created += 1;
  }
  return created;
}

export async function sendScheduledDutyReminders() {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const end = new Date();
  end.setHours(23, 59, 59, 999);
  const open = await MachineService.find({
    status: { $nin: ["completed", "cancelled"] },
    technicianId: { $exists: true, $nin: [null, ""] },
  })
    .select("org_id woNumber serviceType scheduledDate technicianId status")
    .lean();
  const due = open.filter((row) => {
    const status = deriveWorkOrderStatus(row);
    if (!isOpenWorkOrderStatus(status)) return false;
    if (!row.scheduledDate) return false;
    const when = new Date(row.scheduledDate);
    return when <= end;
  });
  const byOrg = new Map<string, typeof due>();
  for (const row of due) {
    const org = String(row.org_id || "");
    if (!org) continue;
    byOrg.set(org, [...(byOrg.get(org) || []), row]);
  }
  let sent = 0;
  for (const [org_id, rows] of byOrg) {
    const byEngineer = new Map<string, typeof rows>();
    for (const row of rows) {
      const id = String(row.technicianId || "");
      if (!id) continue;
      byEngineer.set(id, [...(byEngineer.get(id) || []), row]);
    }
    for (const [engineerId, jobs] of byEngineer) {
      const overdue = jobs.filter((row) => row.scheduledDate && new Date(row.scheduledDate) < start);
      const today = jobs.length - overdue.length;
      const lines = jobs
        .slice(0, 8)
        .map((row) => `${row.woNumber || "Job"} · ${row.serviceType || "Duty"}`)
        .join("\n");
      await notifyTechnicalService({
        org_id,
        type: "scheduledReminder",
        userIds: [engineerId],
        skipLeads: true,
        title: overdue.length ? "Overdue and scheduled duties" : "Scheduled duties today",
        message: `${today} due today, ${overdue.length} overdue.\n${lines}`,
      });
      sent += 1;
    }
    const digest = rows
      .slice(0, 20)
      .map((row) => `${row.woNumber || "Job"} · ${row.serviceType || "Duty"}`)
      .join("\n");
    await notifyTechnicalService({
      org_id,
      type: "scheduledReminder",
      userIds: [],
      title: "Team duties today",
      message: `${rows.length} open job${rows.length === 1 ? "" : "s"} due or overdue.\n${digest}`,
    });
  }
  return sent;
}

export function startMaintenanceScheduler() {
  cron.schedule("*/5 * * * *", async () => {
    try {
      const { syncListmonkResults } = await import("../lib/listmonk-sync");
      await syncListmonkResults();
    } catch (error) {
      console.error("[Listmonk] result sync failed", error);
    }
  });
  cron.schedule("15 6 * * *", async () => {
    try {
      const created = await generateDueMaintenanceWorkOrders();
      if (created) {
        console.log(`[Engineering] Opened ${created} PM work orders`);
      }
    } catch (error) {
      console.error("[Engineering] Maintenance scheduler failed", error);
    }
  });
  cron.schedule("30 6 * * *", async () => {
    try {
      const sent = await sendScheduledDutyReminders();
      if (sent) console.log(`[Engineering] Sent ${sent} duty reminders`);
    } catch (error) {
      console.error("[Engineering] Duty reminder scheduler failed", error);
    }
  });
}
