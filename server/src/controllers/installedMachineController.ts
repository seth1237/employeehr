import type { Response } from "express";
import fs from "fs/promises";
import path from "path";
import type { AuthenticatedRequest } from "../middleware/auth";
import { InstalledMachine } from "../models/InstalledMachine";
import { CreditNote } from "../models/CreditNote";
import { StockInvoice } from "../models/StockInvoice";
import { StockProduct } from "../models/StockProduct";
import { StockClient } from "../models/StockClient";
import { MachineService } from "../models/MachineService";
import { nextWoNumber } from "../lib/workOrder";
import { isAdminRole } from "./stock/stockShared";

const CLIENT_KEY_EXPR = {
  $concat: [
    { $toLower: { $trim: { input: { $ifNull: ["$client.name", ""] } } } },
    "|",
    { $toLower: { $trim: { input: { $ifNull: ["$client.number", ""] } } } },
    "|",
    { $toLower: { $trim: { input: { $ifNull: ["$client.location", ""] } } } },
  ],
};

function clientKeyFromMachine(machine?: {
  client?: { name?: string; number?: string; location?: string };
}) {
  const name = String(machine?.client?.name || "").trim().toLowerCase();
  const number = String(machine?.client?.number || "").trim().toLowerCase();
  const location = String(machine?.client?.location || "").trim().toLowerCase();
  return `${name}|${number}|${location}`;
}

function parseCsvLine(line: string, delimiter: string = ","): string[] {
  const cells: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];

    if (char === '"') {
      if (inQuotes && line[index + 1] === '"') {
        current += '"';
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }

    if (char === delimiter && !inQuotes) {
      cells.push(current.trim());
      current = "";
      continue;
    }

    current += char;
  }

  cells.push(current.trim());
  return cells;
}

function parseCsv(content: string): Array<Record<string, string>> {
  const lines = content
    .split(/\r\n|\n|\r/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);

  if (lines.length < 1) return [];

  // Detect delimiter
  let delimiter = ",";
  if (!lines[0].includes(",") && lines[0].includes(";")) delimiter = ";";
  if (!lines[0].includes(",") && lines[0].includes("\t")) delimiter = "\t";
  if (!lines[0].includes(",") && !lines[0].includes(";") && !lines[0].includes("\t")) {
    // Fallback: Check if it's tab-separated but we didn't detect it clearly
    const commaCount = (lines[0].match(/,/g) || []).length;
    const tabCount = (lines[0].match(/\t/g) || []).length;
    if (tabCount > commaCount) delimiter = "\t";
  }

  const headers = parseCsvLine(lines[0], delimiter).map((header) => header.trim());

  return lines.slice(1).map((line) => {
    const values = parseCsvLine(line, delimiter);
    const row: Record<string, string> = {};
    headers.forEach((header, headerIndex) => {
      row[header] = values[headerIndex] ?? "";
    });
    return row;
  });
}

function cell(row: Record<string, string>, keys: string[]) {
  for (const key of keys) {
    if (row[key] !== undefined && String(row[key]).trim() !== "") {
      return String(row[key]).trim();
    }
  }
  // Case-insensitive / whitespace-tolerant header match
  const normalized = new Map(
    Object.entries(row).map(([header, value]) => [
      header.trim().toLowerCase().replace(/\s+/g, " "),
      value,
    ]),
  );
  for (const key of keys) {
    const value = normalized.get(key.trim().toLowerCase().replace(/\s+/g, " "));
    if (value !== undefined && String(value).trim() !== "") {
      return String(value).trim();
    }
  }
  return "";
}

function parseFlexibleDate(value: string): Date | undefined {
  const raw = String(value || "").trim();
  if (!raw) return undefined;

  const iso = new Date(raw);
  if (!Number.isNaN(iso.getTime()) && /^\d{4}/.test(raw)) return iso;

  const match = raw.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
  if (match) {
    const day = Number(match[1]);
    const month = Number(match[2]);
    let year = Number(match[3]);
    if (year < 100) year += 2000;
    const date = new Date(year, month - 1, day);
    if (!Number.isNaN(date.getTime())) return date;
  }

  if (!Number.isNaN(iso.getTime())) return iso;
  return undefined;
}

function looksLikePhone(value: string) {
  const digits = String(value || "").replace(/\D/g, "");
  return digits.length >= 7;
}

function firstSemicolonValue(value: string) {
  return String(value || "")
    .split(/[;|]/)
    .map((part) => part.trim())
    .filter(Boolean)[0] || "";
}

function normalizeNameKey(value: string) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function legacyServiceMarker(serviceId: string) {
  return `[legacy_service_id:${serviceId}]`;
}

function mapImportedServiceType(
  serviceType: string,
  description: string,
): "preventive" | "corrective" | "installation" | "calibration" | "inspection" | "vendor" {
  const blob = `${serviceType} ${description}`.toLowerCase();
  if (blob.includes("install")) return "installation";
  if (blob.includes("calibrat")) return "calibration";
  if (blob.includes("inspect")) return "inspection";
  if (
    blob.includes("ppm") ||
    blob.includes("prevent") ||
    blob.includes("routine") ||
    blob.includes("contract") ||
    blob.includes("warranty")
  ) {
    return "preventive";
  }
  return "corrective";
}

function isBlank(value: unknown) {
  if (value == null) return true;
  if (value instanceof Date) return Number.isNaN(value.getTime());
  return String(value).trim() === "";
}

/** Keep existing data; only write CSV values into blank slots. */
function fillMissing<T>(current: T, incoming: T): T {
  return isBlank(current) && !isBlank(incoming) ? incoming : current;
}

function mergeNoteParts(existing: string | undefined, parts: string[]) {
  const kept = String(existing || "").trim();
  const additions = parts
    .map((part) => String(part || "").trim())
    .filter(Boolean)
    .filter((part) => !kept.toLowerCase().includes(part.toLowerCase()));
  return [kept, ...additions].filter(Boolean).join(" | ") || undefined;
}

function escapeRegex(value: string) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const LEGACY_NOTE_PATTERNS = [
  /^original name:\s*/i,
  /^other locations:\s*/i,
  /^emails:\s*/i,
  /^legacy names:\s*/i,
  /^manufacturer was inferred$/i,
];

/** Drop import metadata that used to be stuffed into machine notes. */
function stripLegacyNotes(notes?: string | null) {
  const raw = String(notes || "").trim();
  if (!raw) return "";
  return raw
    .split(/\s*\|\s*/)
    .map((part) => part.trim())
    .filter(Boolean)
    .filter((part) => !LEGACY_NOTE_PATTERNS.some((pattern) => pattern.test(part)))
    .join(" | ");
}

const SERVICE_CONTRACTS_DIR = path.join(process.cwd(), "uploads/service-contracts");

function serviceContractFilePath(url?: string | null) {
  const raw = String(url || "").trim();
  if (!raw.includes("/uploads/service-contracts/")) return null;
  const filename = path.basename(raw);
  if (!filename || filename.includes("..")) return null;
  return path.join(SERVICE_CONTRACTS_DIR, filename);
}

async function removeServiceContractFile(url?: string | null) {
  const diskPath = serviceContractFilePath(url);
  if (!diskPath) return;
  await fs.unlink(diskPath).catch(() => undefined);
}

export class InstalledMachineController {
  static async listInstalledMachines(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const requestedPage = Number(req.query.page);
      const requestedLimit = Number(req.query.limit);
      const groupByClient = String(req.query.groupBy || "") === "client";
      const paginated =
        groupByClient ||
        Number.isFinite(requestedPage) ||
        Number.isFinite(requestedLimit);
      const page = Math.max(
        1,
        Number.isFinite(requestedPage) ? requestedPage : 1,
      );
      const limit = Math.min(
        groupByClient ? 50 : 100,
        Math.max(
          1,
          Number.isFinite(requestedLimit)
            ? requestedLimit
            : groupByClient
              ? 10
              : 20,
        ),
      );
      const search = String(req.query.q || "").trim();
      const compact = String(req.query.compact || "") === "1";
      const pinId = String(req.query.machineId || "").trim();

      // Exclude machines whose invoice has an issued/applied credit note.
      const creditNotes = await CreditNote.find({
        org_id,
        status: { $in: ["issued", "applied"] },
        invoiceId: { $exists: true, $nin: [null, ""] },
      })
        .select("invoiceId")
        .lean();
      const reversedInvoiceIds = Array.from(
        new Set(
          creditNotes
            .map((c: any) => String(c.invoiceId || "").trim())
            .filter(Boolean),
        ),
      );

      const query: Record<string, any> = {
        org_id,
        isActive: true,
      };
      const andFilters: Record<string, any>[] = [];
      // Keep manually-added machines (no invoiceId) while excluding reversed invoices.
      if (reversedInvoiceIds.length > 0) {
        andFilters.push({
          $or: [
            { invoiceId: { $exists: false } },
            { invoiceId: null },
            { invoiceId: "" },
            { invoiceId: { $nin: reversedInvoiceIds } },
          ],
        });
      }
      if (search) {
        const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const rx = new RegExp(escaped, "i");
        andFilters.push({
          $or: [
            { productName: rx },
            { serialNumber: rx },
            { attendant: rx },
            { installationLocation: rx },
            { "client.name": rx },
            { "client.number": rx },
            { "client.location": rx },
            { "client.contactPerson": rx },
          ],
        });
      }
      if (andFilters.length) query.$and = andFilters;

      const compactFields =
        "productName serialNumber status ownershipPlan nextServiceDate installationLocation installationDate installedBy manufacturer model warrantyUntil notes client attendant attendantNumber attendantRole serviceContractUrl serviceContractName serviceContractUploadedAt serviceContractStartDate serviceContractEndDate";
      const compactProjection = {
        productName: 1,
        serialNumber: 1,
        status: 1,
        ownershipPlan: 1,
        nextServiceDate: 1,
        installationLocation: 1,
        installationDate: 1,
        installedBy: 1,
        manufacturer: 1,
        model: 1,
        warrantyUntil: 1,
        notes: 1,
        client: 1,
        attendant: 1,
        attendantNumber: 1,
        attendantRole: 1,
        serviceContractUrl: 1,
        serviceContractName: 1,
        serviceContractUploadedAt: 1,
        serviceContractStartDate: 1,
        serviceContractEndDate: 1,
      };
      const pinQuery =
        pinId && /^[0-9a-fA-F]{24}$/.test(pinId)
          ? InstalledMachine.findOne({ _id: pinId, org_id, isActive: true })
              .select(compact ? compactFields : undefined)
              .lean()
          : Promise.resolve(null);

      if (groupByClient) {
        const [grouped, pinned] = await Promise.all([
          InstalledMachine.aggregate([
            { $match: query },
            {
              $addFields: {
                clientKey: CLIENT_KEY_EXPR,
                sortName: {
                  $toLower: {
                    $trim: { input: { $ifNull: ["$client.name", "unknown"] } },
                  },
                },
              },
            },
            { $sort: { createdAt: -1 } },
            {
              $group: {
                _id: "$clientKey",
                sortName: { $first: "$sortName" },
              },
            },
            { $sort: { sortName: 1, _id: 1 } },
            {
              $facet: {
                page: [{ $skip: (page - 1) * limit }, { $limit: limit }],
                total: [{ $count: "count" }],
              },
            },
          ]),
          pinQuery,
        ]);
        const facet = grouped[0] || { page: [], total: [] };
        const clientKeys = (facet.page || []).map((row: any) => String(row._id));
        const totalClients = Number(facet.total?.[0]?.count || 0);
        if (page === 1 && pinned) {
          const pinKey = clientKeyFromMachine(pinned);
          if (!clientKeys.includes(pinKey)) clientKeys.unshift(pinKey);
        }
        const machines = clientKeys.length
          ? await InstalledMachine.aggregate([
              { $match: query },
              { $addFields: { clientKey: CLIENT_KEY_EXPR } },
              { $match: { clientKey: { $in: clientKeys } } },
              { $sort: { createdAt: -1 } },
              compact
                ? { $project: compactProjection }
                : { $project: { clientKey: 0 } },
            ])
          : [];
        if (pinned && !machines.some((row: any) => String(row._id) === pinId)) {
          machines.unshift(pinned);
        }
        return res.status(200).json({
          success: true,
          data: machines,
          meta: {
            page,
            limit,
            total: totalClients,
            totalPages: Math.ceil(totalClients / limit) || 0,
            hasMore: page * limit < totalClients,
            groupBy: "client",
          },
        });
      }

      const machineQuery = InstalledMachine.find(query).sort({ createdAt: -1 });
      if (compact) machineQuery.select(compactFields);
      if (paginated) {
        machineQuery.skip((page - 1) * limit).limit(limit);
      }

      const [pageMachines, total, pinned] = await Promise.all([
        machineQuery.lean(),
        paginated
          ? InstalledMachine.countDocuments(query)
          : Promise.resolve(0),
        pinQuery,
      ]);
      const machines = [...pageMachines];
      if (pinned && !machines.some((row: any) => String(row._id) === pinId)) {
        machines.unshift(pinned);
      }

      return res.status(200).json({
        success: true,
        data: machines,
        ...(paginated
          ? {
              meta: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
                hasMore: page * limit < total,
              },
            }
          : {}),
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to list installed machines",
      });
    }
  }

  static async listInstallableCandidates(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      // Invoices that originate from a quotation and are delivered (dispatch.delivery.received or dispatch.status === 'delivered') and not cancelled
      const invoices = await StockInvoice.find({
        org_id,
        quotationId: { $exists: true, $ne: null },
        status: { $ne: "cancelled" },
      }).lean();

      // Filter delivered invoices
      const delivered = invoices.filter((inv: any) => {
        const disp = inv.dispatch || {};
        if (disp.delivery && disp.delivery.received) return true;
        if (typeof disp.status === "string" && disp.status === "delivered")
          return true;
        if (disp.dispatchedAt && disp.dispatchedAt instanceof Date) return true;
        return false;
      });

      const invoiceIds = delivered.map((i: any) => String(i._id));

      // Exclude invoices that have issued/applied credit notes
      const creditNotes = await CreditNote.find({
        org_id,
        invoiceId: { $in: invoiceIds },
        status: { $in: ["issued", "applied"] },
      })
        .select("invoiceId")
        .lean();
      const reversedInvoiceIds = new Set(
        creditNotes.map((c: any) => String(c.invoiceId)),
      );

      const candidates: any[] = [];

      for (const inv of delivered) {
        if (reversedInvoiceIds.has(String(inv._id))) continue;
        const client = inv.client || {};
        const invoiceId = String(inv._id);
        const quotationId = inv.quotationId || null;
        for (const item of inv.items || []) {
          // attach product details where possible
          let product: any = null;
          const productId = String(item.productId || "").trim();
          if (/^[0-9a-fA-F]{24}$/.test(productId)) {
            product = await StockProduct.findOne({
              _id: productId,
              org_id,
            })
              .select("category name")
              .lean();
          }
          candidates.push({
            invoiceId,
            quotationId,
            invoiceNumber: inv.invoiceNumber,
            client,
            productId: item.productId,
            productName: item.productName || (product && product.name) || "",
            category:
              (product && product.category) ||
              item.productType ||
              "Uncategorized",
            quantity: item.quantity,
          });
        }
      }

      // Build category list and group
      const categories = Array.from(
        new Set(candidates.map((c) => c.category || "Uncategorized")),
      ).sort();

      return res
        .status(200)
        .json({ success: true, data: { categories, candidates } });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to list installable candidates",
      });
    }
  }

  static async createInstalledMachine(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      if (!org_id || !actorId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const {
        client,
        productId,
        productName,
        category,
        serialNumber,
        installationLocation,
        installationDepartment,
        installationDate,
        warrantyUntil,
        invoiceId,
        quotationId,
        notes,
        status,
        installedBy,
        attendant,
        attendantNumber,
        attendantRole,
        nextServiceDate,
        isTrained,
        assetTag,
        assetClass,
        ownershipPlan,
        criticality,
        manufacturer,
        model,
        commissionedDate,
        parentAssetId,
        technicianId,
      } = req.body || {};

      if (!client || !client.name || !productId || !productName) {
        return res.status(400).json({
          success: false,
          message: "client.name, productId and productName are required",
        });
      }

      // Manual entries use synthetic ids like "manual-<timestamp>" — skip ObjectId lookup
      const productIdStr = String(productId).trim();
      const isObjectId = /^[0-9a-fA-F]{24}$/.test(productIdStr);
      if (isObjectId) {
        const product = await StockProduct.findOne({
          _id: productIdStr,
          org_id,
        }).lean();
        if (
          product &&
          product.productType &&
          product.productType === "service"
        ) {
          return res.status(400).json({
            success: false,
            message: "Services cannot be logged as installed machines",
          });
        }
      }

      const allowedStatus = [
        "active",
        "maintenance",
        "ended",
        "installation_pending",
        "decommissioned",
        "in_workshop",
      ];
      const resolvedStatus = allowedStatus.includes(String(status || ""))
        ? String(status)
        : "active";
      const allowedOwnership = ["sold", "placement", "piloting"];
      const resolvedOwnership = allowedOwnership.includes(
        String(ownershipPlan || ""),
      )
        ? String(ownershipPlan)
        : "sold";

      const doc = await InstalledMachine.create({
        org_id,
        client: {
          name: client.name,
          number: client.number,
          location: client.location,
          contactPerson: client.contactPerson,
        },
        productId: productIdStr,
        productName,
        category,
        serialNumber,
        installationLocation,
        installationDepartment,
        installationDate: installationDate
          ? new Date(installationDate)
          : undefined,
        warrantyUntil: warrantyUntil ? new Date(warrantyUntil) : undefined,
        invoiceId,
        quotationId,
        notes,
        status: resolvedStatus,
        installedBy: installedBy ? String(installedBy).trim() : undefined,
        technicianId: technicianId ? String(technicianId).trim() : undefined,
        attendant: attendant ? String(attendant).trim() : undefined,
        attendantNumber: attendantNumber
          ? String(attendantNumber).trim()
          : undefined,
        attendantRole: attendantRole
          ? String(attendantRole).trim()
          : undefined,
        nextServiceDate: nextServiceDate
          ? new Date(nextServiceDate)
          : undefined,
        isTrained: Boolean(isTrained),
        assetTag: assetTag ? String(assetTag).trim() : undefined,
        assetClass: assetClass || "client_equipment",
        ownershipPlan: resolvedOwnership,
        criticality: criticality || "B",
        manufacturer: manufacturer ? String(manufacturer).trim() : undefined,
        model: model ? String(model).trim() : undefined,
        commissionedDate: commissionedDate ? new Date(commissionedDate) : undefined,
        parentAssetId: parentAssetId ? String(parentAssetId).trim() : undefined,
        createdBy: actorId,
        isActive: true,
      });

      let workOrder = null;
      const assignedTechnicianId = String(technicianId || "").trim();
      if (resolvedStatus === "installation_pending" && assignedTechnicianId) {
        try {
          const woNumber = await nextWoNumber(org_id);
          const contactName = String(client?.contactPerson || "").trim();
          workOrder = await MachineService.create({
            org_id,
            machineId: String(doc._id),
            woNumber,
            type: "installation",
            status: "assigned",
            priority: "medium",
            serviceType: "Installation",
            scheduledDate: installationDate ? new Date(installationDate) : new Date(),
            technician: installedBy ? String(installedBy).trim() : "",
            technicianId: assignedTechnicianId,
            notes: contactName ? `Site contact: ${contactName}` : "",
            checklist: [
              { item: "Record machine serial number", done: false },
              { item: "Record person left in charge of the machine", done: false },
              { item: "Photograph and upload the job card", done: false },
            ],
          });
        } catch (error) {
          console.error("Failed to create installation work order", error);
        }
      }

      return res.status(201).json({
        success: true,
        data: doc,
        workOrder,
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to create installed machine",
      });
    }
  }

  static async updateInstalledMachine(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      const id = String(req.params.id || "").trim();
      if (!id)
        return res
          .status(400)
          .json({ success: false, message: "Installed machine id required" });

      const allowed = [
        "productName",
        "category",
        "serialNumber",
        "installationLocation",
        "installationDepartment",
        "installationDate",
        "warrantyUntil",
        "status",
        "isActive",
        "notes",
        "nextServiceDate",
        "installedBy",
        "technicianId",
        "attendant",
        "attendantNumber",
        "attendantRole",
        "isTrained",
        "photoUrl",
        "assetTag",
        "assetClass",
        "ownershipPlan",
        "criticality",
        "manufacturer",
        "model",
        "commissionedDate",
        "parentAssetId",
      ];
      const updates: any = {};
      for (const key of allowed) {
        if (req.body[key] !== undefined) updates[key] = req.body[key];
      }
      if (updates.ownershipPlan !== undefined) {
        const allowedOwnership = ["sold", "placement", "piloting"];
        if (!allowedOwnership.includes(String(updates.ownershipPlan))) {
          return res.status(400).json({
            success: false,
            message: "ownershipPlan must be sold, placement, or piloting",
          });
        }
      }
      if (typeof updates.productName === "string") {
        updates.productName = updates.productName.trim();
        if (!updates.productName) {
          return res.status(400).json({
            success: false,
            message: "Machine name is required",
          });
        }
      }
      if (typeof updates.category === "string") {
        updates.category = updates.category.trim() || undefined;
      }
      if (updates.installationDate)
        updates.installationDate = new Date(updates.installationDate);
      if (updates.warrantyUntil)
        updates.warrantyUntil = new Date(updates.warrantyUntil);
      if (updates.nextServiceDate)
        updates.nextServiceDate = new Date(updates.nextServiceDate);
      if (updates.commissionedDate)
        updates.commissionedDate = new Date(updates.commissionedDate);

      const updated = await InstalledMachine.findOneAndUpdate(
        { _id: id, org_id },
        { $set: updates },
        { new: true },
      ).lean();
      if (!updated)
        return res
          .status(404)
          .json({ success: false, message: "Installed machine not found" });
      return res.status(200).json({ success: true, data: updated });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to update installed machine",
      });
    }
  }

  static async deleteInstalledMachine(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      const id = String(req.params.id || "").trim();
      if (!id)
        return res
          .status(400)
          .json({ success: false, message: "Installed machine id required" });

      const deleted = await InstalledMachine.findOneAndDelete({
        _id: id,
        org_id,
      }).lean();
      if (!deleted)
        return res
          .status(404)
          .json({ success: false, message: "Installed machine not found" });
      await removeServiceContractFile((deleted as any).serviceContractUrl);
      return res
        .status(200)
        .json({ success: true, message: "Machine deleted" });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to delete installed machine",
      });
    }
  }

  static async bulkDeleteInstalledMachines(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
      const ids = Array.from(
        new Set(
          rawIds
            .map((value: unknown) => String(value || "").trim())
            .filter((value: string) => /^[0-9a-fA-F]{24}$/.test(value)),
        ),
      );
      if (!ids.length) {
        return res.status(400).json({
          success: false,
          message: "Select at least one machine to delete",
        });
      }

      const machines = await InstalledMachine.find({
        org_id,
        _id: { $in: ids },
      })
        .select("_id serviceContractUrl")
        .lean();
      if (!machines.length) {
        return res.status(404).json({
          success: false,
          message: "No matching machines found to delete",
        });
      }

      const deleteIds = machines.map((row: any) => String(row._id));
      await InstalledMachine.deleteMany({ org_id, _id: { $in: deleteIds } });
      await Promise.all(
        machines.map((row: any) =>
          removeServiceContractFile(row.serviceContractUrl),
        ),
      );

      return res.status(200).json({
        success: true,
        message: `Deleted ${deleteIds.length} machine${deleteIds.length === 1 ? "" : "s"}`,
        data: { deletedIds: deleteIds, deletedCount: deleteIds.length },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to bulk delete machines",
      });
    }
  }

  static async uploadServiceContract(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    const file = req.file as Express.Multer.File | undefined;
    try {
      const org_id = req.user?.org_id;
      if (!org_id) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      const id = String(req.params.id || "").trim();
      if (!id) {
        return res
          .status(400)
          .json({ success: false, message: "Installed machine id required" });
      }
      if (!file?.filename) {
        return res.status(400).json({
          success: false,
          message: "Choose a contract file to upload (PDF, Word, or image).",
        });
      }

      const machine = await InstalledMachine.findOne({ _id: id, org_id });
      if (!machine) {
        await fs.unlink(file.path).catch(() => undefined);
        return res
          .status(404)
          .json({ success: false, message: "Installed machine not found" });
      }

      const startRaw = String(
        (req.body as any)?.startDate ||
          (req.body as any)?.serviceContractStartDate ||
          "",
      ).trim();
      const endRaw = String(
        (req.body as any)?.endDate ||
          (req.body as any)?.serviceContractEndDate ||
          "",
      ).trim();
      const startDate = startRaw ? new Date(startRaw) : undefined;
      const endDate = endRaw ? new Date(endRaw) : undefined;
      if (!startDate || Number.isNaN(startDate.getTime())) {
        await fs.unlink(file.path).catch(() => undefined);
        return res.status(400).json({
          success: false,
          message: "Contract start date is required",
        });
      }
      if (!endDate || Number.isNaN(endDate.getTime())) {
        await fs.unlink(file.path).catch(() => undefined);
        return res.status(400).json({
          success: false,
          message: "Contract end date is required",
        });
      }
      if (endDate < startDate) {
        await fs.unlink(file.path).catch(() => undefined);
        return res.status(400).json({
          success: false,
          message: "Contract end date must be on or after the start date",
        });
      }

      await removeServiceContractFile(machine.serviceContractUrl);
      machine.serviceContractUrl = `/uploads/service-contracts/${file.filename}`;
      machine.serviceContractName = file.originalname || file.filename;
      machine.serviceContractUploadedAt = new Date();
      machine.serviceContractStartDate = startDate;
      machine.serviceContractEndDate = endDate;
      await machine.save();

      return res.status(200).json({ success: true, data: machine.toObject() });
    } catch (error: any) {
      if (file?.path) await fs.unlink(file.path).catch(() => undefined);
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to upload service contract",
      });
    }
  }

  static async deleteServiceContract(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      const id = String(req.params.id || "").trim();
      if (!id) {
        return res
          .status(400)
          .json({ success: false, message: "Installed machine id required" });
      }

      const machine = await InstalledMachine.findOne({ _id: id, org_id });
      if (!machine) {
        return res
          .status(404)
          .json({ success: false, message: "Installed machine not found" });
      }

      await removeServiceContractFile(machine.serviceContractUrl);
      const updated = await InstalledMachine.findOneAndUpdate(
        { _id: id, org_id },
        {
          $unset: {
            serviceContractUrl: 1,
            serviceContractName: 1,
            serviceContractUploadedAt: 1,
            serviceContractStartDate: 1,
            serviceContractEndDate: 1,
          },
        },
        { new: true },
      ).lean();

      return res.status(200).json({ success: true, data: updated });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to remove service contract",
      });
    }
  }

  static async bulkUploadInstalledMachines(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    const file = req.file as any;
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      if (!org_id || !actorId) {
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      }

      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({
          success: false,
          message: "Only admin/HR can bulk upload machines",
        });
      }

      if (!file) {
        return res
          .status(400)
          .json({ success: false, message: "CSV file is required" });
      }

      const fileContent = await fs.readFile(file.path, "utf-8");
      const rows = parseCsv(fileContent);
      if (rows.length === 0) {
        return res
          .status(400)
          .json({ success: false, message: "CSV file is empty" });
      }

      const products = await StockProduct.find({ org_id })
        .select("_id name category productType")
        .lean();
      const productByName = new Map(
        products.map((product: any) => [
          String(product.name || "")
            .trim()
            .toLowerCase(),
          product,
        ]),
      );

      const resolveProduct = async (productName: string, productCategory?: string) => {
        const key = productName.trim().toLowerCase();
        const existing = productByName.get(key);
        if (existing) {
          // If the CSV provided a category, we might want to update it, but for now we just use existing
          return {
            productId: String(existing._id),
            productName: String(existing.name),
            category: productCategory || String(existing.category || ""),
          };
        }

        const created = await StockProduct.create({
          org_id,
          name: productName.trim(),
          category: productCategory || "Imported Machines",
          productType: "physical",
          startingPrice: 0,
          sellingPrice: 0,
          minAlertQuantity: 0,
          currentQuantity: 0,
          assignedUsers: [],
          createdBy: actorId,
        });
        const resolved = {
          productId: String(created._id),
          productName: String(created.name),
          category: productCategory || "Imported Machines",
        };
        productByName.set(key, {
          _id: created._id,
          name: created.name,
          category: created.category,
        });
        return resolved;
      };

      let createdCount = 0;
      let updatedCount = 0;
      const errors: string[] = [];

      for (let index = 0; index < rows.length; index += 1) {
        const rowNumber = index + 2;
        try {
          const row = rows[index];
          const clientName = cell(row, [
            "Client",
            "Client Name",
            "Facility",
            "Facility Name",
            "Facility/Client",
            "Client/Facility",
            "Hospital",
            "sourceName",
          ]);
          const contactPerson = cell(row, [
            "Contact person",
            "Contact Person",
            "Contact",
            "client.contactPerson",
          ]);
          const clientPhone = cell(row, [
            "phone number",
            "Phone Number",
            "Phone",
            "Client Phone",
            "Facility Phone",
            "client.number",
          ]);
          const attendant = cell(row, [
            "In charge of machine (name)",
            "In charge of machine",
            "In Charge of Machine",
            "In Charge",
            "Attendant",
            "Operator",
            "Operator / Attendant",
          ]);
          const attendantRole = cell(row, [
            "Role",
            "Attendant Role",
            "In Charge Role",
            "Operator Role",
          ]);
          const noValue = cell(row, [
            "No",
            "Number",
            "Attendant No",
            "Attendant Number",
            "Attendant Phone",
            "In Charge Phone",
            "In Charge Number",
            "Operator Phone",
          ]);
          const location = cell(row, [
            "LOCATION",
            "Location",
            "Region",
            "Region/Location",
            "client.location",
          ]);
          const installationLocation = cell(row, [
            "Installation Location",
            "Install Location",
            "Department",
            "installationLocation",
          ]);
          const serialNumber = cell(row, [
            "Machine S/No",
            "Machine S/N",
            "Machine Serial",
            "Serial Number",
            "Serial No",
            "S/No",
            "S/N",
            "serialNumber",
          ]);
          const productNameRaw = cell(row, [
            "Machine Name",
            "Product Name",
            "Machine",
            "Model",
            "Equipment",
            "productName",
          ]);
          const categoryRaw = cell(row, [
            "Category",
            "Machine Category",
            "Product Category",
            "category",
          ]);
          const installationDate = parseFlexibleDate(
            cell(row, [
              "Installation Date",
              "Install Date",
              "Date Installed",
              "installationDate",
            ]),
          );
          const lastServiceDate = parseFlexibleDate(
            cell(row, [
              "Last Service Date",
              "Last Service",
              "Previous Service",
              "lastServiceDate",
            ]),
          );
          const nextServiceDate = parseFlexibleDate(
            cell(row, [
              "Next Service",
              "Next Service Date",
              "Due Service",
              "nextServiceDate",
            ]),
          );
          const installedBy = cell(row, [
            "Installed By",
            "Engineer",
            "installedBy",
          ]);
          const notesRaw = cell(row, ["Notes", "Remark", "Remarks", "notes"]);

          if (!clientName) {
            errors.push(`Row ${rowNumber}: Client is required`);
            continue;
          }

          if (!productNameRaw) {
            errors.push(`Row ${rowNumber}: Machine Name is required`);
            continue;
          }

          const attendantNumber = looksLikePhone(noValue) ? noValue : "";
          const productName = productNameRaw;
          const product = await resolveProduct(productName, categoryRaw);

          const noteParts = [notesRaw];
          if (noValue && !attendantNumber) noteParts.push(`No: ${noValue}`);
          const notes = noteParts.filter(Boolean).join(" | ");

          const payload: Record<string, any> = {
            client: {
              name: clientName,
              number: clientPhone || undefined,
              location: location || undefined,
              contactPerson: contactPerson || undefined,
            },
            productId: product.productId,
            productName: product.productName,
            category: categoryRaw || product.category || undefined,
            serialNumber: serialNumber || undefined,
            installationLocation:
              installationLocation || location || undefined,
            installationDate,
            lastServiceDate,
            nextServiceDate,
            installedBy: installedBy || undefined,
            attendant: attendant || undefined,
            attendantNumber: attendantNumber || undefined,
            attendantRole: attendantRole || undefined,
            notes: notes || undefined,
            status: "active",
            isActive: true,
          };

          let existing: any = null;
          if (serialNumber) {
            existing = await InstalledMachine.findOne({
              org_id,
              serialNumber,
              isActive: { $ne: false },
            });
          }
          if (!existing) {
            const lookup: Record<string, any> = {
              org_id,
              productId: product.productId,
              "client.name": clientName,
              isActive: { $ne: false },
            };
            if (location) lookup["client.location"] = location;
            if (serialNumber) lookup.serialNumber = serialNumber;
            else lookup.$or = [{ serialNumber: null }, { serialNumber: "" }, { serialNumber: { $exists: false } }];
            existing = await InstalledMachine.findOne(lookup);
          }

          let machineId = "";
          if (existing) {
            Object.assign(existing, {
              client: {
                name: clientName,
                number: clientPhone || existing.client?.number,
                location: location || existing.client?.location,
                contactPerson:
                  contactPerson || existing.client?.contactPerson,
              },
              productId: product.productId,
              productName: product.productName,
              category: categoryRaw || product.category || existing.category,
              serialNumber: serialNumber || existing.serialNumber,
              installationLocation:
                installationLocation ||
                location ||
                existing.installationLocation,
              installationDate:
                installationDate || existing.installationDate,
              lastServiceDate:
                lastServiceDate || existing.lastServiceDate,
              nextServiceDate: nextServiceDate || existing.nextServiceDate,
              installedBy: installedBy || existing.installedBy,
              attendant: attendant || existing.attendant,
              attendantNumber: attendantNumber || existing.attendantNumber,
              attendantRole: attendantRole || existing.attendantRole,
              notes: notes || existing.notes,
              status: existing.status || "active",
              isActive: true,
            });
            await existing.save();
            machineId = String(existing._id);
            updatedCount += 1;
          } else {
            const created = await InstalledMachine.create({
              org_id,
              ...payload,
              createdBy: actorId,
            });
            machineId = String(created._id);
            createdCount += 1;
          }

          if (lastServiceDate && machineId) {
            const alreadyLogged = await MachineService.findOne({
              org_id,
              machineId,
              completedDate: lastServiceDate,
            }).lean();
            if (!alreadyLogged) {
              await MachineService.create({
                org_id,
                machineId,
                serviceType: "Imported last service",
                scheduledDate: lastServiceDate,
                completedDate: lastServiceDate,
                technician: attendant || "",
                notes: "Created from machine bulk upload",
              });
            }
          }

          if (nextServiceDate && machineId) {
            const alreadyScheduled = await MachineService.findOne({
              org_id,
              machineId,
              scheduledDate: nextServiceDate,
              $or: [{ completedDate: null }, { completedDate: { $exists: false } }],
            }).lean();
            if (!alreadyScheduled) {
              await MachineService.create({
                org_id,
                machineId,
                serviceType: "Scheduled service",
                scheduledDate: nextServiceDate,
                completedDate: null,
                technician: "",
                notes: "Created from machine bulk upload",
              });
            }
            await InstalledMachine.findOneAndUpdate(
              { _id: machineId, org_id },
              { $set: { nextServiceDate } },
            );
          }
        } catch (rowError: any) {
          errors.push(
            `Row ${rowNumber}: ${rowError?.message || "Failed to import row"}`,
          );
        }
      }

      return res.status(200).json({
        success: true,
        message: `Upload complete: ${createdCount} created, ${updatedCount} updated`,
        data: { createdCount, updatedCount, errors },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to bulk upload machines",
      });
    } finally {
      if (file?.path) {
        try {
          await fs.unlink(file.path);
        } catch {
          // ignore cleanup errors
        }
      }
    }
  }

  /**
   * Revised machine ingestion CSV.
   * Upsert rules:
   *  - existing client + existing machine → fill only blank fields, then skip duplicates
   *  - missing machine fields → fill them from the CSV
   *  - nothing exists → create the client and the machine, then add services
   */
  static async bulkUploadInstalledMachinesRevised(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    const file = req.file as any;
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      if (!org_id || !actorId) {
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      }

      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({
          success: false,
          message: "Only admin/HR can bulk upload machines",
        });
      }

      if (!file) {
        return res
          .status(400)
          .json({ success: false, message: "CSV file is required" });
      }

      const fileContent = await fs.readFile(file.path, "utf-8");
      const rows = parseCsv(fileContent.replace(/^\uFEFF/, ""));
      if (rows.length === 0) {
        return res
          .status(400)
          .json({ success: false, message: "CSV file is empty" });
      }

      const products = await StockProduct.find({ org_id })
        .select("_id name category productType manufacturer")
        .lean();
      const productByName = new Map(
        products.map((product: any) => [
          normalizeNameKey(product.name),
          product,
        ]),
      );

      const resolveProduct = async (opts: {
        productName: string;
        alternateName?: string;
        manufacturer?: string;
      }) => {
        const candidates = [opts.productName, opts.alternateName || ""]
          .map((name) => normalizeNameKey(name))
          .filter(Boolean);
        for (const key of candidates) {
          const existing = productByName.get(key);
          if (existing) {
            if (
              opts.manufacturer &&
              !String((existing as any).manufacturer || "").trim()
            ) {
              await StockProduct.updateOne(
                { _id: existing._id, org_id },
                { $set: { manufacturer: opts.manufacturer } },
              );
              (existing as any).manufacturer = opts.manufacturer;
            }
            return {
              productId: String(existing._id),
              productName: String(existing.name),
              category: String((existing as any).category || ""),
            };
          }
        }

        const createdName = (opts.productName || opts.alternateName || "").trim();
        const created = await StockProduct.create({
          org_id,
          name: createdName,
          category: "Imported Machines",
          productType: "physical",
          startingPrice: 0,
          sellingPrice: 0,
          minAlertQuantity: 0,
          currentQuantity: 0,
          assignedUsers: [],
          manufacturer: opts.manufacturer || undefined,
          createdBy: actorId,
        });
        productByName.set(normalizeNameKey(created.name), {
          _id: created._id,
          name: created.name,
          category: created.category,
          manufacturer: created.manufacturer,
        });
        return {
          productId: String(created._id),
          productName: String(created.name),
          category: "Imported Machines",
        };
      };

      /** Find or create the CRM client; only fill blank profile fields. */
      const ensureClient = async (opts: {
        name: string;
        phone?: string;
        location?: string;
        contactPerson?: string;
        email?: string;
      }) => {
        const sourceName = opts.name.trim();
        const sourceNumber = (opts.phone || "").trim() || "n/a";
        const sourceLocation = (opts.location || "").trim() || "n/a";

        let profile =
          (await StockClient.findOne({
            org_id,
            sourceName: new RegExp(`^${escapeRegex(sourceName)}$`, "i"),
            ...(opts.phone
              ? { sourceNumber: opts.phone }
              : {}),
            ...(opts.location && opts.location !== "n/a"
              ? { sourceLocation: opts.location }
              : {}),
          })) ||
          (await StockClient.findOne({
            org_id,
            sourceName: new RegExp(`^${escapeRegex(sourceName)}$`, "i"),
          }));

        if (!profile) {
          const contacts = opts.contactPerson
            ? [
                {
                  role: "Contact",
                  name: opts.contactPerson,
                  phone: opts.phone || undefined,
                  email: opts.email || undefined,
                  isActive: true,
                },
              ]
            : [];
          profile = await StockClient.create({
            org_id,
            sourceName,
            sourceNumber,
            sourceLocation,
            legalName: sourceName,
            contactPerson: opts.contactPerson || undefined,
            email: opts.email || undefined,
            contacts,
            groupIds: [],
            hasKraDetails: false,
            createdBy: actorId,
            updatedBy: actorId,
          });
          return { profile, created: true, updated: false };
        }

        let changed = false;
        if (isBlank(profile.sourceNumber) || profile.sourceNumber === "n/a") {
          if (opts.phone) {
            profile.sourceNumber = opts.phone;
            changed = true;
          }
        }
        if (isBlank(profile.sourceLocation) || profile.sourceLocation === "n/a") {
          if (opts.location) {
            profile.sourceLocation = opts.location;
            changed = true;
          }
        }
        if (isBlank(profile.contactPerson) && opts.contactPerson) {
          profile.contactPerson = opts.contactPerson;
          changed = true;
        }
        if (isBlank(profile.email) && opts.email) {
          profile.email = opts.email;
          changed = true;
        }
        if (opts.contactPerson) {
          const contacts = Array.isArray(profile.contacts)
            ? [...profile.contacts]
            : [];
          const exists = contacts.some(
            (row: any) =>
              normalizeNameKey(row?.name) ===
              normalizeNameKey(opts.contactPerson || ""),
          );
          if (!exists) {
            contacts.push({
              role: "Contact",
              name: opts.contactPerson,
              phone: opts.phone || undefined,
              email: opts.email || undefined,
              isActive: contacts.length === 0,
            } as any);
            profile.contacts = contacts as any;
            changed = true;
          }
        }
        if (changed) {
          profile.updatedBy = actorId;
          await profile.save();
        }
        return { profile, created: false, updated: changed };
      };

      /** Fill blank machine fields from CSV; never overwrite populated values. */
      const fillMachineFields = (
        machine: any,
        incoming: {
          clientName: string;
          clientPhone?: string;
          clientLocation?: string;
          contactPerson?: string;
          productId: string;
          productName: string;
          category?: string;
          serialNumber?: string;
          site?: string;
          installationDate?: Date;
          warrantyUntil?: Date;
          nextServiceDate?: Date;
          manufacturer?: string;
          model?: string;
          noteParts: string[];
        },
      ) => {
        let changed = false;
        const before = JSON.stringify({
          client: machine.client,
          serialNumber: machine.serialNumber,
          manufacturer: machine.manufacturer,
          model: machine.model,
          installationDate: machine.installationDate,
          warrantyUntil: machine.warrantyUntil,
          nextServiceDate: machine.nextServiceDate,
          installationLocation: machine.installationLocation,
          notes: machine.notes,
          category: machine.category,
        });

        machine.client = {
          name: fillMissing(machine.client?.name, incoming.clientName),
          number: fillMissing(machine.client?.number, incoming.clientPhone),
          location: fillMissing(
            machine.client?.location,
            incoming.clientLocation || incoming.site,
          ),
          contactPerson: fillMissing(
            machine.client?.contactPerson,
            incoming.contactPerson,
          ),
        };
        machine.serialNumber = fillMissing(
          machine.serialNumber,
          incoming.serialNumber,
        );
        machine.manufacturer = fillMissing(
          machine.manufacturer,
          incoming.manufacturer,
        );
        machine.model = fillMissing(machine.model, incoming.model);
        machine.installationLocation = fillMissing(
          machine.installationLocation,
          incoming.site || incoming.clientLocation,
        );
        machine.installationDate = fillMissing(
          machine.installationDate,
          incoming.installationDate,
        );
        machine.warrantyUntil = fillMissing(
          machine.warrantyUntil,
          incoming.warrantyUntil,
        );
        machine.nextServiceDate = fillMissing(
          machine.nextServiceDate,
          incoming.nextServiceDate,
        );
        machine.category = fillMissing(machine.category, incoming.category);
        if (isBlank(machine.productId)) machine.productId = incoming.productId;
        if (isBlank(machine.productName))
          machine.productName = incoming.productName;
        const cleanedExisting = stripLegacyNotes(machine.notes);
        const mergedNotes = mergeNoteParts(cleanedExisting, incoming.noteParts);
        if (mergedNotes !== machine.notes) machine.notes = mergedNotes || undefined;
        machine.isActive = true;
        if (!machine.status) machine.status = "active";

        const after = JSON.stringify({
          client: machine.client,
          serialNumber: machine.serialNumber,
          manufacturer: machine.manufacturer,
          model: machine.model,
          installationDate: machine.installationDate,
          warrantyUntil: machine.warrantyUntil,
          nextServiceDate: machine.nextServiceDate,
          installationLocation: machine.installationLocation,
          notes: machine.notes,
          category: machine.category,
        });
        changed = before !== after;
        return changed;
      };

      let createdCount = 0;
      let updatedCount = 0;
      let clientsCreated = 0;
      let clientsUpdated = 0;
      let servicesCreated = 0;
      let servicesSkipped = 0;
      let skippedCount = 0;
      const errors: string[] = [];

      let stickyClient = {
        name: "",
        location: "",
        otherLocations: "",
        phones: "",
        contactPersons: "",
        emails: "",
        legacyNames: "",
      };

      for (let index = 0; index < rows.length; index += 1) {
        const rowNumber = index + 2;
        try {
          const row = rows[index];
          const recordType = (
            cell(row, ["record_type", "Record Type", "type"]) || "machine"
          )
            .trim()
            .toLowerCase();

          if (
            !["machine", "machine_service", "unlinked_service"].includes(
              recordType,
            )
          ) {
            errors.push(
              `Row ${rowNumber}: Unknown record_type "${recordType}" (use machine, machine_service, or unlinked_service)`,
            );
            skippedCount += 1;
            continue;
          }

          const clientNameRaw = cell(row, [
            "client_name",
            "Client Name",
            "Client",
            "Facility",
          ]);
          const clientLocationRaw = cell(row, [
            "client_location",
            "Client Location",
            "LOCATION",
            "Location",
          ]);
          const otherLocationsRaw = cell(row, [
            "other_locations",
            "Other Locations",
          ]);
          const phonesRaw = cell(row, ["phones", "phone", "phone number"]);
          const contactPersonsRaw = cell(row, [
            "contact_persons",
            "Contact persons",
            "Contact person",
            "Contact",
          ]);
          const emailsRaw = cell(row, ["emails", "email"]);
          const legacyNamesRaw = cell(row, ["legacy_names", "Legacy Names"]);

          if (clientNameRaw) stickyClient.name = clientNameRaw;
          if (clientLocationRaw) stickyClient.location = clientLocationRaw;
          if (otherLocationsRaw) stickyClient.otherLocations = otherLocationsRaw;
          if (phonesRaw) stickyClient.phones = phonesRaw;
          if (contactPersonsRaw) stickyClient.contactPersons = contactPersonsRaw;
          if (emailsRaw) stickyClient.emails = emailsRaw;
          if (legacyNamesRaw) stickyClient.legacyNames = legacyNamesRaw;

          const machineName = cell(row, [
            "machine_name",
            "Machine Name",
            "Product Name",
          ]);
          const originalMachineName = cell(row, [
            "original_machine_name",
            "Original Machine Name",
          ]);
          const manufacturer = cell(row, ["manufacturer", "Manufacturer"]);
          const modelNumber = cell(row, [
            "model_number",
            "Model Number",
            "Model",
          ]);
          const serialNumber = cell(row, [
            "serial_number",
            "Serial Number",
            "Machine S/No",
            "S/No",
          ]);
          const site = cell(row, ["site", "Site", "Installation Location"]);
          const installationDate = parseFlexibleDate(
            cell(row, [
              "installation_date",
              "Installation Date",
              "service_installation_date",
            ]),
          );
          const warrantyUntil = parseFlexibleDate(
            cell(row, [
              "warranty_expiry",
              "Warranty Expiry",
              "service_warranty_expiry",
            ]),
          );
          const lastServiceDate = parseFlexibleDate(
            cell(row, ["last_service_date", "Last Service Date"]),
          );
          const nextServiceDate = parseFlexibleDate(
            cell(row, [
              "next_service_date",
              "Next Service Date",
              "service_next_service_date",
              "Next Service",
            ]),
          );
          const serviceId = cell(row, ["service_id", "Service ID"]);
          const serviceDate = parseFlexibleDate(
            cell(row, ["service_date", "Service Date"]),
          );
          const serviceType = cell(row, ["service_type", "Service Type"]);
          const serviceNextServiceDate = parseFlexibleDate(
            cell(row, [
              "service_next_service_date",
              "Service Next Service Date",
            ]),
          );
          const serviceDescription = cell(row, [
            "service_description",
            "Service Description",
            "Description",
          ]);

          const needsMachine =
            recordType === "machine" || recordType === "machine_service";
          const needsService =
            recordType === "machine_service" ||
            recordType === "unlinked_service";

          if (
            (needsMachine || needsService) &&
            !machineName &&
            !originalMachineName &&
            !serialNumber
          ) {
            errors.push(
              `Row ${rowNumber}: machine_name or serial_number is required`,
            );
            skippedCount += 1;
            continue;
          }

          if (needsService && !serviceDate && !serviceId && !serviceType) {
            errors.push(
              `Row ${rowNumber}: service_date, service_type, or service_id is required for ${recordType}`,
            );
            skippedCount += 1;
            continue;
          }

          const phones = phonesRaw || stickyClient.phones;
          const contactPersons =
            contactPersonsRaw || stickyClient.contactPersons;
          const emails = emailsRaw || stickyClient.emails;
          const clientPhone = firstSemicolonValue(phones);
          const contactPerson = firstSemicolonValue(contactPersons);
          const clientEmail = firstSemicolonValue(emails);

          // Prefer CSV client, then sticky, then site, then a serial/machine fallback.
          const resolvedClientName =
            clientNameRaw ||
            stickyClient.name ||
            site ||
            (serialNumber
              ? `Imported serial ${serialNumber}`
              : `Imported ${machineName || originalMachineName || "machine"}`);
          const resolvedLocation =
            clientLocationRaw ||
            stickyClient.location ||
            site ||
            undefined;

          const clientResult = await ensureClient({
            name: resolvedClientName,
            phone: clientPhone || undefined,
            location: resolvedLocation,
            contactPerson: contactPerson || undefined,
            email: clientEmail || undefined,
          });
          if (clientResult.created) clientsCreated += 1;
          else if (clientResult.updated) clientsUpdated += 1;

          const product = await resolveProduct({
            productName: machineName || originalMachineName || "Unknown machine",
            alternateName: originalMachineName,
            manufacturer: manufacturer || undefined,
          });

          // Keep machine notes free of import metadata (legacy names, emails, etc.).
          const noteParts: string[] = [];

          const incoming = {
            clientName: resolvedClientName,
            clientPhone: clientPhone || undefined,
            clientLocation: resolvedLocation,
            contactPerson: contactPerson || undefined,
            productId: product.productId,
            productName: product.productName,
            category: product.category || undefined,
            serialNumber: serialNumber || undefined,
            site: site || undefined,
            installationDate,
            warrantyUntil,
            nextServiceDate: nextServiceDate || serviceNextServiceDate,
            manufacturer: manufacturer || undefined,
            model: modelNumber || undefined,
            noteParts,
          };

          let machineDoc: any = null;
          if (serialNumber) {
            machineDoc = await InstalledMachine.findOne({
              org_id,
              serialNumber,
              isActive: { $ne: false },
            });
          }
          if (!machineDoc) {
            const lookup: Record<string, any> = {
              org_id,
              productId: product.productId,
              "client.name": new RegExp(
                `^${escapeRegex(resolvedClientName)}$`,
                "i",
              ),
              isActive: { $ne: false },
            };
            if (site) lookup.installationLocation = site;
            else if (resolvedLocation) lookup["client.location"] = resolvedLocation;
            if (!serialNumber) {
              lookup.$or = [
                { serialNumber: null },
                { serialNumber: "" },
                { serialNumber: { $exists: false } },
              ];
            } else {
              lookup.serialNumber = serialNumber;
            }
            machineDoc = await InstalledMachine.findOne(lookup);
          }

          if (machineDoc) {
            const changed = fillMachineFields(machineDoc, incoming);
            if (changed) {
              await machineDoc.save();
              updatedCount += 1;
            } else if (needsMachine && !needsService) {
              // Client + machine already complete for this machine-only row.
              skippedCount += 1;
            }
          } else if (needsMachine || needsService) {
            machineDoc = await InstalledMachine.create({
              org_id,
              client: {
                name: resolvedClientName,
                number: clientPhone || undefined,
                location: resolvedLocation,
                contactPerson: contactPerson || undefined,
              },
              productId: product.productId,
              productName: product.productName,
              category: product.category || undefined,
              serialNumber: serialNumber || undefined,
              installationLocation: site || resolvedLocation || undefined,
              installationDate,
              warrantyUntil,
              nextServiceDate: nextServiceDate || serviceNextServiceDate,
              manufacturer: manufacturer || undefined,
              model: modelNumber || undefined,
              notes: noteParts.join(" | ") || undefined,
              status: "active",
              isActive: true,
              createdBy: actorId,
            });
            createdCount += 1;
          }

          const machineId = machineDoc ? String(machineDoc._id) : "";
          if (!needsService || !machineId) continue;

          if (serviceId) {
            const already = await MachineService.findOne({
              org_id,
              machineId,
              notes: {
                $regex: escapeRegex(legacyServiceMarker(serviceId)),
              },
            }).lean();
            if (already) {
              servicesSkipped += 1;
              continue;
            }
          } else if (serviceDate) {
            const already = await MachineService.findOne({
              org_id,
              machineId,
              completedDate: serviceDate,
              serviceType:
                serviceType || serviceDescription || "Imported service",
            }).lean();
            if (already) {
              servicesSkipped += 1;
              continue;
            }
          }

          const completedDate = serviceDate || lastServiceDate || null;
          const scheduledDate =
            completedDate ||
            serviceNextServiceDate ||
            nextServiceDate ||
            new Date();

          await MachineService.create({
            org_id,
            machineId,
            woNumber: await nextWoNumber(org_id),
            type: mapImportedServiceType(serviceType, serviceDescription),
            status: completedDate ? "completed" : "open",
            priority: "medium",
            serviceType:
              serviceType || serviceDescription || "Imported service",
            scheduledDate,
            completedDate,
            technician: "",
            notes: [
              serviceId ? legacyServiceMarker(serviceId) : "",
              serviceDescription || "",
              "Imported from revised machine CSV",
            ]
              .filter(Boolean)
              .join(" | "),
          });
          servicesCreated += 1;

          const machineNext =
            serviceNextServiceDate || nextServiceDate || undefined;
          if (machineNext && isBlank(machineDoc.nextServiceDate)) {
            machineDoc.nextServiceDate = machineNext;
            await machineDoc.save();
          }
        } catch (rowError: any) {
          errors.push(
            `Row ${rowNumber}: ${rowError?.message || "Failed to import row"}`,
          );
          skippedCount += 1;
        }
      }

      return res.status(200).json({
        success: true,
        message: `Revised upload complete: ${createdCount} machines created, ${updatedCount} updated, ${servicesCreated} services added` +
          (clientsCreated || clientsUpdated
            ? ` (${clientsCreated} clients created, ${clientsUpdated} clients filled)`
            : ""),
        data: {
          createdCount,
          updatedCount,
          clientsCreated,
          clientsUpdated,
          servicesCreated,
          servicesSkipped,
          skippedCount,
          errors,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to bulk upload revised machines",
      });
    } finally {
      if (file?.path) {
        try {
          await fs.unlink(file.path);
        } catch {
          // ignore cleanup errors
        }
      }
    }
  }
}
