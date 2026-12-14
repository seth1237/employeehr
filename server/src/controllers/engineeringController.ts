import type { Response } from "express";
import fs from "fs/promises";
import path from "path";
import sharp from "sharp";
import type { AuthenticatedRequest } from "../middleware/auth";
import { InstalledMachine } from "../models/InstalledMachine";
import { MachineService } from "../models/MachineService";
import { Ticket } from "../models/Ticket";
import { MaintenancePlan } from "../models/MaintenancePlan";
import { CalibrationRecord } from "../models/CalibrationRecord";
import { VendorContract } from "../models/VendorContract";
import { StockExpenseClaim } from "../models/StockExpenseClaim";
import { ToolRequest } from "../models/ToolRequest";
import {
  ENGINEER_LOGGED_ACTIVITY_TYPES,
  EngineerLoggedActivity,
} from "../models/EngineerLoggedActivity";
import { StockClient } from "../models/StockClient";
import { User } from "../models/User";
import { LeaveRequest } from "../models/LeaveRequest";
import {
  deriveWorkOrderStatus,
  isOpenWorkOrderStatus,
  nextWoNumber,
} from "../lib/workOrder";
import {
  isTechnicalServiceLead,
  technicalServiceRoleQuery,
} from "../lib/engineer-roles";
import {
  ENGINEER_NOTIFY_TYPES,
  normalizeEngineerNotifyPrefs,
  notifyTechnicalService,
} from "../lib/engineer-notify";

function startOfDay(value = new Date()) {
  const date = new Date(value);
  date.setHours(0, 0, 0, 0);
  return date;
}

function parseDateInput(value: unknown) {
  const text = String(value || "").trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (match) {
    return startOfDay(new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  }
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : startOfDay(date);
}

function endOfDay(value = new Date()) {
  const date = new Date(value);
  date.setHours(23, 59, 59, 999);
  return date;
}

function normalizeDate(value: unknown) {
  if (value === null) return null;
  if (value === undefined || value === "") return undefined;
  const date = new Date(value as string);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function displayName(user?: { first_name?: string; last_name?: string; firstName?: string; lastName?: string; email?: string }) {
  const first = user?.first_name || user?.firstName || "";
  const last = user?.last_name || user?.lastName || "";
  return `${first} ${last}`.trim() || user?.email || "";
}

function userAliases(user?: any, userId?: string) {
  const aliases = new Set<string>();
  const add = (value?: unknown) => {
    const text = String(value || "").trim().toLowerCase();
    if (text) aliases.add(text);
  };
  add(userId);
  add(user?._id);
  add(user?.email);
  add(displayName(user));
  return aliases;
}

function assignedToUser(
  row: { technicianId?: string | null; technician?: string | null },
  userId: string,
  aliases: Set<string>,
) {
  const techId = String(row.technicianId || "").trim();
  if (techId) {
    return techId === userId || aliases.has(techId.toLowerCase());
  }
  const technician = String(row.technician || "").trim().toLowerCase();
  if (technician) return aliases.has(technician);
  return false;
}

function resolveTechnicianId(
  value: string,
  users: Array<{ _id?: unknown; firstName?: string; lastName?: string; email?: string }>,
) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  if (/^[0-9a-fA-F]{24}$/.test(raw)) return raw;
  const needle = raw.toLowerCase();
  const match = users.find((user) => {
    const name = `${user.firstName || ""} ${user.lastName || ""}`.trim().toLowerCase();
    return name === needle || String(user.email || "").toLowerCase() === needle;
  });
  return match?._id ? String(match._id) : "";
}

async function ensureInstallationWorkOrders(orgId: string) {
  const pending = await InstalledMachine.find({
    org_id: orgId,
    status: "installation_pending",
  })
    .select("_id productName installedBy technicianId installationDate client")
    .lean();
  if (!pending.length) return;

  const machineIds = pending.map((row) => String(row._id));
  const existing = await MachineService.find({
    org_id: orgId,
    machineId: { $in: machineIds },
    type: "installation",
    status: { $nin: ["completed", "cancelled"] },
  })
    .select("machineId")
    .lean();
  const hasOpen = new Set(existing.map((row) => String(row.machineId)));
  const missing = pending.filter((row) => !hasOpen.has(String(row._id)));
  if (!missing.length) return;

  const users = await User.find({ org_id: orgId })
    .select("firstName lastName email")
    .lean();

  for (const machine of missing) {
    const assigned =
      resolveTechnicianId(String(machine.technicianId || ""), users) ||
      resolveTechnicianId(String(machine.installedBy || ""), users);
    const woNumber = await nextWoNumber(orgId);
    try {
      await MachineService.create({
        org_id: orgId,
        machineId: String(machine._id),
        woNumber,
        type: "installation",
        status: assigned ? "assigned" : "open",
        priority: "medium",
        serviceType: "Installation",
        scheduledDate: machine.installationDate || new Date(),
        technician: String(machine.installedBy || "").trim(),
        technicianId: assigned,
        notes: machine.client?.contactPerson
          ? `Site contact: ${machine.client.contactPerson}`
          : "",
        checklist: [
          { item: "Record machine serial number", done: false },
          { item: "Record person left in charge of the machine", done: false },
          { item: "Photograph and upload the job card", done: false },
        ],
      });
    } catch (error) {
      console.error("Failed to backfill installation work order", String(machine._id), error);
    }
  }
}

function escapeRegex(value: string) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function saveJobCardPhotoWebp(file?: Express.Multer.File) {
  if (!file?.buffer) return undefined;
  const filename = `jobcard-${Date.now()}-${Math.round(Math.random() * 1e9)}.webp`;
  const uploadDir = path.join(process.cwd(), "uploads/job-cards");
  await fs.mkdir(uploadDir, { recursive: true });
  const hardMax = 200 * 1024;
  let output = await sharp(file.buffer)
    .rotate()
    .resize({ width: 1100, height: 1100, fit: "inside", withoutEnlargement: true })
    .webp({ quality: 50, effort: 5 })
    .toBuffer();
  if (output.length > hardMax) {
    output = await sharp(file.buffer)
      .rotate()
      .resize({ width: 800, height: 800, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 38, effort: 5 })
      .toBuffer();
  }
  if (output.length > hardMax) {
    output = await sharp(output)
      .webp({ quality: 28, effort: 6 })
      .toBuffer();
  }
  await fs.writeFile(path.join(uploadDir, filename), output);
  return `/uploads/job-cards/${filename}`;
}

async function upsertMachineContact(
  orgId: string,
  actorId: string,
  machine: any,
  contact: { name: string; role?: string; phone?: string },
) {
  const sourceName = String(machine?.client?.name || "").trim();
  const contactName = String(contact?.name || "").trim();
  if (!sourceName || !contactName) return;

  const sourceNumber = String(machine?.client?.number || "").trim() || "n/a";
  const sourceLocation =
    String(machine?.client?.location || machine?.installationLocation || "").trim() ||
    "n/a";
  const role = String(contact.role || "Attendant").trim() || "Attendant";
  const phone = String(contact.phone || "").trim();

  let profile = await StockClient.findOne({
    org_id: orgId,
    sourceName,
    sourceNumber,
    sourceLocation,
  });
  if (!profile) {
    profile = await StockClient.findOne({
      org_id: orgId,
      sourceName: new RegExp(`^${escapeRegex(sourceName)}$`, "i"),
    });
  }

  const nextContact = {
    role,
    name: contactName,
    ...(phone ? { phone } : {}),
    isActive: true,
  };

  if (profile) {
    const contacts = Array.isArray(profile.contacts) ? [...profile.contacts] : [];
    const idx = contacts.findIndex(
      (row: any) =>
        String(row?.name || "").trim().toLowerCase() === contactName.toLowerCase(),
    );
    if (idx >= 0) {
      contacts[idx] = {
        ...((contacts[idx] as any)?.toObject?.() || contacts[idx]),
        ...nextContact,
        phone: phone || (contacts[idx] as any).phone,
      };
    } else {
      contacts.push(nextContact as any);
    }
    profile.contacts = contacts as any;
    if (!profile.contactPerson) profile.contactPerson = contactName;
    profile.updatedBy = actorId;
    await profile.save();
    return;
  }

  await StockClient.create({
    org_id: orgId,
    sourceName,
    sourceNumber,
    sourceLocation,
    legalName: sourceName,
    contactPerson: contactName,
    contacts: [nextContact],
    groupIds: [],
    createdBy: actorId,
    updatedBy: actorId,
  });
}

function parseMaybeJson(value: unknown) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function parseBooleanFlag(value: unknown): boolean | undefined {
  if (value === true || value === false) return value;
  const text = String(value ?? "").trim().toLowerCase();
  if (text === "true" || text === "yes" || text === "1") return true;
  if (text === "false" || text === "no" || text === "0") return false;
  return undefined;
}

function isInstallationWorkOrder(row?: { type?: string | null; serviceType?: string | null }) {
  return row?.type === "installation" || /install/i.test(String(row?.serviceType || ""));
}

function loggedActivityLabel(row?: { type?: string | null; title?: string | null }) {
  const type = String(row?.type || "").toLowerCase();
  if (type === "cme") return "CME";
  if (type === "sme_session") return "SME session";
  if (type === "in_office") return "In office";
  if (type === "in_office_repair") return "In-office repair";
  return String(row?.title || "").trim() || "Other";
}

function cleanActivityLabel(row?: {
  type?: string | null;
  serviceType?: string | null;
  kind?: string | null;
  title?: string | null;
}) {
  const type = String(row?.type || "").toLowerCase();
  const kind = String(row?.kind || "").toLowerCase();
  const title = String(row?.serviceType || row?.title || "").toLowerCase();
  const blob = `${type} ${kind} ${title}`;
  if (kind === "logged" || ENGINEER_LOGGED_ACTIVITY_TYPES.includes(type as any)) {
    return loggedActivityLabel(row);
  }
  if (kind === "request" || type === "request") return "Fault report";
  if (type === "installation" || /install/.test(blob)) return "Machine installation";
  if (type === "corrective" || /repair|breakdown|fault|corrective/.test(blob)) {
    return "Machine repair";
  }
  if (type === "calibration" || /calibrat/.test(blob)) return "Calibration";
  return "Machine service";
}

function normalizeCostLines(value: unknown) {
  const parsed = parseMaybeJson(value);
  if (!Array.isArray(parsed)) return [];
  return parsed
    .map((row: any) => ({
      purpose: String(row?.purpose || "").trim(),
      amount: Number(row?.amount || 0) || 0,
    }))
    .filter((row) => row.purpose || row.amount);
}

async function enrichWorkOrders(orgId: string, services: any[]) {
  const machineIds = Array.from(
    new Set(services.map((row) => String(row.machineId || "")).filter(Boolean)),
  );
  const machines = machineIds.length
    ? await InstalledMachine.find({ org_id: orgId, _id: { $in: machineIds } })
        .select(
          "productName serialNumber client assetTag assetClass ownershipPlan criticality manufacturer model warrantyUntil nextServiceDate installationLocation installationDate installedBy status attendant attendantNumber attendantRole photoUrl serviceContractUrl serviceContractName serviceContractUploadedAt serviceContractStartDate serviceContractEndDate",
        )
        .lean()
    : [];
  const machineMap = new Map(machines.map((row: any) => [String(row._id), row]));

  return services.map((row) => {
    const machine = machineMap.get(String(row.machineId)) || null;
    const costLines = Array.isArray(row.costLines)
      ? row.costLines.map((line: any) => ({
          purpose: String(line?.purpose || "").trim(),
          amount: Number(line?.amount ?? line?.price ?? line?.cost ?? 0) || 0,
        }))
      : [];
    const cost = Number(row.cost ?? 0) || costLines.reduce((sum: number, line: any) => sum + Number(line.amount || 0), 0);
    return {
      ...row,
      _id: String(row._id || ""),
      cost,
      costLines,
      status: deriveWorkOrderStatus(row),
      machine: machine
        ? {
            _id: String(row.machineId),
            productName: machine.productName,
            serialNumber: machine.serialNumber,
            client: machine.client,
            assetTag: machine.assetTag,
            assetClass: machine.assetClass,
            ownershipPlan: machine.ownershipPlan || "sold",
            criticality: machine.criticality,
            manufacturer: machine.manufacturer,
            model: machine.model,
            warrantyUntil: machine.warrantyUntil,
            nextServiceDate: machine.nextServiceDate,
            installationLocation: machine.installationLocation,
            installationDate: machine.installationDate,
            installedBy: machine.installedBy,
            status: machine.status,
            attendant: machine.attendant,
            attendantNumber: machine.attendantNumber,
            attendantRole: machine.attendantRole,
            photoUrl: machine.photoUrl,
            serviceContractUrl: machine.serviceContractUrl,
            serviceContractName: machine.serviceContractName,
            serviceContractUploadedAt: machine.serviceContractUploadedAt,
            serviceContractStartDate: machine.serviceContractStartDate,
            serviceContractEndDate: machine.serviceContractEndDate,
          }
        : null,
    };
  });
}

async function ensureWoNumber(orgId: string, service: any) {
  if (service.woNumber) return service;
  const woNumber = await nextWoNumber(orgId);
  const updated = await MachineService.findOneAndUpdate(
    { _id: service._id, org_id: orgId, woNumber: { $in: [null, ""] } },
    { $set: { woNumber } },
    { new: true },
  ).lean();
  return updated || { ...service, woNumber };
}

export class EngineeringController {
  static async dashboard(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = String(req.user?.userId || "");
      if (!org_id || !userId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }

      await ensureInstallationWorkOrders(org_id);

      const [orders, tickets, assets, plans, me] = await Promise.all([
        MachineService.find({ org_id }).lean(),
        Ticket.find({
          org_id,
          status: { $nin: ["Closed", "Dismissed", "Resolved"] },
        })
          .sort({ createdAt: -1 })
          .limit(200)
          .lean(),
        InstalledMachine.countDocuments({ org_id, isActive: true }),
        MaintenancePlan.countDocuments({
          org_id,
          active: true,
          nextDueAt: { $lte: endOfDay() },
        }),
        User.findById(userId).select("firstName lastName email").lean(),
      ]);

      const today = startOfDay();
      const todayEnd = endOfDay();
      const aliases = userAliases(me, userId);
      const mine = (row: any) => assignedToUser(row, userId, aliases);

      const shaped = orders.map((row) => ({
        ...row,
        status: deriveWorkOrderStatus(row),
      }));
      const open = shaped.filter((row) => isOpenWorkOrderStatus(row.status));
      const myOpen = open.filter(mine);
      const overdue = myOpen.filter(
        (row) => row.scheduledDate && new Date(row.scheduledDate) < today,
      );
      const dueToday = myOpen.filter((row) => {
        if (!row.scheduledDate) return false;
        const due = new Date(row.scheduledDate);
        return due >= today && due <= todayEnd;
      });
      const waitingParts = myOpen.filter((row) => row.status === "waiting_parts");
      const unassigned = open.filter((row) => !row.technicianId);
      const myMachineIds = Array.from(
        new Set(myOpen.map((row) => String(row.machineId || "")).filter(Boolean)),
      );
      const [pendingInstallations, myMachines] = await Promise.all([
        InstalledMachine.find({
          org_id,
          status: "installation_pending",
        })
          .select(
            "productName serialNumber client status installationDate installationLocation installedBy technicianId manufacturer model warrantyUntil nextServiceDate",
          )
          .sort({ installationDate: 1, updatedAt: -1 })
          .limit(20)
          .lean(),
        myMachineIds.length
          ? InstalledMachine.find({ org_id, _id: { $in: myMachineIds } })
              .select(
                "productName serialNumber client status installationDate installationLocation nextServiceDate manufacturer model warrantyUntil",
              )
              .lean()
          : Promise.resolve([]),
      ]);
      const aliasesList = Array.from(aliases);
      const myPending = pendingInstallations.filter((machine: any) => {
        const techId = String(machine.technicianId || "").trim();
        if (techId) return techId === userId || aliases.has(techId.toLowerCase());
        const installedBy = String(machine.installedBy || "").trim().toLowerCase();
        return !installedBy || aliasesList.includes(installedBy);
      });
      const completedMine = shaped
        .filter((row) => row.status === "completed" && mine(row))
        .sort(
          (a, b) =>
            new Date(b.completedDate || b.updatedAt || 0).getTime() -
            new Date(a.completedDate || a.updatedAt || 0).getTime(),
        )
        .slice(0, 6);
      const inProgress = myOpen.filter(
        (row) => row.status === "in_progress" || Boolean(row.startedAt),
      );
      const upcoming = myOpen
        .filter((row) => {
          if (!row.scheduledDate) return false;
          if (row.scheduledDate && new Date(row.scheduledDate) < today) return false;
          return !inProgress.some((job) => String(job._id) === String(row._id));
        })
        .sort(
          (a, b) =>
            new Date(a.scheduledDate || 0).getTime() - new Date(b.scheduledDate || 0).getTime(),
        );
      const current = inProgress.length ? inProgress : dueToday;
      const [dueTodayOrders, overdueOrders, completedOrders, currentOrders, upcomingOrders] =
        await Promise.all([
          enrichWorkOrders(org_id, dueToday.slice(0, 8)),
          enrichWorkOrders(org_id, overdue.slice(0, 8)),
          enrichWorkOrders(org_id, completedMine),
          enrichWorkOrders(org_id, current.slice(0, 8)),
          enrichWorkOrders(org_id, upcoming.slice(0, 8)),
        ]);

      return res.status(200).json({
        success: true,
        data: {
          assets,
          myOpen: myOpen.length,
          overdue: overdue.length,
          dueToday: dueToday.length,
          waitingParts: waitingParts.length,
          unassigned: unassigned.length,
          isLead: isTechnicalServiceLead(req.user?.role),
          openRequests: tickets.filter((ticket: any) => {
            const assigned = String(ticket.assignedTechnician_id || "").trim();
            if (isTechnicalServiceLead(req.user?.role)) return !assigned;
            return assigned === userId || String(ticket.createdBy || "") === userId;
          }).length,
          unassignedRequests: tickets.filter((ticket: any) => !String(ticket.assignedTechnician_id || "").trim()).length,
          plansDue: plans,
          dueTodayOrders,
          overdueOrders,
          currentOrders,
          upcomingOrders,
          completedOrders,
          pendingInstallations: myPending.slice(0, 8),
          myMachines: myMachines.slice(0, 8),
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to load engineering dashboard",
      });
    }
  }

  static async listWorkOrders(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = String(req.user?.userId || "");
      if (!org_id) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }

      await ensureInstallationWorkOrders(org_id);

      const filter = String(req.query.filter || "mine");
      const status = String(req.query.status || "").trim();
      const query: Record<string, any> = { org_id };
      if (req.query.assetId) query.machineId = String(req.query.assetId);
      if (req.query.type) query.type = String(req.query.type);
      if (filter === "installations") query.type = "installation";

      const from = req.query.from ? new Date(String(req.query.from)) : null;
      const to = req.query.to ? new Date(String(req.query.to)) : null;
      if (from && !Number.isNaN(from.getTime())) {
        query.scheduledDate = { ...(query.scheduledDate || {}), $gte: from };
      }
      if (to && !Number.isNaN(to.getTime())) {
        query.scheduledDate = { ...(query.scheduledDate || {}), $lte: to };
      }

      const compact = String(req.query.compact || "") === "1";
      const workOrderQuery = MachineService.find(query).sort({ scheduledDate: 1, createdAt: -1 });
      if (compact) {
        workOrderQuery.select(
          "woNumber type serviceType status notes cost costLines machineId technicianId technician scheduledDate completedDate createdAt",
        );
      }
      const [rows, me] = await Promise.all([
        workOrderQuery.lean(),
        userId
          ? User.findById(userId).select("firstName lastName email").lean()
          : Promise.resolve(null),
      ]);

      const aliases = userAliases(me, userId);
      let list = rows.map((row) => ({ ...row, status: deriveWorkOrderStatus(row) }));
      if (!isTechnicalServiceLead(req.user?.role)) {
        list = list.filter((row) => assignedToUser(row, userId, aliases));
      } else if (filter === "mine" || filter === "installations") {
        list = list.filter((row) => assignedToUser(row, userId, aliases));
      } else if (filter === "unassigned") {
        list = list.filter((row) => !row.technicianId && !String(row.technician || "").trim());
      } else if (filter === "pending") {
        list = list.filter((row) => isOpenWorkOrderStatus(row.status));
      }
      if (status === "overdue") {
        const today = startOfDay();
        list = list.filter(
          (row) =>
            isOpenWorkOrderStatus(row.status) &&
            row.scheduledDate &&
            new Date(row.scheduledDate) < today,
        );
      } else if (status) {
        list = list.filter((row) => row.status === status);
      }

      list.sort((a, b) => {
        const aOpen = isOpenWorkOrderStatus(a.status) ? 0 : 1;
        const bOpen = isOpenWorkOrderStatus(b.status) ? 0 : 1;
        if (aOpen !== bOpen) return aOpen - bOpen;
        const aTime = a.scheduledDate ? new Date(a.scheduledDate).getTime() : Number.MAX_SAFE_INTEGER;
        const bTime = b.scheduledDate ? new Date(b.scheduledDate).getTime() : Number.MAX_SAFE_INTEGER;
        if (aTime !== bTime) return aTime - bTime;
        return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
      });

      const data = await enrichWorkOrders(org_id, list);
      return res.status(200).json({ success: true, data });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to list work orders",
      });
    }
  }

  static async getWorkOrder(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      const id = String(req.params.id || "").trim();
      const row = await MachineService.findOne({ _id: id, org_id }).lean();
      if (!row) {
        return res.status(404).json({ success: false, message: "Work order not found" });
      }
      const numbered = await ensureWoNumber(org_id, row);
      const [enriched] = await enrichWorkOrders(org_id, [numbered]);
      let request = null;
      if (enriched.requestId) {
        request = await Ticket.findOne({ _id: enriched.requestId, org_id }).lean();
      }
      const contracts = enriched.machineId
        ? await VendorContract.find({
            org_id,
            assetIds: enriched.machineId,
          })
            .sort({ endDate: -1 })
            .limit(5)
            .lean()
        : [];
      return res.status(200).json({
        success: true,
        data: { ...enriched, request, contracts },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to load work order",
      });
    }
  }

  static async createWorkOrder(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = String(req.user?.userId || "");
      if (!org_id || !userId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }

      const body = req.body || {};
      const machineId = String(body.machineId || body.assetId || "").trim();
      if (!machineId) {
        return res.status(400).json({ success: false, message: "machineId is required" });
      }
      const machine = await InstalledMachine.findOne({ _id: machineId, org_id }).lean();
      if (!machine) {
        return res.status(404).json({ success: false, message: "Asset not found" });
      }
      const workType = String(body.type || body.serviceType || "").toLowerCase()
      if (workType.includes("install") && (!machine.serialNumber || !machine.attendant)) {
        return res.status(400).json({
          success: false,
          message: "Add the machine serial number and attendant before creating an installation work order",
        })
      }

      let technicianId = body.technicianId
        ? String(body.technicianId).trim()
        : userId;
      if (!isTechnicalServiceLead(req.user?.role)) technicianId = userId;
      const woNumber = await nextWoNumber(org_id);
      const created = await MachineService.create({
        org_id,
        machineId,
        woNumber,
        type: body.type || "corrective",
        status: technicianId ? "assigned" : "open",
        priority: body.priority || "medium",
        serviceType: String(body.serviceType || body.title || "Service").trim(),
        scheduledDate: normalizeDate(body.scheduledDate),
        technician: String(body.technician || req.user?.email || "").trim(),
        technicianId,
        cost: body.cost != null ? Number(body.cost) : 0,
        notes: String(body.notes || "").trim(),
        requestId: body.requestId ? String(body.requestId) : undefined,
        planId: body.planId ? String(body.planId) : undefined,
        downtimeMinutes: body.downtimeMinutes != null ? Number(body.downtimeMinutes) : 0,
        checklist: Array.isArray(body.checklist) ? body.checklist : [],
        parts: Array.isArray(body.parts) ? body.parts : [],
      });

      const [enriched] = await enrichWorkOrders(org_id, [created.toObject()]);
      if (technicianId && technicianId !== userId) {
        const facility = String(machine.client?.name || "").trim()
        void notifyTechnicalService({
          org_id,
          type: "assignedDuty",
          actorId: userId,
          userIds: [technicianId],
          title: "Assigned duty",
          message: [
            `${enriched.woNumber || "A work order"} was assigned to you`,
            enriched.serviceType ? `· ${enriched.serviceType}` : "",
            facility ? `at ${facility}` : "",
          ]
            .filter(Boolean)
            .join(" "),
          related_entity_type: "work_order",
          related_entity_id: String(created._id),
        }).catch(() => undefined)
      }
      return res.status(201).json({ success: true, data: enriched });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to create work order",
      });
    }
  }

  static async updateWorkOrder(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      const id = String(req.params.id || "").trim();
      const allowed = [
        "machineId",
        "type",
        "status",
        "priority",
        "serviceType",
        "scheduledDate",
        "startedAt",
        "completedDate",
        "technician",
        "technicianId",
        "cost",
        "costLines",
        "notes",
        "requestId",
        "planId",
        "downtimeMinutes",
        "machineOkay",
        "failureCode",
        "causeCode",
        "checklist",
        "parts",
        "attachments",
        "helpers",
      ];
      const update: Record<string, unknown> = {};
      for (const key of allowed) {
        if (req.body?.[key] === undefined) continue;
        if (key === "scheduledDate" || key === "startedAt" || key === "completedDate") {
          update[key] = req.body[key] === null ? null : normalizeDate(req.body[key]);
        } else if (key === "cost" || key === "downtimeMinutes") {
          update[key] = Number(req.body[key] || 0);
        } else if (key === "machineOkay") {
          const flag = parseBooleanFlag(req.body[key]);
          if (flag !== undefined) update.machineOkay = flag;
        } else if (key === "costLines") {
          const lines = normalizeCostLines(req.body[key]);
          if (lines.length) {
            update.costLines = lines;
            if (req.body.cost === undefined) {
              update.cost = lines.reduce((sum, line) => sum + line.amount, 0);
            }
          }
        } else {
          update[key] = req.body[key];
        }
      }
      if (update.completedDate && !update.status) update.status = "completed";
      if (update.startedAt && !update.status && !update.completedDate) {
        update.status = "in_progress";
      }
      if (Object.keys(update).length === 0) {
        return res.status(400).json({ success: false, message: "No updates provided" });
      }

      const existing = await MachineService.findOne({ _id: id, org_id }).lean();
      if (!existing) {
        return res.status(404).json({ success: false, message: "Work order not found" });
      }
      const alreadyDone = String(existing.status || "") === "completed" || Boolean(existing.completedDate);
      if (alreadyDone && existing.completedDate) {
        const age = Date.now() - new Date(existing.completedDate).getTime();
        if (age > 24 * 60 * 60 * 1000) {
          return res.status(400).json({
            success: false,
            message: "This job can only be edited within 24 hours of completion",
          });
        }
      }

      const updated = await MachineService.findOneAndUpdate(
        { _id: id, org_id },
        { $set: update },
        { new: true },
      ).lean();
      if (!updated) {
        return res.status(404).json({ success: false, message: "Work order not found" });
      }
      const numbered = await ensureWoNumber(org_id, updated);
      if (numbered.machineId) {
        const openServices = await MachineService.find({
          org_id,
          machineId: numbered.machineId,
          status: { $nin: ["completed", "cancelled"] },
        })
          .sort({ scheduledDate: 1 })
          .lean();
        const next = openServices.find((row) => row.scheduledDate);
        await InstalledMachine.findOneAndUpdate(
          { _id: numbered.machineId, org_id },
          { $set: { nextServiceDate: next?.scheduledDate || null } },
        );
      }
      const [enriched] = await enrichWorkOrders(org_id, [numbered]);
      const prevTech = String(existing.technicianId || "")
      const nextTech = String(enriched.technicianId || "")
      if (nextTech && nextTech !== prevTech) {
        void notifyTechnicalService({
          org_id,
          type: "assignedDuty",
          actorId: String(req.user?.userId || ""),
          userIds: [nextTech],
          title: "Assigned duty",
          message: `${enriched.woNumber || "A work order"} was assigned to you${enriched.serviceType ? ` · ${enriched.serviceType}` : ""}`,
          related_entity_type: "work_order",
          related_entity_id: String(enriched._id),
        }).catch(() => undefined)
      } else if (String(enriched.status || "") === "in_progress" && String(existing.status || "") !== "in_progress") {
        void notifyTechnicalService({
          org_id,
          type: "jobUpdates",
          actorId: String(req.user?.userId || ""),
          userIds: [],
          title: "Job started",
          message: `${enriched.woNumber || "A job"} is now in progress${enriched.serviceType ? ` · ${enriched.serviceType}` : ""}`,
          related_entity_type: "work_order",
          related_entity_id: String(enriched._id),
        }).catch(() => undefined)
      }
      return res.status(200).json({ success: true, data: enriched });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to update work order",
      });
    }
  }

  static async startWorkOrder(req: AuthenticatedRequest, res: Response) {
    const me = req.user?.userId
      ? await User.findById(req.user.userId).select("firstName lastName email").lean()
      : null
    req.body = {
      ...(req.body || {}),
      startedAt: new Date().toISOString(),
      status: "in_progress",
      technicianId: req.body?.technicianId || req.user?.userId,
      technician: req.body?.technician || displayName(me as any) || undefined,
    };
    return EngineeringController.updateWorkOrder(req, res);
  }

  static async completeWorkOrder(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = String(req.user?.userId || "");
      if (!org_id || !userId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }

      const id = String(req.params.id || "").trim();
      const wo = await MachineService.findOne({ _id: id, org_id });
      if (!wo) {
        return res.status(404).json({ success: false, message: "Work order not found" });
      }

      const body = req.body || {};
      const file = (req as AuthenticatedRequest & { file?: Express.Multer.File }).file;
      const photoUrl = await saveJobCardPhotoWebp(file);

      if (isInstallationWorkOrder(wo)) {
        const serialNumber = String(body.serialNumber || "").trim();
        const attendant = String(body.attendant || "").trim();
        const attendantRole = String(body.attendantRole || "Attendant").trim() || "Attendant";
        const attendantNumber = String(body.attendantNumber || "").trim();
        if (!serialNumber) {
          return res.status(400).json({
            success: false,
            message: "Machine serial number is required to complete the installation",
          });
        }
        if (!attendant) {
          return res.status(400).json({
            success: false,
            message: "Person left in charge of the machine is required",
          });
        }

        const machine = await InstalledMachine.findOne({ _id: wo.machineId, org_id });
        if (!machine) {
          return res.status(404).json({ success: false, message: "Installed machine not found" });
        }
        if (!photoUrl && !machine.photoUrl && !(wo.attachments || []).length) {
          return res.status(400).json({
            success: false,
            message: "Upload a photo of the job card after the machine is done",
          });
        }

        const machineOkay = parseBooleanFlag(body.machineOkay);
        if (machineOkay === undefined) {
          return res.status(400).json({
            success: false,
            message: "Select whether the machine is okay after installation",
          });
        }

        machine.serialNumber = serialNumber;
        machine.attendant = attendant;
        machine.attendantRole = attendantRole;
        machine.attendantNumber = attendantNumber || undefined;
        if (photoUrl) machine.photoUrl = photoUrl;
        machine.status = machineOkay ? "active" : "maintenance";
        await machine.save();
        wo.machineOkay = machineOkay;

        try {
          await upsertMachineContact(org_id, userId, machine, {
            name: attendant,
            role: attendantRole,
            phone: attendantNumber,
          });
        } catch (error) {
          console.error("Failed to save person-in-charge as client contact", error);
        }

        const defaultChecks = [
          "Record machine serial number",
          "Record person left in charge of the machine",
          "Photograph and upload the job card",
          machineOkay ? "Machine okay after installation" : "Machine needs attention after installation",
        ];
        const existing = Array.isArray(wo.checklist) ? wo.checklist : [];
        const byItem = new Map(existing.map((row) => [String(row.item || "").toLowerCase(), row]));
        wo.checklist = defaultChecks.map((item) => ({
          item,
          done: true,
          note: byItem.get(item.toLowerCase())?.note || "",
        }));
      }

      if (!isInstallationWorkOrder(wo) && !photoUrl && !(wo.attachments || []).length) {
        return res.status(400).json({
          success: false,
          message: "Upload the job card after the machine is done to complete this job",
        });
      }

      if (photoUrl) {
        wo.attachments = Array.from(new Set([...(wo.attachments || []), photoUrl]));
      }
      if (!wo.startedAt) wo.startedAt = new Date();
      wo.completedDate = new Date();
      wo.status = "completed";
      if (body.notes != null) wo.notes = String(body.notes);
      const costLines = body.costLines !== undefined ? normalizeCostLines(body.costLines) : undefined;
      if (costLines && costLines.length) {
        wo.costLines = costLines as any;
        wo.cost = costLines.reduce((sum, line) => sum + line.amount, 0);
      } else if (body.cost != null && body.cost !== "" && Number(body.cost) > 0) {
        wo.cost = Number(body.cost || 0);
      }
      if (!isInstallationWorkOrder(wo) && body.downtimeMinutes != null && body.downtimeMinutes !== "") {
        wo.downtimeMinutes = Number(body.downtimeMinutes || 0);
      }
      const parsedChecklist = parseMaybeJson(body.checklist);
      if (wo.type !== "installation" && Array.isArray(parsedChecklist)) {
        wo.checklist = parsedChecklist as any;
      }
      if (!wo.technicianId) wo.technicianId = userId;
      await wo.save();

      const numbered = await ensureWoNumber(org_id, wo.toObject());
      const [enriched] = await enrichWorkOrders(org_id, [numbered]);
      void notifyTechnicalService({
        org_id,
        type: "jobUpdates",
        actorId: userId,
        userIds: [],
        title: "Job completed",
        message: `${enriched.woNumber || "A job"} was completed${enriched.serviceType ? ` · ${enriched.serviceType}` : ""}`,
        related_entity_type: "work_order",
        related_entity_id: String(enriched._id),
      }).catch(() => undefined)
      return res.status(200).json({ success: true, data: enriched });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to complete work order",
      });
    }
  }

  static async listRequests(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id || req.org_id;
      const userId = String(req.user?.userId || "");
      if (!org_id) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      const filter: Record<string, any> = {
        org_id,
        status: { $nin: ["Closed", "Dismissed", "Resolved"] },
      };
      const mine = String(req.query.filter || "mine");
      const lead = isTechnicalServiceLead(req.user?.role);
      if (mine === "all" || (lead && mine !== "mine")) {
        // Lead sees every open request so they can assign engineers.
      } else {
        filter.$or = [
          { assignedTechnician_id: userId },
          { createdBy: userId },
        ];
      }
      const tickets = await Ticket.find(filter).sort({ createdAt: -1 }).lean();
      const machineIds = tickets
        .map((row: any) => String(row.machine_id || ""))
        .filter((id) => /^[0-9a-fA-F]{24}$/.test(id));
      const machines = machineIds.length
        ? await InstalledMachine.find({ org_id, _id: { $in: machineIds } })
            .select("productName serialNumber client assetTag")
            .lean()
        : [];
      const machineMap = new Map(machines.map((row: any) => [String(row._id), row]));
      const data = tickets.map((ticket: any) => ({
        ...ticket,
        machine: machineMap.get(String(ticket.machine_id)) || ticket.machine_id || null,
      }));
      return res.status(200).json({ success: true, data });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to list requests",
      });
    }
  }

  static async convertRequestToWorkOrder(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id || req.org_id;
      const userId = String(req.user?.userId || "");
      if (!org_id || !userId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      const id = String(req.params.id || "").trim();
      const ticket = await Ticket.findOne({ _id: id, org_id });
      if (!ticket) {
        return res.status(404).json({ success: false, message: "Request not found" });
      }
      if (ticket.serviceId) {
        const existing = await MachineService.findOne({
          _id: ticket.serviceId,
          org_id,
        }).lean();
        if (existing) {
          const [enriched] = await enrichWorkOrders(org_id, [existing]);
          return res.status(200).json({ success: true, data: enriched, alreadyLinked: true });
        }
      }
      const machineId = String(req.body?.machineId || ticket.machine_id || "").trim();
      if (!machineId) {
        return res.status(400).json({
          success: false,
          message: "This request has no machine. Choose an asset first.",
        });
      }
      if (!isTechnicalServiceLead(req.user?.role)) {
        return res.status(403).json({
          success: false,
          message: "Only the technical service lead can assign this job",
        });
      }
      const technicianId = String(req.body?.technicianId || "").trim();
      if (!technicianId) {
        return res.status(400).json({ success: false, message: "Choose an engineer to assign" });
      }
      const technician = await User.findOne({
        _id: technicianId,
        org_id,
        role: technicalServiceRoleQuery,
      })
        .select("firstName lastName email")
        .lean();
      if (!technician) {
        return res.status(400).json({ success: false, message: "That engineer was not found" });
      }
      const woNumber = await nextWoNumber(org_id);
      const created = await MachineService.create({
        org_id,
        machineId,
        woNumber,
        type: "corrective",
        status: "assigned",
        priority: req.body?.priority || "high",
        serviceType: String(ticket.title || "Corrective service").trim(),
        scheduledDate: normalizeDate(req.body?.scheduledDate) || ticket.scheduledDate || new Date(),
        technician: displayName(technician),
        technicianId,
        notes: String(ticket.description || "").trim(),
        requestId: String(ticket._id),
      });

      ticket.serviceId = String(created._id);
      ticket.assignedTechnician_id = technicianId;
      ticket.status = "Scheduled";
      await ticket.save();

      const [enriched] = await enrichWorkOrders(org_id, [created.toObject()]);
      void notifyTechnicalService({
        org_id,
        type: "assignedDuty",
        actorId: userId,
        userIds: [technicianId],
        title: "Assigned duty",
        message: `${enriched.woNumber || "A work order"} was assigned to you · ${ticket.title || "Service request"}`,
        related_entity_type: "work_order",
        related_entity_id: String(created._id),
      }).catch(() => undefined)
      return res.status(201).json({ success: true, data: enriched });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to convert request",
      });
    }
  }

  static async assignRequest(req: AuthenticatedRequest, res: Response) {
    return EngineeringController.convertRequestToWorkOrder(req, res);
  }

  static async listEngineers(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id) return res.status(401).json({ success: false, message: "Unauthorized" });
      const rows = await User.find({
        org_id,
        role: technicalServiceRoleQuery,
        status: { $ne: "inactive" },
      })
        .select("firstName lastName email role")
        .sort({ firstName: 1, lastName: 1 })
        .lean();
      return res.status(200).json({
        success: true,
        data: rows.map((user: any) => ({
          _id: String(user._id),
          name: displayName(user) || user.email,
          email: user.email,
          role: user.role,
        })),
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to list engineers",
      });
    }
  }

  static async teamOverview(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = String(req.user?.userId || "");
      if (!org_id || !userId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      if (!isTechnicalServiceLead(req.user?.role)) {
        return res.status(403).json({
          success: false,
          message: "Only the technical service lead can view the team",
        });
      }

      const today = startOfDay();
      const monthStart = startOfDay(new Date(today.getFullYear(), today.getMonth(), 1));
      const [engineers, orders, tickets, leaves] = await Promise.all([
        User.find({ org_id, role: technicalServiceRoleQuery, status: { $ne: "inactive" } })
          .select("firstName lastName email role")
          .sort({ firstName: 1, lastName: 1 })
          .lean(),
        MachineService.find({ org_id }).sort({ updatedAt: -1 }).limit(1500).lean(),
        Ticket.find({
          org_id,
          status: { $nin: ["Closed", "Dismissed", "Resolved"] },
        })
          .select("assignedTechnician_id")
          .lean(),
        LeaveRequest.find({
          org_id,
          status: { $in: ["pending", "approved"] },
          endDate: { $gte: monthStart },
        })
          .sort({ startDate: 1 })
          .lean(),
      ]);

      const shaped = orders.map((row) => ({ ...row, status: deriveWorkOrderStatus(row) }));
      const engineerIds = new Set(engineers.map((user: any) => String(user._id)));
      const people = engineers.map((user: any) => {
        const id = String(user._id);
        const jobs = shaped.filter((row) => String(row.technicianId || "") === id);
        const openJobs = jobs.filter((row) => isOpenWorkOrderStatus(row.status));
        const current = openJobs[0];
        const offs = leaves.filter((row: any) => String(row.user_id) === id);
        const onLeave = offs.find(
          (row: any) =>
            row.status === "approved" &&
            new Date(row.startDate) <= endOfDay() &&
            new Date(row.endDate) >= today,
        );
        return {
          _id: id,
          name: displayName(user) || user.email,
          email: user.email,
          role: user.role,
          openJobs: openJobs.length,
          completed: jobs.filter((row) => row.status === "completed").length,
          currentJob: current
            ? {
                _id: String(current._id),
                title: cleanActivityLabel(current),
                status: current.status,
              }
            : null,
          onLeave: onLeave
            ? {
                type: onLeave.type,
                startDate: onLeave.startDate,
                endDate: onLeave.endDate,
              }
            : null,
        };
      });

      const offs = leaves
        .filter((row: any) => engineerIds.has(String(row.user_id)))
        .map((row: any) => ({
          _id: String(row._id),
          engineerId: String(row.user_id),
          engineerName: people.find((person) => person._id === String(row.user_id))?.name || "Engineer",
          type: row.type,
          status: row.status,
          startDate: row.startDate,
          endDate: row.endDate,
          reason: row.reason,
        }));

      return res.status(200).json({
        success: true,
        data: {
          engineers: people,
          offs,
          unassignedRequests: tickets.filter((ticket: any) => !String(ticket.assignedTechnician_id || "").trim()).length,
          teamOpen: people.reduce((sum, person) => sum + person.openJobs, 0),
          onLeaveToday: people.filter((person) => person.onLeave).length,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to load team",
      });
    }
  }

  static async assetHistory(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      const id = String(req.params.id || "").trim();
      const [asset, orders, tickets, calibrations, contracts] = await Promise.all([
        InstalledMachine.findOne({ _id: id, org_id }).lean(),
        MachineService.find({ org_id, machineId: id }).sort({ createdAt: -1 }).lean(),
        Ticket.find({ org_id, machine_id: id }).sort({ createdAt: -1 }).lean(),
        CalibrationRecord.find({ org_id, assetId: id }).sort({ performedAt: -1 }).lean(),
        VendorContract.find({ org_id, assetIds: id }).sort({ endDate: -1 }).lean(),
      ]);
      if (!asset) {
        return res.status(404).json({ success: false, message: "Asset not found" });
      }
      return res.status(200).json({
        success: true,
        data: { asset, workOrders: orders, tickets, calibrations, contracts },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to load asset history",
      });
    }
  }

  static async myActivity(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = String(req.user?.userId || "");
      if (!org_id || !userId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }

      const now = new Date();
      const from = req.query.from
        ? startOfDay(new Date(String(req.query.from)))
        : startOfDay(new Date(now.getFullYear(), now.getMonth(), 1));
      const to = req.query.to
        ? endOfDay(new Date(String(req.query.to)))
        : endOfDay(new Date(now.getFullYear(), now.getMonth() + 1, 0));

      const requestedEngineer = String(req.query.engineerId || "").trim();
      const lead = isTechnicalServiceLead(req.user?.role);
      const [orders, tickets, me, team, loggedRows] = await Promise.all([
        MachineService.find({ org_id }).sort({ updatedAt: -1 }).limit(1500).lean(),
        Ticket.find({ org_id }).sort({ updatedAt: -1 }).limit(800).lean(),
        User.findById(userId).select("firstName lastName email").lean(),
        User.find({ org_id, role: technicalServiceRoleQuery })
          .select("firstName lastName email role")
          .lean(),
        EngineerLoggedActivity.find({ org_id, date: { $gte: from, $lte: to } })
          .sort({ date: -1 })
          .lean(),
      ]);

      const aliases = userAliases(me, userId);
      const nameById = new Map(
        team.map((user: any) => [String(user._id), displayName(user) || user.email || "Engineer"]),
      );
      let subjectIds: Set<string> | null = new Set([userId]);
      let subjectName = displayName(me) || me?.email || "Engineer";
      if (lead && (requestedEngineer === "all" || requestedEngineer === "*")) {
        subjectIds = null;
        subjectName = "All engineers";
      } else if (lead && requestedEngineer && requestedEngineer !== userId) {
        subjectIds = new Set([requestedEngineer]);
        subjectName = nameById.get(requestedEngineer) || "Engineer";
      }
      const matchesSubject = (row: { technicianId?: string | null; technician?: string | null }) => {
        if (!subjectIds) {
          const techId = String(row.technicianId || "").trim();
          return techId ? nameById.has(techId) : Boolean(String(row.technician || "").trim());
        }
        if (subjectIds.has(userId) && subjectIds.size === 1) {
          return assignedToUser(row, userId, aliases);
        }
        const techId = String(row.technicianId || "").trim();
        return techId ? subjectIds.has(techId) : false;
      };
      const inPeriod = (value?: Date | string | null) => {
        if (!value) return false;
        const date = new Date(value);
        return !Number.isNaN(date.getTime()) && date >= from && date <= to;
      };
      const activityDate = (row: any) =>
        row.completedDate || row.startedAt || row.scheduledDate || row.resolvedDate || row.createdAt;

      const mineOrders = orders
        .map((row) => ({ ...row, status: deriveWorkOrderStatus(row) }))
        .filter((row) => matchesSubject(row))
        .filter((row) =>
          [row.completedDate, row.startedAt, row.scheduledDate, row.createdAt, row.updatedAt].some((value) =>
            inPeriod(value),
          ),
        );
      const enriched = await enrichWorkOrders(org_id, mineOrders);
      const woRequestIds = new Set(
        enriched.map((row: any) => String(row.requestId || "")).filter(Boolean),
      );

      const assignedTicket = (ticket: any) => {
        const assigned = String(ticket.assignedTechnician_id || "").trim();
        if (!subjectIds) return assigned ? nameById.has(assigned) : false;
        if (subjectIds.has(userId) && subjectIds.size === 1) {
          return assigned === userId || aliases.has(assigned.toLowerCase());
        }
        return assigned ? subjectIds.has(assigned) : false;
      };
      const mineTickets = tickets
        .filter(assignedTicket)
        .filter((ticket: any) => !woRequestIds.has(String(ticket._id)))
        .filter((ticket: any) =>
          [ticket.resolvedDate, ticket.scheduledDate, ticket.createdAt, ticket.updatedAt].some((value) =>
            inPeriod(value),
          ),
        );

      const ticketMachineIds = Array.from(
        new Set(mineTickets.map((ticket: any) => String(ticket.machine_id || "")).filter(Boolean)),
      );
      const ticketMachines = ticketMachineIds.length
        ? await InstalledMachine.find({ org_id, _id: { $in: ticketMachineIds } })
            .select(
              "productName serialNumber client installationLocation manufacturer model warrantyUntil nextServiceDate",
            )
            .lean()
        : [];
      const ticketMachineMap = new Map(
        ticketMachines.map((row: any) => [String(row._id), row]),
      );

      const activities = [
        ...enriched.map((row: any) => ({
          id: String(row._id),
          kind: "work_order",
          date: activityDate(row),
          woNumber: row.woNumber || "",
          job: cleanActivityLabel(row),
          type: row.type || "service",
          status: row.status,
          notes: row.notes || "",
          machineOkay: row.machineOkay,
          failureCode: row.failureCode || "",
          causeCode: row.causeCode || "",
          engineerName: nameById.get(String(row.technicianId || "")) || row.technician || subjectName,
          machine: row.machine?.productName || "",
          serialNumber: row.machine?.serialNumber || "",
          manufacturer: row.machine?.manufacturer || "",
          model: row.machine?.model || "",
          warrantyUntil: row.machine?.warrantyUntil || null,
          nextServiceDate: row.machine?.nextServiceDate || null,
          facility: row.machine?.client?.name || "",
          location: row.machine?.client?.location || row.machine?.installationLocation || "",
        })),
        ...mineTickets.map((ticket: any) => {
          const machine = ticketMachineMap.get(String(ticket.machine_id || "")) || null;
          return {
            id: String(ticket._id),
            kind: "request",
            date: activityDate(ticket),
            woNumber: "",
            job: cleanActivityLabel({ kind: "request", title: ticket.title }),
            type: "request",
            status: ticket.status,
            notes: ticket.resolutionNote || ticket.description || "",
            machineOkay: null,
            failureCode: "",
            causeCode: "",
            engineerName: nameById.get(String(ticket.assignedTechnician_id || "")) || subjectName,
            machine: machine?.productName || "",
            serialNumber: machine?.serialNumber || "",
            manufacturer: machine?.manufacturer || "",
            model: machine?.model || "",
            warrantyUntil: machine?.warrantyUntil || null,
            nextServiceDate: machine?.nextServiceDate || null,
            facility: machine?.client?.name || "",
            location: machine?.client?.location || machine?.installationLocation || "",
          };
        }),
        ...loggedRows
          .filter((row: any) => {
            const engineerId = String(row.engineerId || "");
            if (!subjectIds) return nameById.has(engineerId) || Boolean(engineerId);
            return subjectIds.has(engineerId);
          })
          .map((row: any) => ({
            id: String(row._id),
            kind: "logged",
            date: row.date,
            woNumber: "",
            job: loggedActivityLabel(row),
            type: row.type || "other",
            status: "completed",
            notes: [
              Number(row.hours || 0) > 0 ? `${row.hours} hr${Number(row.hours) === 1 ? "" : "s"}` : "",
              row.notes || "",
            ]
              .filter(Boolean)
              .join(" · "),
            machineOkay: null,
            failureCode: "",
            causeCode: "",
            engineerName: nameById.get(String(row.engineerId || "")) || row.engineerName || subjectName,
            machine: "",
            serialNumber: "",
            facility: "",
            location: "",
          })),
      ].sort(
        (a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime(),
      );

      const facilities = Array.from(
        new Set(activities.map((row) => String(row.facility || "").trim()).filter(Boolean)),
      );
      const completed = activities.filter(
        (row) => String(row.status || "").toLowerCase() === "completed",
      ).length;
      const open = activities.filter((row) => {
        const status = String(row.status || "").toLowerCase();
        return status && !["completed", "cancelled", "closed", "resolved", "dismissed"].includes(status);
      }).length;

      return res.status(200).json({
        success: true,
        data: {
          engineer: {
            name: subjectName,
            email: me?.email || "",
            id: subjectIds && subjectIds.size === 1 ? Array.from(subjectIds)[0] : "all",
          },
          engineers: lead
            ? team.map((user: any) => ({
                _id: String(user._id),
                name: displayName(user) || user.email,
                role: user.role,
              }))
            : [],
          from,
          to,
          stats: {
            assigned: activities.length,
            completed,
            open,
            facilities: facilities.length,
          },
          activities,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to load engineer activity",
      });
    }
  }

  static async listPlans(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id) return res.status(401).json({ success: false, message: "Unauthorized" });
      const query: Record<string, any> = { org_id };
      if (req.query.assetId) query.assetId = String(req.query.assetId);
      const data = await MaintenancePlan.find(query).sort({ nextDueAt: 1 }).lean();
      return res.status(200).json({ success: true, data });
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message });
    }
  }

  static async createPlan(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id) return res.status(401).json({ success: false, message: "Unauthorized" });
      const { assetId, name, type, intervalDays, nextDueAt } = req.body || {};
      if (!assetId || !name) {
        return res.status(400).json({ success: false, message: "assetId and name are required" });
      }
      const plan = await MaintenancePlan.create({
        org_id,
        assetId: String(assetId),
        name: String(name).trim(),
        type: type || "preventive",
        intervalDays: Number(intervalDays || 90),
        nextDueAt: normalizeDate(nextDueAt) || new Date(),
        leadTimeDays: Number(req.body?.leadTimeDays || 7),
        defaultChecklist: Array.isArray(req.body?.defaultChecklist)
          ? req.body.defaultChecklist
          : [],
        notes: req.body?.notes,
        createdBy: req.user?.userId,
      });
      return res.status(201).json({ success: true, data: plan });
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message });
    }
  }

  static async updatePlan(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id) return res.status(401).json({ success: false, message: "Unauthorized" });
      const updated = await MaintenancePlan.findOneAndUpdate(
        { _id: req.params.id, org_id },
        { $set: req.body || {} },
        { new: true },
      ).lean();
      if (!updated) return res.status(404).json({ success: false, message: "Plan not found" });
      return res.status(200).json({ success: true, data: updated });
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message });
    }
  }

  static async listCalibration(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id) return res.status(401).json({ success: false, message: "Unauthorized" });
      const query: Record<string, any> = { org_id };
      if (req.query.assetId) query.assetId = String(req.query.assetId);
      const data = await CalibrationRecord.find(query).sort({ performedAt: -1 }).lean();
      return res.status(200).json({ success: true, data });
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message });
    }
  }

  static async createCalibration(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id) return res.status(401).json({ success: false, message: "Unauthorized" });
      const { assetId, performedAt, result } = req.body || {};
      if (!assetId || !performedAt) {
        return res.status(400).json({ success: false, message: "assetId and performedAt are required" });
      }
      const record = await CalibrationRecord.create({
        org_id,
        assetId: String(assetId),
        woId: req.body?.woId,
        performedAt: normalizeDate(performedAt),
        dueNext: normalizeDate(req.body?.dueNext),
        result: result || "pass",
        certificateUrl: req.body?.certificateUrl,
        certificateName: req.body?.certificateName,
        vendorName: req.body?.vendorName,
        standard: req.body?.standard,
        notes: req.body?.notes,
        createdBy: req.user?.userId,
      });
      return res.status(201).json({ success: true, data: record });
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message });
    }
  }

  static async listContracts(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id) return res.status(401).json({ success: false, message: "Unauthorized" });
      const query: Record<string, any> = { org_id };
      if (req.query.assetId) query.assetIds = String(req.query.assetId);
      const data = await VendorContract.find(query).sort({ endDate: 1 }).lean();
      return res.status(200).json({ success: true, data });
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message });
    }
  }

  static async createContract(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id) return res.status(401).json({ success: false, message: "Unauthorized" });
      if (!req.body?.vendorName) {
        return res.status(400).json({ success: false, message: "vendorName is required" });
      }
      const contract = await VendorContract.create({
        org_id,
        vendorName: String(req.body.vendorName).trim(),
        vendorId: req.body.vendorId,
        assetIds: Array.isArray(req.body.assetIds) ? req.body.assetIds : [],
        category: req.body.category,
        type: req.body.type || "amc",
        startDate: normalizeDate(req.body.startDate),
        endDate: normalizeDate(req.body.endDate),
        slaHours: req.body.slaHours != null ? Number(req.body.slaHours) : undefined,
        visitsIncluded: req.body.visitsIncluded != null ? Number(req.body.visitsIncluded) : undefined,
        documentUrl: req.body.documentUrl,
        documentName: req.body.documentName,
        cost: req.body.cost != null ? Number(req.body.cost) : 0,
        notes: req.body.notes,
        createdBy: req.user?.userId,
      });
      return res.status(201).json({ success: true, data: contract });
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message });
    }
  }

  static async adminReport(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      await ensureInstallationWorkOrders(org_id);

      const from = req.query.from ? new Date(String(req.query.from)) : startOfDay(new Date(new Date().getFullYear(), new Date().getMonth(), 1));
      const to = req.query.to ? new Date(String(req.query.to)) : endOfDay();
      const engineerId = String(req.query.engineerId || "").trim();

      const [orders, pendingMachines, expenses, engineers] = await Promise.all([
        MachineService.find({ org_id }).sort({ updatedAt: -1 }).limit(800).lean(),
        InstalledMachine.find({ org_id, status: "installation_pending" })
          .select(
            "productName serialNumber client status installationDate installationLocation installedBy technicianId manufacturer model warrantyUntil nextServiceDate",
          )
          .sort({ installationDate: 1 })
          .lean(),
        StockExpenseClaim.find({ org_id, source: "engineer" })
          .sort({ createdAt: -1 })
          .limit(500)
          .lean(),
        User.find({ org_id, role: technicalServiceRoleQuery })
          .select("firstName lastName email")
          .lean(),
      ]);

      const shaped = orders.map((row) => ({ ...row, status: deriveWorkOrderStatus(row) }));
      const inPeriod = (date?: Date | string | null) => {
        if (!date) return false;
        const value = new Date(date);
        return value >= from && value <= to;
      };
      const matchesEngineer = (row: any) => {
        if (!engineerId) return true;
        return String(row.technicianId || "") === engineerId;
      };

      const open = shaped.filter((row) => isOpenWorkOrderStatus(row.status) && matchesEngineer(row));
      const completed = shaped.filter(
        (row) => row.status === "completed" && inPeriod(row.completedDate) && matchesEngineer(row),
      );
      const overdue = open.filter(
        (row) => row.scheduledDate && new Date(row.scheduledDate) < startOfDay(),
      );
      const installationsDone = completed.filter((row) => row.type === "installation");
      const jobCost = completed.reduce((sum, row) => sum + Number(row.cost || 0), 0);

      const engineerMap = new Map(
        engineers.map((user: any) => [
          String(user._id),
          {
            _id: String(user._id),
            name: displayName(user) || user.email,
            email: user.email,
            open: 0,
            completed: 0,
            inProgress: 0,
            installations: 0,
            cost: 0,
            expenseTotal: 0,
          },
        ]),
      );
      for (const row of shaped) {
        const id = String(row.technicianId || "").trim();
        if (!id) continue;
        if (!engineerMap.has(id)) {
          engineerMap.set(id, {
            _id: id,
            name: String(row.technician || "Engineer"),
            email: "",
            open: 0,
            completed: 0,
            inProgress: 0,
            installations: 0,
            cost: 0,
            expenseTotal: 0,
          });
        }
        const bucket = engineerMap.get(id)!;
        if (isOpenWorkOrderStatus(row.status)) bucket.open += 1;
        if (row.status === "in_progress") bucket.inProgress += 1;
        if (row.status === "completed" && inPeriod(row.completedDate)) {
          bucket.completed += 1;
          bucket.cost += Number(row.cost || 0);
          if (row.type === "installation") bucket.installations += 1;
        }
      }

      const periodExpenses = expenses.filter((row) => {
        if (engineerId && String(row.employeeId) !== engineerId) return false;
        return inPeriod(row.submittedAt || row.createdAt);
      });
      for (const row of periodExpenses) {
        const id = String(row.employeeId || "").trim();
        if (!id) continue;
        if (!engineerMap.has(id)) {
          engineerMap.set(id, {
            _id: id,
            name: String(row.employeeName || "Engineer"),
            email: "",
            open: 0,
            completed: 0,
            inProgress: 0,
            installations: 0,
            cost: 0,
            expenseTotal: 0,
          });
        }
        engineerMap.get(id)!.expenseTotal += Number(row.totalAmount || 0);
      }

      const expenseTotal = periodExpenses.reduce((sum, row) => sum + Number(row.totalAmount || 0), 0);
      const expenseByStatus: Record<string, { status: string; amount: number; count: number }> = {};
      const expenseByPurpose: Record<string, { purpose: string; amount: number; count: number }> = {};
      for (const row of periodExpenses) {
        const status = String(row.status || "submitted") === "reimbursed" ? "paid" : String(row.status || "submitted");
        if (!expenseByStatus[status]) expenseByStatus[status] = { status, amount: 0, count: 0 };
        expenseByStatus[status].amount += Number(row.totalAmount || 0);
        expenseByStatus[status].count += 1;
        const purpose = String(row.purpose || "Unspecified").trim() || "Unspecified";
        if (!expenseByPurpose[purpose]) expenseByPurpose[purpose] = { purpose, amount: 0, count: 0 };
        expenseByPurpose[purpose].amount += Number(row.totalAmount || 0);
        expenseByPurpose[purpose].count += 1;
      }

      const activityLimit = Math.min(Math.max(Number(req.query.limit || 40) || 40, 5), 400);
      const liveSource = shaped.filter(
        (row) => row.status === "in_progress" && matchesEngineer(row),
      );
      const activitySource = engineerId ? shaped.filter(matchesEngineer) : shaped;
      const [activity, liveJobs] = await Promise.all([
        enrichWorkOrders(org_id, activitySource.slice(0, activityLimit)),
        enrichWorkOrders(org_id, liveSource.slice(0, 20)),
      ]);
      const pending = engineerId
        ? pendingMachines.filter((machine: any) => String(machine.technicianId || "") === engineerId)
        : pendingMachines;
      const engineerRows = Array.from(engineerMap.values()).sort(
        (a, b) => b.inProgress - a.inProgress || b.completed - a.completed || b.open - a.open,
      );

      return res.status(200).json({
        success: true,
        data: {
          period: { from: from.toISOString(), to: to.toISOString() },
          summary: {
            openJobs: open.length,
            inProgress: liveSource.length,
            completed: completed.length,
            overdue: overdue.length,
            installationsCompleted: installationsDone.length,
            pendingInstallations: pending.length,
            jobCost,
            expenses: expenseTotal,
            totalSpend: jobCost + expenseTotal,
          },
          finance: {
            jobCost,
            expenses: expenseTotal,
            totalSpend: jobCost + expenseTotal,
            byStatus: Object.values(expenseByStatus).sort((a, b) => b.amount - a.amount),
            byPurpose: Object.values(expenseByPurpose).sort((a, b) => b.amount - a.amount).slice(0, 12),
            byEngineer: engineerRows.map((row) => ({
              _id: row._id,
              name: row.name,
              jobCost: row.cost,
              expenses: row.expenseTotal,
              total: row.cost + row.expenseTotal,
            })),
          },
          engineers: engineerRows,
          liveJobs,
          activity,
          pendingInstallations: pending,
          expenses: periodExpenses.slice(0, 200),
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to load technical service report",
      });
    }
  }

  static async exportReport(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      const from = req.query.from
        ? new Date(String(req.query.from))
        : startOfDay(new Date(new Date().getFullYear(), new Date().getMonth(), 1));
      const to = req.query.to ? new Date(String(req.query.to)) : endOfDay();
      const engineerId = String(req.query.engineerId || "").trim();
      const inPeriod = (date?: Date | string | null) => {
        if (!date) return false;
        const value = new Date(date);
        return value >= from && value <= to;
      };
      const [orders, expenses, engineers, loggedRows] = await Promise.all([
        MachineService.find({ org_id }).sort({ updatedAt: -1 }).limit(1500).lean(),
        StockExpenseClaim.find({ org_id, source: "engineer" }).sort({ createdAt: -1 }).limit(500).lean(),
        User.find({ org_id, role: technicalServiceRoleQuery }).select("firstName lastName email").lean(),
        EngineerLoggedActivity.find({ org_id, date: { $gte: from, $lte: to } })
          .sort({ date: -1 })
          .lean(),
      ]);
      const nameById = new Map(
        engineers.map((user: any) => [String(user._id), displayName(user) || user.email]),
      );
      const jobs = orders.filter((row) => {
        if (engineerId && String(row.technicianId || "") !== engineerId) return false;
        return inPeriod(row.completedDate) || inPeriod(row.startedAt) || inPeriod(row.scheduledDate) || inPeriod(row.createdAt);
      });
      const enriched = await enrichWorkOrders(org_id, jobs.slice(0, 800));
      const claimRows = expenses.filter((row) => {
        if (engineerId && String(row.employeeId) !== engineerId) return false;
        return inPeriod(row.submittedAt || row.createdAt);
      });
      return res.status(200).json({
        success: true,
        data: {
          period: { from: from.toISOString(), to: to.toISOString() },
          engineerName: engineerId ? nameById.get(engineerId) || "Engineer" : "All engineers",
          jobs: enriched.map((row) => ({
            woNumber: row.woNumber || "",
            type: row.type || "",
            serviceType: row.serviceType || "",
            status: deriveWorkOrderStatus(row),
            engineer: row.technician || nameById.get(String(row.technicianId || "")) || "",
            machine: row.machine?.productName || "",
            client: row.machine?.client?.name || "",
            startedAt: row.startedAt || "",
            completedDate: row.completedDate || "",
            cost: Number(row.cost || 0),
            machineOkay: row.machineOkay,
          })),
          expenses: claimRows.map((row) => ({
            claimNumber: row.claimNumber,
            engineer: row.employeeName,
            purpose: row.purpose,
            amount: Number(row.totalAmount || 0),
            status: row.status === "reimbursed" ? "paid" : row.status,
            date: row.submittedAt || row.createdAt,
            woId: row.woId || "",
          })),
          otherActivities: loggedRows
            .filter((row: any) => !engineerId || String(row.engineerId) === engineerId)
            .map((row: any) => ({
              date: row.date,
              type: row.type,
              job: loggedActivityLabel(row),
              engineer: nameById.get(String(row.engineerId || "")) || row.engineerName || "",
              notes: row.notes || "",
              hours: Number(row.hours || 0),
            })),
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to export technical service report",
      });
    }
  }

  static async myExpenseClaims(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = String(req.user?.userId || "");
      if (!org_id || !userId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      const me = await User.findById(userId).select("_id email").lean();
      const employeeIds = Array.from(
        new Set([userId, me?._id ? String(me._id) : "", String(me?.email || "").trim()].filter(Boolean)),
      );
      const data = await StockExpenseClaim.find({
        org_id,
        employeeId: { $in: employeeIds },
      })
        .sort({ createdAt: -1 })
        .lean();
      return res.status(200).json({
        success: true,
        data: data.map((row) => ({
          ...row,
          status: row.status === "reimbursed" ? "paid" : row.status,
        })),
      });
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message });
    }
  }

  static async createMyExpenseClaim(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = String(req.user?.userId || "");
      if (!org_id || !userId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      const { items, purpose, receiptNote, woId, woNumber, lineKey } = req.body || {};
      if (!Array.isArray(items) || !items.length || !String(purpose || "").trim()) {
        return res.status(400).json({
          success: false,
          message: "Purpose and at least one expense line are required",
        });
      }
      const resolvedWoId = String(woId || "").trim();
      const resolvedWoNumber = String(woNumber || "").trim();
      const resolvedLineKey = String(lineKey || "all").trim() || "all";
      if (!resolvedWoId) {
        return res.status(400).json({ success: false, message: "Select the work order first" });
      }
      const existing = await StockExpenseClaim.find({
        org_id,
        employeeId: userId,
        status: { $ne: "rejected" },
        $or: [
          { woId: resolvedWoId },
          ...(resolvedWoNumber ? [{ woId: resolvedWoNumber }, { woNumber: resolvedWoNumber }] : []),
        ],
      })
        .select("lineKey woId woNumber")
        .lean();
      const alreadyClaimed = existing.some((row) => {
        const claimedLine = String(row.lineKey || "all");
        return claimedLine === "all" || resolvedLineKey === "all" || claimedLine === resolvedLineKey;
      });
      if (alreadyClaimed) {
        return res.status(409).json({
          success: false,
          message: "This expense was already claimed and cannot be filled again",
        });
      }
      const me = await User.findById(userId).select("firstName lastName email").lean();
      const employeeName = displayName(me) || String(req.user?.email || "Engineer");
      const lineItems = items.map((item: any) => ({
        description: String(item.description || "").trim(),
        amount: Number(item.amount || 0),
        category: item.category ? String(item.category) : undefined,
      }));
      const totalAmount = lineItems.reduce((sum: number, item: any) => sum + Number(item.amount || 0), 0);
      if (totalAmount <= 0) {
        return res.status(400).json({ success: false, message: "Claim amount must be greater than zero" });
      }
      const claim = await StockExpenseClaim.create({
        org_id,
        claimNumber: `CLM-${Date.now().toString().slice(-8)}`,
        employeeId: userId,
        employeeName,
        items: lineItems,
        totalAmount: Number(totalAmount.toFixed(2)),
        purpose: String(purpose).trim(),
        receiptNote: receiptNote ? String(receiptNote).trim() : undefined,
        status: "submitted",
        submittedAt: new Date(),
        source: "engineer",
        woId: resolvedWoId,
        woNumber: resolvedWoNumber || undefined,
        lineKey: resolvedLineKey,
      });
      void notifyTechnicalService({
        org_id,
        type: "expenseUpdates",
        actorId: userId,
        userIds: [],
        title: "Expense claim submitted",
        message: `${claim.employeeName} submitted ${claim.claimNumber} · ${claim.purpose} · ${Number(claim.totalAmount || 0).toLocaleString()}`,
        related_entity_type: "expense_claim",
        related_entity_id: String(claim._id),
      }).catch(() => undefined);
      return res.status(201).json({ success: true, data: claim });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to submit expense claim",
      });
    }
  }

  static async listToolRequests(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = String(req.user?.userId || "");
      if (!org_id || !userId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      const role = String(req.user?.role || "");
      const canSeeAll = ["company_admin", "admin", "hr", "super_admin", "manager"].includes(role);
      const query: Record<string, unknown> = { org_id };
      if (!canSeeAll) query.requesterId = userId;
      const data = await ToolRequest.find(query).sort({ createdAt: -1 }).lean();
      return res.status(200).json({ success: true, data });
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message || "Failed to list tool requests" });
    }
  }

  static async createToolRequest(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = String(req.user?.userId || "");
      if (!org_id || !userId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      const body = req.body || {};
      const itemName = String(body.itemName || "").trim();
      const reason = String(body.reason || "").trim();
      const quantity = Math.max(1, Number(body.quantity || 1) || 1);
      if (!itemName || !reason) {
        return res.status(400).json({ success: false, message: "Item and reason are required" });
      }
      const me = await User.findById(userId).select("firstName lastName email").lean();
      const data = await ToolRequest.create({
        org_id,
        requesterId: userId,
        requesterName: displayName(me as any) || String(body.requesterName || "Engineer"),
        itemName,
        category: ["equipment", "tools", "ppe", "parts", "vehicle", "other"].includes(String(body.category))
          ? body.category
          : "tools",
        quantity,
        reason,
        neededBy: body.neededBy ? new Date(body.neededBy) : undefined,
        status: "pending",
      });
      void notifyTechnicalService({
        org_id,
        type: "toolUpdates",
        actorId: userId,
        userIds: [],
        title: "Tool request",
        message: `${data.requesterName} requested ${itemName} (${quantity})`,
        related_entity_type: "tool_request",
        related_entity_id: String(data._id),
      }).catch(() => undefined)
      return res.status(201).json({ success: true, data });
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message || "Failed to request tool" });
    }
  }

  static async updateToolRequest(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = String(req.user?.userId || "");
      const role = String(req.user?.role || "");
      if (!org_id || !userId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      if (!["company_admin", "admin", "hr", "super_admin", "manager"].includes(role)) {
        return res.status(403).json({ success: false, message: "Only admins can review tool requests" });
      }
      const id = String(req.params.id || "").trim();
      const status = String(req.body?.status || "").trim();
      if (!["approved", "rejected", "issued", "pending"].includes(status)) {
        return res.status(400).json({ success: false, message: "Invalid status" });
      }
      const updated = await ToolRequest.findOneAndUpdate(
        { _id: id, org_id },
        {
          $set: {
            status,
            adminComment: String(req.body?.adminComment || "").trim() || undefined,
            reviewedBy: userId,
            reviewedAt: new Date(),
          },
        },
        { new: true },
      ).lean();
      if (!updated) {
        return res.status(404).json({ success: false, message: "Request not found" });
      }
      if (updated.requesterId) {
        void notifyTechnicalService({
          org_id,
          type: "toolUpdates",
          actorId: userId,
          userIds: [String(updated.requesterId)],
          title: `Tool request ${status}`,
          message: `${updated.itemName} was ${status}${updated.adminComment ? ` · ${updated.adminComment}` : ""}`,
          related_entity_type: "tool_request",
          related_entity_id: String(updated._id),
        }).catch(() => undefined)
      }
      return res.status(200).json({ success: true, data: updated });
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message || "Failed to update request" });
    }
  }

  static async listLoggedActivities(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = String(req.user?.userId || "");
      if (!org_id || !userId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      const lead = isTechnicalServiceLead(req.user?.role);
      const requestedEngineer = String(req.query.engineerId || "").trim();
      const query: Record<string, any> = { org_id };
      if (lead && (requestedEngineer === "all" || requestedEngineer === "*")) {
        // team-wide
      } else if (lead && requestedEngineer) {
        query.engineerId = requestedEngineer;
      } else {
        query.engineerId = userId;
      }
      const from = req.query.from ? startOfDay(new Date(String(req.query.from))) : null;
      const to = req.query.to ? endOfDay(new Date(String(req.query.to))) : null;
      if (from && !Number.isNaN(from.getTime())) {
        query.date = { ...(query.date || {}), $gte: from };
      }
      if (to && !Number.isNaN(to.getTime())) {
        query.date = { ...(query.date || {}), $lte: to };
      }
      const data = await EngineerLoggedActivity.find(query).sort({ date: -1, createdAt: -1 }).limit(400).lean();
      return res.status(200).json({ success: true, data });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to list activities",
      });
    }
  }

  static async createLoggedActivity(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = String(req.user?.userId || "");
      if (!org_id || !userId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      const body = req.body || {};
      const type = String(body.type || "").trim();
      if (!ENGINEER_LOGGED_ACTIVITY_TYPES.includes(type as any)) {
        return res.status(400).json({ success: false, message: "Choose a valid activity type" });
      }
      const title = String(body.title || "").trim();
      if (type === "other" && !title) {
        return res.status(400).json({ success: false, message: "Describe the other activity" });
      }
      const date = body.date ? parseDateInput(body.date) : startOfDay();
      if (!date) {
        return res.status(400).json({ success: false, message: "Enter a valid date" });
      }
      const hoursRaw = body.hours === "" || body.hours == null ? undefined : Number(body.hours);
      const hours =
        hoursRaw == null || Number.isNaN(hoursRaw) ? undefined : Math.min(24, Math.max(0, hoursRaw));
      const me = await User.findById(userId).select("firstName lastName first_name last_name email").lean();
      const data = await EngineerLoggedActivity.create({
        org_id,
        engineerId: userId,
        engineerName: displayName(me as any) || "Engineer",
        type,
        title: type === "other" ? title : "",
        notes: String(body.notes || "").trim(),
        hours,
        date,
      });
      return res.status(201).json({ success: true, data });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to save activity",
      });
    }
  }

  static async deleteLoggedActivity(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = String(req.user?.userId || "");
      if (!org_id || !userId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      const id = String(req.params.id || "").trim();
      const lead = isTechnicalServiceLead(req.user?.role);
      const query: Record<string, any> = { _id: id, org_id };
      if (!lead) query.engineerId = userId;
      const deleted = await EngineerLoggedActivity.findOneAndDelete(query).lean();
      if (!deleted) {
        return res.status(404).json({ success: false, message: "Activity not found" });
      }
      return res.status(200).json({ success: true, data: deleted });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to delete activity",
      });
    }
  }

  static async getNotificationSettings(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = String(req.user?.userId || "");
      if (!org_id || !userId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      const me = await User.findById(userId).select("engineerNotify role email").lean();
      if (!me) {
        return res.status(404).json({ success: false, message: "User not found" });
      }
      return res.status(200).json({
        success: true,
        data: {
          prefs: normalizeEngineerNotifyPrefs((me as any).engineerNotify),
          types: ENGINEER_NOTIFY_TYPES,
          leadAlwaysEmailed: isTechnicalServiceLead(me.role),
          email: me.email || "",
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to load settings",
      });
    }
  }

  static async saveNotificationSettings(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = String(req.user?.userId || "");
      if (!org_id || !userId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      const prefs = normalizeEngineerNotifyPrefs(req.body);
      const updated = await User.findOneAndUpdate(
        { _id: userId, org_id },
        { $set: { engineerNotify: prefs } },
        { new: true },
      )
        .select("engineerNotify role email")
        .lean();
      if (!updated) {
        return res.status(404).json({ success: false, message: "User not found" });
      }
      return res.status(200).json({
        success: true,
        data: {
          prefs: normalizeEngineerNotifyPrefs((updated as any).engineerNotify),
          leadAlwaysEmailed: isTechnicalServiceLead(updated.role),
          email: updated.email || "",
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to save settings",
      });
    }
  }
}
