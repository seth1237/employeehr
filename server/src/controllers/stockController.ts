import type { Response } from "express";
import type { AuthenticatedRequest } from "../middleware/auth";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { Types } from "mongoose";
import { promises as fs } from "fs";
import path from "path";
import sharp from "sharp";
import { jsPDF } from "jspdf";
import { StockCategory } from "../models/StockCategory";
import { StockProduct } from "../models/StockProduct";
import { StockEntry } from "../models/StockEntry";
import { StockSale } from "../models/StockSale";
import { StockQuotation } from "../models/StockQuotation";
import { QuotationFollowUp } from "../models/QuotationFollowUp";
import { StockInvoice } from "../models/StockInvoice";
import { StockCourier } from "../models/StockCourier";
import { StockClient, DEFAULT_CONTACT_ROLES } from "../models/StockClient";
import { StockClientGroup } from "../models/StockClientGroup";
import { StockExpense } from "../models/StockExpense";
import mongoose from "mongoose";
import {
  StockExpenseCategory,
  DEFAULT_EXPENSE_CATEGORIES,
} from "../models/StockExpenseCategory";
import { StockExpenseClaim } from "../models/StockExpenseClaim";
import { StockRepeatBill } from "../models/StockRepeatBill";
import { StockInvoicePayment } from "../models/StockInvoicePayment";
import { CreditNote } from "../models/CreditNote";
import { DebitNote } from "../models/DebitNote";
import { InstalledMachine } from "../models/InstalledMachine";
import { DispatchNotification } from "../models/DispatchNotification";
import { BulkSmsCampaign } from "../models/BulkSmsCampaign";
import { EmailCampaign } from "../models/EmailCampaign";
import { Task } from "../models/Task";
import { Company } from "../models/Company";
import { Branch } from "../models/Branch";
import { User } from "../models/User";
import emailService from "../services/email.service";
import { notifyTechnicalService } from "../lib/engineer-notify";
import { EmailMarketingController } from "./emailMarketingController";
import {
  documentAttachmentEmail,
  ELEVATE_EMAIL,
  renderCalloutBox,
  renderCompanyBrandedEmail,
  renderInfoPanel,
} from "../lib/email-templates";
import { extractMarketingEmail } from "../lib/email-suppression";
import { companyAppOrigin, companyIconUrl } from "../lib/hostOrigins";
import { smsService } from "../services/sms.service";
import { mpesaService } from "../services/mpesa.service";
import {
  postExpenseToCashbook,
  postInvoicePaymentToCashbook,
} from "../services/cashBankingPosting.service";
import { createOrUpdateStockClient } from "../services/stockClientSave.service";
import {
  buildInvoicePdfBuffer,
  buildQuotationPdfBuffer,
} from "../services/stockDocumentPdf.service";
import { StockServiceJob } from "../models/StockServiceJob";
import { StockManufacturer } from "../models/StockManufacturer";
import { StockLocation } from "../models/StockLocation";
import { StockProductLocation } from "../models/StockProductLocation";
import { StockCheck } from "../models/StockCheck";
import { Warehouse } from "../models/Warehouse";
import {
  ADMIN_ROLES,
  isAdminRole,
  generateDocumentNumber,
  buildQuotationItems,
  summarizeDocumentTotals,
  isOwnDocumentsRole,
  parseListPagination,
  paginationMeta,
  listSearchRegex,
  applySearchOr,
  documentListSort,
} from "./stock/stockShared";
import { QuotationController } from "./stock/quotationController";
import { SalesOrderController } from "./salesOrderController";
import { StockSalesOrder } from "../models/StockSalesOrder";
import { assignBarcodeFields } from "../lib/productBarcode";
import {
  availableQuantity,
  issueStock,
  isStockManagedLine,
  receiveStock,
  restoreIssuedStock,
  postSaleLedgers,
  unitCostOf,
  reserveStock,
} from "../services/inventoryCosting.service";

function normalizeClientValue(value: string) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function isCatalogProductIdentifier(value?: string) {
  if (!value) return false;
  const candidate = String(value).trim();
  if (!candidate) return false;
  if (candidate.startsWith("manual:") || candidate.startsWith("outsourced:")) return false;
  return Types.ObjectId.isValid(candidate);
}

/** Filter out sentinel strings like "website" / "none" before ObjectId queries. */
function toValidObjectIds(values: Array<string | undefined | null>) {
  return [
    ...new Set(
      values
        .map((value) => String(value || "").trim())
        .filter((value) => value.length > 0 && Types.ObjectId.isValid(value)),
    ),
  ];
}

const STOCK_CHECK_USER_FIELDS =
  "firstName lastName email phone position department employee_id";

/** Clean the {userId, role} list sent by the client: unique people, trimmed roles. */
function normalizeStockCheckTeam(raw: unknown) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const team: Array<{ userId: string; role: string }> = [];
  for (const entry of raw) {
    const userId = String((entry as any)?.userId || "").trim();
    if (!userId || seen.has(userId)) continue;
    seen.add(userId);
    const role = String((entry as any)?.role || "counter")
      .trim()
      .slice(0, 40);
    team.push({ userId, role: role || "counter" });
  }
  return team;
}

/**
 * The effective team of a stock check. Checks created before roles existed only
 * have `supervisor` and `assignedCounters`, so those are mapped to roles here.
 */
function effectiveStockCheckTeam(check: {
  team?: Array<{ userId: string; role: string }>;
  supervisor?: string;
  assignedCounters?: string[];
}) {
  if (Array.isArray(check.team) && check.team.length) {
    return check.team.map((member) => ({
      userId: String(member.userId),
      role: member.role || "counter",
    }));
  }
  return normalizeStockCheckTeam([
    ...(check.supervisor ? [{ userId: check.supervisor, role: "supervisor" }] : []),
    ...(Array.isArray(check.assignedCounters)
      ? check.assignedCounters.map((userId) => ({ userId, role: "counter" }))
      : []),
  ]);
}

/** Keep the legacy supervisor/assignedCounters fields in step with the team list. */
function legacyFieldsFromTeam(team: Array<{ userId: string; role: string }>) {
  const supervisor = team.find((member) => member.role.toLowerCase() === "supervisor");
  return {
    supervisor: supervisor?.userId,
    assignedCounters: team.map((member) => member.userId),
  };
}

function buildClientMemberKey(
  name: string,
  number: string,
  location: string,
) {
  return `${String(name || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")}|${String(number || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")}|${String(location || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")}`;
}

function parseGroupNames(raw: string) {
  return [
    ...new Set(
      String(raw || "")
        .split(/[;|,]/)
        .map((part) => part.trim())
        .filter(Boolean),
    ),
  ];
}

function buildClientSourceKey(client: {
  name?: string;
  number?: string;
  location?: string;
  sourceName?: string;
  sourceNumber?: string;
  sourceLocation?: string;
}) {
  return {
    sourceName: normalizeClientValue(
      String(client?.sourceName || client?.name || ""),
    ),
    sourceNumber: normalizeClientValue(
      String(client?.sourceNumber || client?.number || ""),
    ),
    sourceLocation: normalizeClientValue(
      String(client?.sourceLocation || client?.location || ""),
    ),
  };
}

function parseBuyingPrice(row: Record<string, string>) {
  return parseAmount(
    row.buyingPrice ||
      row["Buying Price"] ||
      row.startingPrice ||
      row["Starting Price"] ||
      "0",
  );
}

function buildBulkSmsClientKey(phone: string, name: string, location: string) {
  return [
    normalizeClientValue(phone),
    normalizeClientValue(name),
    normalizeClientValue(location),
  ].join("|");
}

/** True when the value can be normalized into a sendable phone number (never leading 0). */
function hasValidSmsPhone(rawPhone: string | undefined | null) {
  return smsService.isSendablePhone(rawPhone);
}

function personalizeBulkSmsMessage(
  template: string,
  recipient: {
    name?: string;
    phone?: string;
    location?: string;
    contactPerson?: string;
    contactName?: string;
    contactRole?: string;
  },
) {
  const contactName = String(
    recipient.contactName ||
      recipient.contactPerson ||
      recipient.name ||
      "there",
  ).trim();
  const firstName = contactName.split(/\s+/).filter(Boolean)[0] || contactName;
  const clientName = String(recipient.name || "").trim();
  const location = String(recipient.location || "").trim();
  const role = String(recipient.contactRole || "").trim();
  const phone = String(recipient.phone || "").trim();

  return String(template || "")
    .replace(/\{Contact person name\}/gi, contactName)
    .replace(/\{Contact person\}/gi, contactName)
    .replace(/\{contact_person_name\}/gi, contactName)
    .replace(/\{contact_name\}/gi, contactName)
    .replace(/\{name\}/gi, contactName)
    .replace(/\{first_name\}/gi, firstName)
    .replace(/\{First name\}/gi, firstName)
    .replace(/\{client_name\}/gi, clientName)
    .replace(/\{Client name\}/gi, clientName)
    .replace(/\{facility\}/gi, clientName)
    .replace(/\{Facility\}/gi, clientName)
    .replace(/\{location\}/gi, location)
    .replace(/\{Location\}/gi, location)
    .replace(/\{role\}/gi, role)
    .replace(/\{Role\}/gi, role)
    .replace(/\{phone\}/gi, phone);
}

function uniqueStrings(values: string[]) {
  return Array.from(
    new Set(values.map((value) => String(value || "").trim()).filter(Boolean)),
  ).sort((a, b) => a.localeCompare(b));
}

function parseBulkSmsFilterList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return uniqueStrings(
      value.flatMap((entry) => String(entry || "").split(/[;,]/)),
    );
  }
  if (value == null || value === "") return [];
  return uniqueStrings(String(value).split(/[;,]/));
}

export interface BulkSmsAudienceClient {
  key: string
  name: string
  phone: string
  email?: string
  location: string
  contactPerson?: string
  contactRole?: string
  contactName?: string
  branchId?: string
  groupIds?: string[]
  memberKey?: string
  contacts?: Array<{
    role?: string
    name?: string
    phone?: string
    email?: string
    isActive?: boolean
  }>
  quotationsCount: number
  pendingQuotationsCount: number
  quotationNumbers: string[]
  quotedProductIds: string[]
  invoicesCount: number
  purchasesValue: number
  lastPurchaseAt?: Date
  sources: string[]
}

function getTenantFromRequest(req: AuthenticatedRequest | any) {
  const candidates = [
    req?.query?.orgId,
    req?.query?.tenantId,
    req?.body?.orgId,
    req?.body?.tenantId,
    req?.headers?.["x-org-id"],
    req?.headers?.["x-tenant-id"],
    req?.headers?.["x-tenantid"],
  ];

  for (const candidate of candidates) {
    const value = String(candidate || "").trim();
    if (value) return value;
  }

  return undefined;
}

function resolvePublicApiBaseUrl(req: AuthenticatedRequest | any) {
  if (process.env.API_URL) return process.env.API_URL;
  const forwardedProto = String(
    req?.headers?.["x-forwarded-proto"] || req?.protocol || "http",
  )
    .split(",")[0]
    .trim();
  const host = String(
    req?.headers?.["x-forwarded-host"] || req?.headers?.host || "",
  )
    .split(",")[0]
    .trim();
  if (host) return `${forwardedProto}://${host}`;
  return process.env.NODE_ENV === "production"
    ? "https://backend.codewithseth.co.ke"
    : "http://localhost:5010";
}

function getFirstAndLastName(fullName?: string) {
  const value = String(fullName || "").trim();
  if (!value) return { firstName: "Client", lastName: "User" };
  const parts = value.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return { firstName: parts[0], lastName: "User" };
  return {
    firstName: parts[0],
    lastName: parts.slice(1).join(" "),
  };
}

async function ensureWebsitePortalUser(orgId: string, payload: any) {
  const email = String(payload?.email || "").trim().toLowerCase();
  if (!email) return null;

  const existingUser = await User.findOne({ org_id: orgId, email }).lean();
  if (existingUser) return existingUser;

  const { firstName, lastName } = getFirstAndLastName(payload?.name || payload?.fullName);
  const tempPassword = crypto.randomBytes(12).toString("base64url");
  const passwordHash = await bcrypt.hash(tempPassword, 10);

  const createdUser = await User.create({
    org_id: orgId,
    firstName,
    lastName,
    email,
    password: passwordHash,
    role: "portal_client",
    phone: String(payload?.phone || "").trim() || undefined,
    status: "active",
  });

  try {
    await emailService.sendEmail({
      to: email,
      subject: "Your client portal login",
      companyId: orgId,
      mailKey: "stock",
      html: `<p>Hello ${firstName},</p><p>Your client portal account is ready. Use this one-time password and change it after you sign in:</p><p><strong>${tempPassword}</strong></p>`,
    });
  } catch {
    // Account still exists even if the welcome email fails.
  }

  return createdUser;
}

function hasValidEmail(raw?: string | null) {
  return Boolean(extractMarketingEmail(raw || ""));
}

function upsertBulkSmsClient(
  map: Map<string, BulkSmsAudienceClient>,
  client: {
    name?: string;
    number?: string;
    email?: string;
    location?: string;
    contactPerson?: string;
    branchId?: string;
  },
  source: string,
  mode: "sms" | "email" = "sms"
) {
  const phone = String(client?.number || "").trim();
  const name = String(client?.name || "").trim();
  const location = String(client?.location || "").trim();
  const email = extractMarketingEmail(client?.email || "");
  
  if (mode === "sms" && !hasValidSmsPhone(phone)) return null;
  if (mode === "email" && !hasValidEmail(email)) return null;
  if (!name) return null;

  const key = buildBulkSmsClientKey(mode === "sms" ? phone : email, name, location);
  const existing = map.get(key);
  if (existing) {
    if (client?.contactPerson && !existing.contactPerson)
      existing.contactPerson = String(client.contactPerson).trim();
    if (client?.branchId && !existing.branchId)
      existing.branchId = String(client.branchId).trim();
    if (mode === "sms" && email && !existing.email)
      existing.email = email;
    if (mode === "email" && phone && !existing.phone)
      existing.phone = phone;
    if (!existing.sources.includes(source)) existing.sources.push(source);
    return existing;
  }

  const row: BulkSmsAudienceClient = {
    key,
    name,
    phone,
    email,
    location,
    contactPerson: client?.contactPerson
      ? String(client.contactPerson).trim()
      : undefined,
    branchId: client?.branchId ? String(client.branchId).trim() : undefined,
    quotationsCount: 0,
    pendingQuotationsCount: 0,
    quotationNumbers: [],
    quotedProductIds: [],
    invoicesCount: 0,
    purchasesValue: 0,
    sources: [source],
  };
  map.set(key, row);
  return row;
}

export async function buildBulkSmsAudience(
  orgId: string,
  filters: Record<string, any> = {},
  mode: "sms" | "email" = "sms"
) {
  const [savedClients, quotations, invoices, sales] = await Promise.all([
    StockClient.find({ org_id: orgId }).lean(),
    StockQuotation.find({ org_id: orgId })
      .select(
        "client quotationNumber status subTotal createdAt items.productId",
      )
      .lean(),
    StockInvoice.find({ org_id: orgId, status: { $ne: "cancelled" } })
      .select("client invoiceNumber quotationNumber subTotal createdAt")
      .lean(),
    StockSale.find({ org_id: orgId, isWalkInClient: { $ne: true } })
      .select(
        "buyerName buyerNumber buyerLocation quantitySold soldPrice createdAt",
      )
      .lean(),
  ]);

  const map = new Map<string, BulkSmsAudienceClient>();

  savedClients.forEach((client: any) => {
    const row = upsertBulkSmsClient(
      map,
      {
        name: client.sourceName || client.legalName,
        number: client.sourceNumber,
        email: client.email,
        location: client.sourceLocation,
        contactPerson: client.contactPerson,
        branchId: String(client.branchId || ""),
      },
      "saved_client",
      mode
    );
    if (!row) return;
    row.contacts = Array.isArray(client.contacts) ? client.contacts : [];
    row.groupIds = Array.isArray(client.groupIds)
      ? client.groupIds.map((id: any) => String(id))
      : [];
    row.memberKey = buildClientMemberKey(
      client.sourceName || client.legalName || "",
      client.sourceNumber || "",
      client.sourceLocation || "",
    );
    if (!row.contactPerson && client.contactPerson) {
      row.contactPerson = String(client.contactPerson);
    }
  });

  quotations.forEach((quotation: any) => {
    const row = upsertBulkSmsClient(map, quotation.client, "quotation", mode);
    if (!row) return;
    row.quotationsCount += 1;
    if (quotation.status === "draft" || quotation.status === "pending_approval")
      row.pendingQuotationsCount += 1;
    if (
      quotation.quotationNumber &&
      !row.quotationNumbers.includes(quotation.quotationNumber)
    ) {
      row.quotationNumbers.push(quotation.quotationNumber);
    }
    if (quotation.items && Array.isArray(quotation.items)) {
      quotation.items.forEach((item: any) => {
        if (
          item.productId &&
          !row.quotedProductIds.includes(String(item.productId))
        ) {
          row.quotedProductIds.push(String(item.productId));
        }
      });
    }
  });

  invoices.forEach((invoice: any) => {
    const row = upsertBulkSmsClient(map, invoice.client, "invoice", mode);
    if (!row) return;
    row.invoicesCount += 1;
    row.purchasesValue += Number(invoice.subTotal || 0);
    const createdAt = invoice.createdAt ? new Date(invoice.createdAt) : null;
    if (createdAt && !Number.isNaN(createdAt.getTime())) {
      if (!row.lastPurchaseAt || createdAt > row.lastPurchaseAt)
        row.lastPurchaseAt = createdAt;
    }
    if (
      invoice.quotationNumber &&
      !row.quotationNumbers.includes(invoice.quotationNumber)
    ) {
      row.quotationNumbers.push(invoice.quotationNumber);
    }
  });

  sales.forEach((sale: any) => {
    const row = upsertBulkSmsClient(
      map,
      {
        name: sale.buyerName,
        number: sale.buyerNumber,
        location: sale.buyerLocation,
      },
      "sale",
      mode
    );
    if (!row) return;
    row.invoicesCount += 1;
    row.purchasesValue +=
      Number(sale.soldPrice || 0) * Number(sale.quantitySold || 0);
    const createdAt = sale.createdAt ? new Date(sale.createdAt) : null;
    if (createdAt && !Number.isNaN(createdAt.getTime())) {
      if (!row.lastPurchaseAt || createdAt > row.lastPurchaseAt)
        row.lastPurchaseAt = createdAt;
    }
  });

  const search = String(filters.search || "")
    .trim()
    .toLowerCase();
  const audienceType = String(filters.audienceType || "all");
  const region = String(filters.region || "")
    .trim()
    .toLowerCase();
  const contactRolesFilter = uniqueStrings([
    ...parseBulkSmsFilterList(filters.contactRoles),
    ...parseBulkSmsFilterList(filters.contactRole),
  ]).map((role) => role.toLowerCase());
  const groupIdsFilter = uniqueStrings([
    ...parseBulkSmsFilterList(filters.groupIds),
    ...parseBulkSmsFilterList(filters.groupId),
  ]);
  const quotationProductId = String(filters.quotationProductId || "").trim();
  const quotationCategoryId = String(
    filters.quotationCategoryId || filters.categoryId || "",
  ).trim();
  const branchId = String(filters.branchId || "").trim();
  const inactiveDays = Math.max(1, Number(filters.inactiveDays || 90));
  const exhibitionId = String(filters.exhibitionId || "").trim();
  const inactiveCutoff = new Date();
  inactiveCutoff.setDate(inactiveCutoff.getDate() - inactiveDays);

  let clients = Array.from(map.values());

  if (region) {
    clients = clients.filter((client) =>
      client.location.toLowerCase().includes(region),
    );
  }

  if (groupIdsFilter.length > 0) {
    const groups = await StockClientGroup.find({
      _id: { $in: groupIdsFilter },
      org_id: orgId,
    })
      .select("memberKeys")
      .lean();
    const memberKeys = new Set(
      groups.flatMap((group) =>
        (group?.memberKeys || []).map((key) => String(key).toLowerCase()),
      ),
    );
    const groupIdSet = new Set(groupIdsFilter);
    clients = clients.filter((client) => {
      if ((client.groupIds || []).some((id) => groupIdSet.has(id))) return true;
      if (client.memberKey && memberKeys.has(client.memberKey)) return true;
      return false;
    });
  }

  if (audienceType === "pending_quotations") {
    clients = clients.filter((client) => client.pendingQuotationsCount > 0);
  } else if (audienceType === "quotation_product") {
    const allowedProductIds = new Set<string>();

    if (quotationProductId) {
      allowedProductIds.add(quotationProductId);
    } else if (quotationCategoryId) {
      const productsInCategory = await StockProduct.find({
        org_id: orgId,
        category: quotationCategoryId,
      })
        .select("_id")
        .lean();
      for (const product of productsInCategory) {
        allowedProductIds.add(String(product._id));
      }
    }

    clients =
      allowedProductIds.size > 0
        ? clients.filter((client) =>
            client.quotedProductIds.some((id) => allowedProductIds.has(id)),
          )
        : [];
  } else if (audienceType === "branch") {
    clients = branchId
      ? clients.filter((client) => client.branchId === branchId)
      : [];
  } else if (audienceType === "inactive") {
    clients = clients.filter(
      (client) =>
        !client.lastPurchaseAt || client.lastPurchaseAt < inactiveCutoff,
    );
  } else if (audienceType === "exhibition") {
    // Override the generic sales/invoices map entirely and fetch directly from exhibition leads
    const ExhibitionLead = mongoose.model("ExhibitionLead")
    let leadQuery: any = { org_id: orgId }
    if (exhibitionId) leadQuery.exhibitionId = exhibitionId
    
    const rawLeads = await ExhibitionLead.find(leadQuery).lean()
    const exhibitionClients: BulkSmsAudienceClient[] = []
    
    for (const lead of rawLeads as any[]) {
      const phone = String(lead.phoneNumber || "").trim()
      const email = extractMarketingEmail(lead.email || "")
      if (mode === "sms" && !hasValidSmsPhone(phone)) continue
      if (mode === "email" && !hasValidEmail(email)) continue
      
      const facilityName = String(lead.facility || "Unknown").trim()
      const location = String(lead.location || "Unknown").trim()
      const contactName = String(lead.name || "Unknown").trim()
      const roleLabel = String(lead.role || "Lead").trim()
      
      exhibitionClients.push({
        key: buildBulkSmsClientKey(mode === "sms" ? phone : email, facilityName, location),
        name: facilityName,
        phone,
        email,
        location,
        contactPerson: contactName,
        contactName,
        contactRole: roleLabel,
        branchId: "",
        quotationsCount: 0,
        pendingQuotationsCount: 0,
        quotationNumbers: [],
        quotedProductIds: [],
        invoicesCount: 0,
        purchasesValue: 0,
        sources: ["exhibition_lead"],
      })
    }
    
    clients = exhibitionClients
  }

  if (search) {
    clients = clients.filter((client) =>
      [
        client.name,
        client.phone,
        client.location,
        client.contactPerson || "",
        client.quotationNumbers.join(" "),
        ...(client.contacts || []).flatMap((contact) => [
          contact.role || "",
          contact.name || "",
          contact.phone || "",
        ]),
      ]
        .join(" ")
        .toLowerCase()
        .includes(search),
    );
  }

  // Expand to contact-person recipients when one or more roles are selected
  // (e.g. Lab Technicians + Directors across selected groups/regions).
  if (contactRolesFilter.length > 0) {
    const expanded: BulkSmsAudienceClient[] = [];
    for (const facility of clients) {
      const matchingContacts = (facility.contacts || []).filter((contact) => {
        const role = String(contact.role || "")
          .trim()
          .toLowerCase();
        return contactRolesFilter.some(
          (selected) => role === selected || role.includes(selected),
        );
      });

      for (const contact of matchingContacts) {
        const contactName = String(contact.name || "").trim();
        const phone = String(contact.phone || "").trim();
        const email = extractMarketingEmail(contact.email || "");
        
        if (mode === "sms" && !hasValidSmsPhone(phone)) continue;
        if (mode === "email" && !hasValidEmail(email)) continue;
        if (!contactName) continue;

        const roleLabel = String(contact.role || "").trim();
        expanded.push({
          ...facility,
          key: [
            buildBulkSmsClientKey(mode === "sms" ? phone : email, facility.name, facility.location),
            normalizeClientValue(roleLabel),
            normalizeClientValue(contactName),
          ].join("|"),
          phone,
          email,
          contactPerson: contactName,
          contactName,
          contactRole: roleLabel,
          sources: uniqueStrings([...(facility.sources || []), "contact"]),
        });
      }
    }
    clients = expanded;
  }

  // Final safety: never list / send to recipients without a valid endpoint.
  if (mode === "sms") {
    clients = clients.filter((client) => hasValidSmsPhone(client.phone));
  } else {
    clients = clients.filter((client) => hasValidEmail(client.email));
  }

  clients = clients.sort((a, b) => {
    const byName = a.name.localeCompare(b.name);
    if (byName !== 0) return byName;
    return String(a.contactName || a.contactPerson || "").localeCompare(
      String(b.contactName || b.contactPerson || ""),
    );
  });

  const allFacilityContacts = Array.from(map.values()).flatMap(
    (client) => client.contacts || [],
  );
  const contactRoles = uniqueStrings([
    ...DEFAULT_CONTACT_ROLES,
    ...allFacilityContacts.map((contact) => String(contact.role || "")),
  ]);

  return {
    clients: clients.map((client) => ({
      key: client.key,
      name: client.name,
      phone: client.phone,
      email: client.email,
      location: client.location,
      contactPerson: client.contactPerson,
      contactRole: client.contactRole,
      contactName: client.contactName,
      quotationsCount: client.quotationsCount,
      pendingQuotationsCount: client.pendingQuotationsCount,
      quotationNumbers: uniqueStrings(client.quotationNumbers),
      invoicesCount: client.invoicesCount,
      purchasesValue: client.purchasesValue,
      lastPurchaseAt: client.lastPurchaseAt,
      sources: uniqueStrings(client.sources),
    })),
    meta: {
      total: clients.length,
      regions: uniqueStrings(
        Array.from(map.values()).map((client) => client.location),
      ),
      quotationNumbers: uniqueStrings(
        Array.from(map.values()).flatMap((client) => client.quotationNumbers),
      ),
      contactRoles,
    },
  };
}

function splitPhoneList(raw: string) {
  return Array.from(
    new Set(
      String(raw || "")
        .split(/[\n,;]+/g)
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  );
}

function parseCsvLine(line: string): string[] {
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

    if (char === "," && !inQuotes) {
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
  const normalized = String(content || "").replace(/^\uFEFF/, "");
  if (!normalized.trim()) return [];

  const rows: string[][] = [];
  let cell = "";
  let row: string[] = [];
  let inQuotes = false;

  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index];
    const next = normalized[index + 1];

    if (char === '"') {
      if (inQuotes && next === '"') {
        cell += '"';
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }

    if (char === "," && !inQuotes) {
      row.push(cell.trim());
      cell = "";
      continue;
    }

    if ((char === "\n" || char === "\r") && !inQuotes) {
      if (char === "\r" && next === "\n") index += 1;
      row.push(cell.trim());
      cell = "";
      if (row.some((value) => value.length > 0)) rows.push(row);
      row = [];
      continue;
    }

    cell += char;
  }

  row.push(cell.trim());
  if (row.some((value) => value.length > 0)) rows.push(row);

  if (rows.length < 1) return [];

  const headers = rows[0].map((header) => header.trim()).filter(Boolean);
  if (!headers.length) return [];

  return rows.slice(1).map((values) => {
    const record: Record<string, string> = {};
    headers.forEach((header, headerIndex) => {
      record[header] = values[headerIndex] ?? "";
    });
    return record;
  });
}

function parseAmount(value: string): number {
  const normalized = String(value || "")
    .replace(/,/g, "")
    .replace(/\s/g, "")
    .replace(/[^0-9.-]/g, "");
  const numeric = Number(normalized);
  return Number.isFinite(numeric) ? numeric : 0;
}

function parseDate(value: string): Date {
  const input = String(value || "").trim();
  if (!input) return new Date();

  if (/^\d{2}\/\d{2}\/\d{4}$/.test(input)) {
    const [day, month, year] = input.split("/").map((n) => Number(n));
    return new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
  }

  const date = new Date(input);
  if (Number.isNaN(date.getTime())) return new Date();
  return date;
}

function buildPackagingTaskContext(invoice: any) {
  const invoiceNumber = String(invoice?.invoiceNumber || "").trim();
  const clientName =
    String(invoice?.client?.name || "Client").trim() || "Client";
  const itemCount = Array.isArray(invoice?.items) ? invoice.items.length : 0;
  const packedCount = Array.isArray(invoice?.dispatch?.packingItems)
    ? invoice.dispatch.packingItems.filter(
        (item: any) =>
          Number(item.packedQuantity || 0) >=
          Number(item.requiredQuantity || 0),
      ).length
    : 0;

  return {
    title: `Packaging duty: ${invoiceNumber}`,
    description: `Pack items for ${clientName}. Invoice ${invoiceNumber} has ${itemCount} item line(s). Packed lines: ${packedCount}/${itemCount}.`,
  };
}

async function upsertPackagingDutyTask(params: {
  orgId: string;
  invoice: any;
  assignedToUserId: string;
  assignedByUserId: string;
  status: "pending" | "in_progress" | "completed";
}) {
  const { orgId, invoice, assignedToUserId, assignedByUserId, status } = params;
  const context = buildPackagingTaskContext(invoice);
  const dueDate = invoice?.dispatch?.assignedAt
    ? new Date(invoice.dispatch.assignedAt)
    : new Date();

  const task = await Task.findOneAndUpdate(
    {
      org_id: orgId,
      related_entity_type: "invoice",
      related_entity_id: String(invoice._id),
      is_packaging_duty: true,
    },
    {
      $set: {
        title: context.title,
        description: context.description,
        assigned_to: String(assignedToUserId),
        assigned_by: String(assignedByUserId),
        priority: "high",
        status,
        due_date: dueDate,
        related_entity_type: "invoice",
        related_entity_id: String(invoice._id),
        source_label: "Packaging",
        source_status: String(invoice?.dispatch?.status || "assigned"),
        is_packaging_duty: true,
        notes:
          status === "completed"
            ? "Packing completed from dispatch workflow"
            : undefined,
        completed_at: status === "completed" ? new Date() : undefined,
      },
      $setOnInsert: {
        org_id: orgId,
      },
    },
    { upsert: true, new: true },
  );

  return task;
}

function buildInvoicePaymentSummary(
  invoice: any,
  invoicePayments: any[],
  extras?: { debitTotal?: number; creditTotal?: number },
) {
  const sortedPayments = [...invoicePayments].sort(
    (a, b) =>
      new Date(b.paidAt || b.createdAt || 0).getTime() -
      new Date(a.paidAt || a.createdAt || 0).getTime(),
  );
  const paidAmount = sortedPayments.reduce(
    (sum, payment) => sum + Number(payment.amount || 0),
    0,
  );
  const subTotal = Number(
    invoice?.grandTotal ?? invoice?.subTotal ?? 0,
  );
  const debitTotal = Number(extras?.debitTotal || 0);
  const creditTotal = Number(extras?.creditTotal || 0);
  const balanceRemaining = Math.max(
    0,
    Number((subTotal + debitTotal - creditTotal - paidAmount).toFixed(2)),
  );
  const lastPayment = sortedPayments[0] || null;

  let nextPaymentDate: string | undefined = undefined;
  if (balanceRemaining > 0) {
    const base = lastPayment
      ? new Date(lastPayment.paidAt || lastPayment.createdAt || Date.now())
      : new Date(invoice.createdAt || Date.now());
    const next = new Date(base.getTime() + 30 * 24 * 60 * 60 * 1000);
    nextPaymentDate = next.toISOString();
  }

  return {
    ...invoice,
    subTotal,
    paidAmount: Number(paidAmount.toFixed(2)),
    debitTotal: Number(debitTotal.toFixed(2)),
    creditTotal: Number(creditTotal.toFixed(2)),
    balanceRemaining,
    paymentCount: sortedPayments.length,
    lastPayment,
    payments: sortedPayments,
    nextPaymentDate,
  };
}

function canManageDispatchForInvoice(req: AuthenticatedRequest, invoice: any) {
  const userId = String(req.user?.userId || "");
  if (!userId) return false;
  if (isAdminRole(req.user?.role)) return true;
  return String(invoice?.dispatch?.assignedToUserId || "") === userId;
}

function computePackingCompletion(
  packingItems: Array<{ requiredQuantity: number; packedQuantity: number }>,
) {
  if (!packingItems.length) return false;
  return packingItems.every(
    (item) =>
      Number(item.packedQuantity || 0) >= Number(item.requiredQuantity || 0),
  );
}

function withOptionalDispatchObjects(baseDispatch: any, sourceDispatch: any) {
  const nextDispatch: any = { ...baseDispatch };
  if (sourceDispatch?.courier) nextDispatch.courier = sourceDispatch.courier;
  if (sourceDispatch?.delivery) nextDispatch.delivery = sourceDispatch.delivery;
  if (sourceDispatch?.transportMeans)
    nextDispatch.transportMeans = sourceDispatch.transportMeans;
  if (sourceDispatch?.dispatchedAt)
    nextDispatch.dispatchedAt = sourceDispatch.dispatchedAt;
  if (sourceDispatch?.dispatchedByUserId)
    nextDispatch.dispatchedByUserId = sourceDispatch.dispatchedByUserId;
  return nextDispatch;
}

async function sendLowStockAlert(product: any, orgId: string) {
  if (product.currentQuantity > product.minAlertQuantity) return;

  const recipients = await User.find({
    org_id: orgId,
    role: { $in: ADMIN_ROLES },
    status: "active",
  })
    .select("email firstName")
    .lean();

  if (!recipients.length) return;

  const company = await Company.findById(orgId)
    .select("name logo primaryColor customDomain")
    .lean();
  const primaryColor = (company as any)?.primaryColor || "#3b82f6";
  const logoUrl = companyIconUrl(company);
  const companyName = (company as any)?.name || "Company";
  const stockPercentage = Math.round(
    (product.currentQuantity / product.minAlertQuantity) * 100,
  );

  const subject = `Low stock alert: ${product.name}`;
  const html = renderCompanyBrandedEmail({
    title: `Low stock — ${product.name}`,
    preheader: `${product.name} is below the minimum alert threshold`,
    headline: "Low stock alert",
    subtitle: product.name,
    companyName,
    logoUrl,
    accentColor: "#f97316",
    bodyHtml: `
      <p style="margin:0 0 12px;">Hello Team,</p>
      ${renderCalloutBox(
        `<p style="margin:0;font-size:14px;"><strong>${product.name}</strong> has fallen below the minimum alert threshold and needs attention.</p>`,
        "warn",
        "#f97316",
      )}
      ${renderInfoPanel("Stock details", [
        { label: "Product", value: product.name },
        { label: "Current quantity", value: `${product.currentQuantity} units` },
        { label: "Alert threshold", value: `${product.minAlertQuantity} units` },
        { label: "Stock level", value: `${stockPercentage}% of threshold` },
      ])}
      <p style="margin:0;color:${ELEVATE_EMAIL.muted};font-size:14px;">Please restock this product as soon as possible to avoid inventory shortages.</p>`,
  });

  await Promise.all(
    recipients.map((recipient) =>
      emailService.sendEmail({
        to: recipient.email,
        subject,
        html,
        companyId: orgId,
        mailKey: "stock",
      }),
    ),
  );
}

function toDateKey(date: Date) {
  return date.toISOString().slice(0, 10);
}

const DEFAULT_DISPATCH_SMS_TEMPLATE = [
  "Hello {{clientName}}, your package for invoice {{invoiceNumber}} (DN {{deliveryNoteNumber}}) has been dispatched.",
  "Courier: {{courierName}} ({{courierContactNumber}}).",
  "For inquiries, call office: {{officeContactNumber}}.",
  "Thank you.",
].join(" ");

const DEFAULT_DELIVERY_SMS_TEMPLATE = [
  "Hello {{clientName}}, thank you for confirming delivery of invoice {{invoiceNumber}} (DN {{deliveryNoteNumber}}).",
  "We appreciate your business and hope everything arrived in good condition.",
  "For any support, call {{officeContactNumber}}.",
].join(" ");

function renderDispatchMessageTemplate(
  template: string,
  data: {
    clientName: string;
    invoiceNumber: string;
    deliveryNoteNumber: string;
    courierName: string;
    courierContactNumber: string;
    officeContactNumber: string;
    arrivalTime?: string;
    deliveryCondition?: string;
    deliveryNote?: string;
  },
) {
  return template
    .replace(/\{\{\s*clientName\s*\}\}/g, data.clientName)
    .replace(/\{\{\s*invoiceNumber\s*\}\}/g, data.invoiceNumber)
    .replace(/\{\{\s*deliveryNoteNumber\s*\}\}/g, data.deliveryNoteNumber)
    .replace(/\{\{\s*courierName\s*\}\}/g, data.courierName)
    .replace(/\{\{\s*courierContactNumber\s*\}\}/g, data.courierContactNumber)
    .replace(/\{\{\s*officeContactNumber\s*\}\}/g, data.officeContactNumber)
    .replace(/\{\{\s*arrivalTime\s*\}\}/g, data.arrivalTime || "")
    .replace(/\{\{\s*deliveryCondition\s*\}\}/g, data.deliveryCondition || "")
    .replace(/\{\{\s*deliveryNote\s*\}\}/g, data.deliveryNote || "");
}

function buildDispatchClientMessage(params: {
  clientName?: string;
  invoiceNumber: string;
  deliveryNoteNumber: string;
  courierName: string;
  courierContactNumber: string;
  officeContactNumber: string;
  messageTemplate?: string;
}) {
  const data = {
    clientName: String(params.clientName || "Client").trim() || "Client",
    invoiceNumber: String(params.invoiceNumber || "").trim(),
    deliveryNoteNumber: String(params.deliveryNoteNumber || "").trim(),
    courierName: String(params.courierName || "").trim(),
    courierContactNumber: String(params.courierContactNumber || "").trim(),
    officeContactNumber: String(params.officeContactNumber || "").trim(),
  };

  const template =
    String(params.messageTemplate || DEFAULT_DISPATCH_SMS_TEMPLATE).trim() ||
    DEFAULT_DISPATCH_SMS_TEMPLATE;
  return renderDispatchMessageTemplate(template, data)
    .replace(/\s+/g, " ")
    .trim();
}

function buildDeliveryClientMessage(params: {
  clientName?: string;
  invoiceNumber: string;
  deliveryNoteNumber: string;
  courierName: string;
  courierContactNumber: string;
  officeContactNumber: string;
  arrivalTime?: Date | string;
  deliveryCondition?: string;
  deliveryNote?: string;
  messageTemplate?: string;
}) {
  const arrivalDate = params.arrivalTime ? new Date(params.arrivalTime) : null;
  const arrivalTime =
    arrivalDate && !Number.isNaN(arrivalDate.getTime())
      ? arrivalDate.toLocaleString("en-KE", { timeZone: "Africa/Nairobi" })
      : "";

  const data = {
    clientName: String(params.clientName || "Client").trim() || "Client",
    invoiceNumber: String(params.invoiceNumber || "").trim(),
    deliveryNoteNumber: String(params.deliveryNoteNumber || "").trim(),
    courierName: String(params.courierName || "").trim(),
    courierContactNumber: String(params.courierContactNumber || "").trim(),
    officeContactNumber: String(params.officeContactNumber || "").trim(),
    arrivalTime,
    deliveryCondition: String(params.deliveryCondition || "")
      .replace("_", " ")
      .trim(),
    deliveryNote: String(params.deliveryNote || "").trim(),
  };

  const template =
    String(params.messageTemplate || DEFAULT_DELIVERY_SMS_TEMPLATE).trim() ||
    DEFAULT_DELIVERY_SMS_TEMPLATE;
  return renderDispatchMessageTemplate(template, data)
    .replace(/\s+/g, " ")
    .trim();
}

async function sendDispatchNotificationForInvoice(params: {
  orgId: string;
  userId: string;
  invoice: any;
}) {
  const { orgId, userId, invoice } = params;

  if (!invoice?.dispatch?.courier) {
    return {
      attempted: false,
      success: false,
      message: "Courier details are missing on dispatch",
    };
  }

  const company = await Company.findById(orgId)
    .select("name phone dispatchSmsSettings")
    .lean();
  const officeNumber = String(
    company?.dispatchSmsSettings?.officePhone ||
      company?.phone ||
      process.env.DISPATCH_OFFICE_NUMBER ||
      "",
  ).trim();
  const smsSenderName = String(
    company?.dispatchSmsSettings?.smsSenderName ||
      company?.name ||
      process.env.WEBSMS_DEFAULT_SENDER_NAME ||
      "YourCompany",
  ).trim();
  const dispatchTemplate = String(
    company?.dispatchSmsSettings?.messageTemplate ||
      DEFAULT_DISPATCH_SMS_TEMPLATE,
  ).trim();
  const clientNumber = String(invoice?.client?.number || "").trim();

  if (!clientNumber) {
    return {
      attempted: false,
      success: false,
      message: "Client phone number is missing on invoice",
    };
  }

  if (!officeNumber) {
    return {
      attempted: false,
      success: false,
      message:
        "Office phone number is missing (company.phone or DISPATCH_OFFICE_NUMBER)",
    };
  }

  const message = buildDispatchClientMessage({
    clientName: invoice.client?.name,
    invoiceNumber: invoice.invoiceNumber,
    deliveryNoteNumber: invoice.deliveryNoteNumber,
    courierName: invoice.dispatch.courier.name,
    courierContactNumber: invoice.dispatch.courier.contactNumber,
    officeContactNumber: officeNumber,
    messageTemplate: dispatchTemplate,
  });

  const notification = await DispatchNotification.create({
    org_id: orgId,
    invoiceId: String(invoice._id),
    invoiceNumber: invoice.invoiceNumber,
    clientName: invoice.client?.name,
    clientNumber,
    courierName: invoice.dispatch.courier.name,
    courierContactNumber: invoice.dispatch.courier.contactNumber,
    officeContactNumber: officeNumber,
    message,
    provider: "websms",
    notificationType: "dispatch",
    status: "queued",
    attempts: 0,
    createdBy: String(userId),
  });

  const smsResult = await smsService.sendDispatchSms({
    to: clientNumber,
    message,
    senderName: smsSenderName,
  });

  const now = new Date();
  if (smsResult.success) {
    await DispatchNotification.updateOne(
      { _id: notification._id },
      {
        $set: {
          status: "sent",
          sentAt: now,
          lastAttemptAt: now,
          providerMessageId: smsResult.providerMessageId,
          providerRawResponse: smsResult.providerRawResponse,
        },
        $inc: { attempts: 1 },
        $unset: { errorMessage: 1 },
      },
    );
    return {
      attempted: true,
      success: true,
      message: "Dispatch SMS sent to client",
      notificationId: String(notification._id),
    };
  }

  await DispatchNotification.updateOne(
    { _id: notification._id },
    {
      $set: {
        status: "failed",
        lastAttemptAt: now,
        errorMessage: smsResult.error,
        providerRawResponse: smsResult.providerRawResponse,
      },
      $inc: { attempts: 1 },
    },
  );

  console.error("Dispatch SMS failed", {
    orgId,
    invoiceId: String(invoice?._id || ""),
    invoiceNumber: String(invoice?.invoiceNumber || ""),
    clientNumber,
    error: smsResult.error,
    providerRawResponse: smsResult.providerRawResponse,
  });

  return {
    attempted: true,
    success: false,
    message: smsResult.error || "Failed to send dispatch SMS",
    notificationId: String(notification._id),
  };
}

async function sendDeliveryNotificationForInvoice(params: {
  orgId: string;
  userId: string;
  invoice: any;
}) {
  const { orgId, userId, invoice } = params;

  if (!invoice?.dispatch?.courier) {
    return {
      attempted: false,
      success: false,
      message: "Courier details are missing on dispatch",
    };
  }

  const company = await Company.findById(orgId)
    .select("name phone dispatchSmsSettings customDomain")
    .lean();
  const officeNumber = String(
    company?.dispatchSmsSettings?.officePhone ||
      company?.phone ||
      process.env.DISPATCH_OFFICE_NUMBER ||
      "",
  ).trim();
  const smsSenderName = String(
    company?.dispatchSmsSettings?.smsSenderName ||
      company?.name ||
      process.env.WEBSMS_DEFAULT_SENDER_NAME ||
      "YourCompany",
  ).trim();
  const deliveryTemplate = String(
    company?.dispatchSmsSettings?.deliveryMessageTemplate ||
      DEFAULT_DELIVERY_SMS_TEMPLATE,
  ).trim();
  const clientNumber = String(invoice?.client?.number || "").trim();

  if (!clientNumber) {
    return {
      attempted: false,
      success: false,
      message: "Client phone number is missing on invoice",
    };
  }

  if (!officeNumber) {
    return {
      attempted: false,
      success: false,
      message:
        "Office phone number is missing (company.phone or DISPATCH_OFFICE_NUMBER)",
    };
  }

  const delivery = invoice.dispatch?.delivery || {};
  let message = buildDeliveryClientMessage({
    clientName: invoice.client?.name,
    invoiceNumber: invoice.invoiceNumber,
    deliveryNoteNumber: invoice.deliveryNoteNumber,
    courierName: invoice.dispatch.courier.name,
    courierContactNumber: invoice.dispatch.courier.contactNumber,
    officeContactNumber: officeNumber,
    arrivalTime: delivery.arrivalTime || delivery.confirmedAt,
    deliveryCondition: delivery.condition,
    deliveryNote: delivery.note,
    messageTemplate: deliveryTemplate,
  });

  const feedbackLink = `${companyAppOrigin(undefined, company)}/feedback/delivery/${invoice._id}`;
  message = `${message} Please rate our service: ${feedbackLink}`;

  const notification = await DispatchNotification.create({
    org_id: orgId,
    invoiceId: String(invoice._id),
    invoiceNumber: invoice.invoiceNumber,
    clientName: invoice.client?.name,
    clientNumber,
    courierName: invoice.dispatch.courier.name,
    courierContactNumber: invoice.dispatch.courier.contactNumber,
    officeContactNumber: officeNumber,
    message,
    provider: "websms",
    notificationType: "delivery",
    status: "queued",
    attempts: 0,
    createdBy: String(userId),
  });

  const smsResult = await smsService.sendDispatchSms({
    to: clientNumber,
    message,
    senderName: smsSenderName,
  });

  const now = new Date();
  if (smsResult.success) {
    await DispatchNotification.updateOne(
      { _id: notification._id },
      {
        $set: {
          status: "sent",
          sentAt: now,
          lastAttemptAt: now,
          providerMessageId: smsResult.providerMessageId,
          providerRawResponse: smsResult.providerRawResponse,
        },
        $inc: { attempts: 1 },
        $unset: { errorMessage: 1 },
      },
    );
    return {
      attempted: true,
      success: true,
      message: "Delivery thank-you SMS sent to client",
      notificationId: String(notification._id),
    };
  }

  await DispatchNotification.updateOne(
    { _id: notification._id },
    {
      $set: {
        status: "failed",
        lastAttemptAt: now,
        errorMessage: smsResult.error,
        providerRawResponse: smsResult.providerRawResponse,
      },
      $inc: { attempts: 1 },
    },
  );

  console.error("Delivery SMS failed", {
    orgId,
    invoiceId: String(invoice?._id || ""),
    invoiceNumber: String(invoice?.invoiceNumber || ""),
    clientNumber,
    error: smsResult.error,
    providerRawResponse: smsResult.providerRawResponse,
  });

  return {
    attempted: true,
    success: false,
    message: smsResult.error || "Failed to send delivery SMS",
    notificationId: String(notification._id),
  };
}

async function sendExpiryReminderEmail(product: any, orgId: string) {
  if (!product.expiryEnabled || !product.expiryDate) return false;
  if (Number(product.currentQuantity) <= 0) return false;

  const reminderDays = Number.isFinite(Number(product.expiryReminderDays))
    ? Number(product.expiryReminderDays)
    : 7;

  const today = new Date();
  const todayKey = toDateKey(today);
  const expiryDate = new Date(product.expiryDate);

  const reminderDate = new Date(expiryDate);
  reminderDate.setDate(reminderDate.getDate() - Math.max(0, reminderDays));

  if (today < reminderDate) return false;
  if (product.expiryLastReminderOn === todayKey) return false;

  const recipients = await User.find({
    org_id: orgId,
    role: { $in: ADMIN_ROLES },
    status: "active",
  })
    .select("email firstName")
    .lean();

  if (!recipients.length) return false;

  const isExpired = today > expiryDate;
  const daysLeft = Math.ceil(
    (expiryDate.getTime() - today.getTime()) / (1000 * 60 * 60 * 24),
  );

  const company = await Company.findById(orgId)
    .select("name logo primaryColor customDomain")
    .lean();
  const primaryColor = (company as any)?.primaryColor || "#ef4444";
  const logoUrl = companyIconUrl(company);
  const companyName = (company as any)?.name || "Company";

  const subject = isExpired
    ? `Expired stock alert: ${product.name}`
    : `Expiry reminder: ${product.name} (${Math.max(daysLeft, 0)} day(s) left)`;

  const headerColor = isExpired ? "#dc2626" : "#ea580c";

  const html = renderCompanyBrandedEmail({
    title: isExpired ? `Expired stock — ${product.name}` : `Expiry reminder — ${product.name}`,
    preheader: isExpired
      ? `${product.name} has passed its expiry date`
      : `${product.name} expires in ${Math.max(daysLeft, 0)} day(s)`,
    headline: isExpired ? "Expired stock alert" : "Product expiry reminder",
    subtitle: product.name,
    companyName,
    logoUrl,
    accentColor: headerColor,
    bodyHtml: `
      <p style="margin:0 0 12px;">Hello Team,</p>
      ${renderCalloutBox(
        `<p style="margin:0;font-size:14px;">${
          isExpired
            ? "This product has passed its expiry date and must be removed from stock immediately."
            : "This product is nearing its expiry date and should be prioritized for sale or disposal."
        }</p>`,
        "warn",
        headerColor,
      )}
      ${renderInfoPanel("Product details", [
        { label: "Product", value: product.name },
        { label: "Current quantity", value: `${product.currentQuantity} units` },
        { label: "Expiry date", value: expiryDate.toDateString() },
        {
          label: isExpired ? "Days expired" : "Days until expiry",
          value: `${isExpired ? Math.abs(daysLeft) : Math.max(daysLeft, 0)} day(s)`,
        },
      ])}
      <p style="margin:0;color:${ELEVATE_EMAIL.muted};font-size:14px;">${
        isExpired
          ? "Remove this product from stock immediately to prevent customer dissatisfaction and regulatory issues."
          : "Prioritize selling remaining stock before the expiry date. Consider promotional pricing if needed."
      }</p>`,
  });

  await Promise.all(
    recipients.map((recipient) =>
      emailService.sendEmail({
        to: recipient.email,
        subject,
        html,
        companyId: orgId,
        mailKey: "stock",
      }),
    ),
  );

  product.expiryLastReminderOn = todayKey;
  await product.save();
  return true;
}

export class StockController {
  static async runExpiryReminderCheck() {
    const products = await StockProduct.find({
      expiryEnabled: true,
      expiryDate: { $ne: null },
      currentQuantity: { $gt: 0 },
      isActive: true,
    });

    let remindersSent = 0;
    for (const product of products) {
      const sent = await sendExpiryReminderEmail(product, product.org_id);
      if (sent) remindersSent += 1;
    }

    return { checked: products.length, remindersSent };
  }

  static async checkExpiringProducts(req: AuthenticatedRequest, res: Response) {
    try {
      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({
          success: false,
          message: "Only admin/HR can run expiry checks",
        });
      }

      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const products = await StockProduct.find({
        org_id,
        expiryEnabled: true,
        expiryDate: { $ne: null },
        currentQuantity: { $gt: 0 },
        isActive: true,
      });

      let remindersSent = 0;
      for (const product of products) {
        const sent = await sendExpiryReminderEmail(product, org_id);
        if (sent) remindersSent += 1;
      }

      return res.status(200).json({
        success: true,
        message: "Expiry check completed",
        data: { checked: products.length, remindersSent },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to run expiry checks",
      });
    }
  }

  static createQuotation = QuotationController.createQuotation;
  static getQuotations = QuotationController.getQuotations;
  static updateQuotation = QuotationController.updateQuotation;
  static approveQuotation = QuotationController.approveQuotation;
  static rejectQuotation = QuotationController.rejectQuotation;

  static async getClients(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { page, limit } = parseListPagination(req.query, {
        defaultLimit: 50,
      });
      const query: Record<string, unknown> = { org_id };
      const rx = listSearchRegex(req.query.q);
      if (rx) {
        query.$or = [
          { sourceName: rx },
          { sourceNumber: rx },
          { sourceLocation: rx },
          { legalName: rx },
          { contactPerson: rx },
        ];
      }

      const [profiles, total] = await Promise.all([
        StockClient.find(query)
          .select(
            "sourceName sourceNumber sourceLocation legalName contactPerson email",
          )
          .sort({ updatedAt: -1, createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
        StockClient.countDocuments(query),
      ]);

      const clients = profiles.map((profile: any) => ({
        _id: String(profile._id),
        name: String(profile.sourceName || profile.legalName || "").trim(),
        number: String(profile.sourceNumber || "").trim(),
        location: String(profile.sourceLocation || "").trim(),
        contactPerson: profile.contactPerson,
        email: profile.email,
      }));

      return res.status(200).json({
        success: true,
        data: clients,
        meta: paginationMeta(page, limit, total),
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch clients",
      });
    }
  }

  static async getSavedClients(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { page, limit } = parseListPagination(req.query, {
        defaultLimit: 20,
      });

      const [profiles, total] = await Promise.all([
        StockClient.find({ org_id })
          .select(
            "sourceName sourceNumber sourceLocation legalName contactPerson email contacts groupIds",
          )
          .sort({ updatedAt: -1, createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
        StockClient.countDocuments({ org_id }),
      ]);

      const clients = profiles.map((profile: any) => ({
        key: [
          normalizeClientValue(String(profile.sourceName || "")),
          normalizeClientValue(String(profile.sourceNumber || "")),
          normalizeClientValue(String(profile.sourceLocation || "")),
        ].join("|"),
        _id: String(profile._id),
        name: String(profile.sourceName || profile.legalName || "").trim(),
        number: String(profile.sourceNumber || "").trim(),
        location: String(profile.sourceLocation || "").trim(),
        contactPerson: profile.contactPerson,
        email: profile.email,
        contacts: Array.isArray(profile.contacts) ? profile.contacts : [],
        groupIds: Array.isArray(profile.groupIds) ? profile.groupIds : [],
      }));

      return res.status(200).json({
        success: true,
        data: clients,
        meta: paginationMeta(page, limit, total),
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch saved clients",
      });
    }
  }

  static async getAccountsPosts(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const invoices = await StockInvoice.find({ org_id })
        .sort({ createdAt: -1 })
        .lean();

      const clientKeys = invoices.map((invoice: any) =>
        buildClientSourceKey(invoice.client),
      );
      const uniqueName = [
        ...new Set(clientKeys.map((key) => key.sourceName).filter(Boolean)),
      ];
      const uniqueNumber = [
        ...new Set(clientKeys.map((key) => key.sourceNumber).filter(Boolean)),
      ];
      const uniqueLocation = [
        ...new Set(clientKeys.map((key) => key.sourceLocation).filter(Boolean)),
      ];

      const profiles = await StockClient.find({
        org_id,
        sourceName: { $in: uniqueName },
        sourceNumber: { $in: uniqueNumber },
        sourceLocation: { $in: uniqueLocation },
      }).lean();

      const profileMap = new Map<string, any>();
      for (const profile of profiles) {
        const key = `${profile.sourceName}|${profile.sourceNumber}|${profile.sourceLocation}`;
        profileMap.set(key, profile);
      }

      const data = invoices.map((invoice: any) => {
        const source = buildClientSourceKey(invoice.client);
        const key = `${source.sourceName}|${source.sourceNumber}|${source.sourceLocation}`;
        const clientProfile = profileMap.get(key) || null;

        return {
          ...invoice,
          clientProfile,
          hasKraSaved: Boolean(clientProfile?.hasKraDetails),
          etimsStatus: String(invoice?.etims?.status || "not_posted"),
        };
      });

      return res.status(200).json({ success: true, data });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch posts",
      });
    }
  }

  static async upsertInvoiceClientProfile(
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

      const { invoiceId } = req.params;
      const { legalName, kraPin, email, branchId } = req.body || {};

      if (!legalName || !kraPin) {
        return res.status(400).json({
          success: false,
          message: "legalName and kraPin are required",
        });
      }

      const invoice = await StockInvoice.findOne({
        _id: invoiceId,
        org_id,
      }).lean();
      if (!invoice)
        return res
          .status(404)
          .json({ success: false, message: "Invoice not found" });

      const source = buildClientSourceKey(invoice.client);
      if (
        !source.sourceName ||
        !source.sourceNumber ||
        !source.sourceLocation
      ) {
        return res.status(400).json({
          success: false,
          message: "Invoice client details are incomplete",
        });
      }

      const hasKraDetails = Boolean(
        String(legalName).trim() && String(kraPin).trim(),
      );

      const profile = await StockClient.findOneAndUpdate(
        {
          org_id,
          sourceName: source.sourceName,
          sourceNumber: source.sourceNumber,
          sourceLocation: source.sourceLocation,
        },
        {
          $set: {
            legalName: String(legalName).trim(),
            kraPin: String(kraPin).trim().toUpperCase(),
            email: String(email || "").trim() || undefined,
            branchId: String(branchId || "").trim() || undefined,
            hasKraDetails,
            updatedBy: String(actorId),
          },
          $setOnInsert: {
            org_id,
            sourceName: source.sourceName,
            sourceNumber: source.sourceNumber,
            sourceLocation: source.sourceLocation,
            createdBy: String(actorId),
          },
        },
        { upsert: true, new: true },
      );

      await StockInvoice.updateOne(
        { _id: invoiceId, org_id },
        { $set: { clientProfileId: String(profile._id) } },
      );

      return res.status(200).json({ success: true, data: profile });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to save client KRA details",
      });
    }
  }

  static async publicGetProducts(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = getTenantFromRequest(req);
      if (!org_id) {
        return res.status(400).json({
          success: false,
          message: "orgId is required for public product access",
        });
      }

      const categoryFilter = String(req.query.categoryIds || "").trim();
      const productQuery: any = {
        org_id,
        isActive: { $ne: false },
      };

      if (categoryFilter) {
        const categoryIds = categoryFilter
          .split(",")
          .map((id) => String(id).trim())
          .filter(Boolean);
        if (categoryIds.length) {
          productQuery.category = { $in: categoryIds };
        }
      }

      const products = await StockProduct.find(productQuery)
        .sort({ createdAt: -1 })
        .lean();

      const categoryIds = [
        ...new Set(
          products
            .map((product: any) => String(product.category || "").trim())
            .filter(Boolean),
        ),
      ];
      const categories = categoryIds.length
        ? await StockCategory.find({ org_id, _id: { $in: categoryIds } })
            .select({ name: 1 })
            .lean()
        : [];
      const categoryMap = new Map(
        categories.map((category: any) => [String(category._id), category.name]),
      );

      const data = products.map((product: any) => {
        const { batchNumber: _batchNumber, ...safeProduct } = product;
        return {
          ...safeProduct,
          productName: product.name,
          categoryName: product.category
            ? categoryMap.get(String(product.category)) || undefined
            : undefined,
        };
      });

      return res.status(200).json({ success: true, data });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch public products",
      });
    }
  }

  static async publicGetProductById(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = getTenantFromRequest(req);
      if (!org_id) {
        return res.status(400).json({
          success: false,
          message: "orgId is required for public product access",
        });
      }

      const id = String(req.params.id || "").trim();
      if (!id) {
        return res.status(400).json({
          success: false,
          message: "Product id is required",
        });
      }

      const product = await StockProduct.findOne({
        _id: id,
        org_id,
        isActive: { $ne: false },
      }).lean();

      if (!product) {
        return res.status(404).json({
          success: false,
          message: "Product not found",
        });
      }

      let categoryName: string | undefined;
      if (product.category) {
        const category = await StockCategory.findOne({
          _id: product.category,
          org_id,
        })
          .select({ name: 1 })
          .lean();
        categoryName = category?.name;
      }

      const { batchNumber: _batchNumber, ...safeProduct } = product as any;
      return res.status(200).json({
        success: true,
        data: {
          ...safeProduct,
          productName: product.name,
          categoryName,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch public product",
      });
    }
  }

  /**
   * Website admin: upload/replace a product image without ERP login.
   * Secured by orgId (+ optional WEBSITE_UPLOAD_SECRET / X-Website-Key).
   */
  static async publicUploadProductImage(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = getTenantFromRequest(req);
      if (!org_id) {
        return res.status(400).json({
          success: false,
          message: "orgId is required for website product image upload",
        });
      }

      const configuredSecret = String(
        process.env.WEBSITE_UPLOAD_SECRET ||
          process.env.ERP_WEBSITE_UPLOAD_SECRET ||
          "",
      ).trim();
      if (configuredSecret) {
        const provided = String(
          req.headers["x-website-key"] ||
            req.headers["x-upload-secret"] ||
            req.body?.uploadSecret ||
            req.query?.uploadSecret ||
            "",
        ).trim();
        if (!provided || provided !== configuredSecret) {
          return res.status(401).json({
            success: false,
            message: "Invalid website upload secret",
          });
        }
      }

      const id = String(req.params.id || "").trim();
      if (!id) {
        return res.status(400).json({
          success: false,
          message: "Product id is required",
        });
      }

      const file = req.file as Express.Multer.File | undefined;
      if (!file) {
        return res.status(400).json({
          success: false,
          message: "Image file is required",
        });
      }

      const product = await StockProduct.findOne({
        _id: id,
        org_id,
        isActive: { $ne: false },
      });
      if (!product) {
        return res.status(404).json({
          success: false,
          message: "Product not found",
        });
      }

      const imageUrl = await StockController.processProductImage(file);
      product.imageUrl = imageUrl;
      await product.save();

      let categoryName: string | undefined;
      if (product.category) {
        const category = await StockCategory.findOne({
          _id: product.category,
          org_id,
        })
          .select({ name: 1 })
          .lean();
        categoryName = category?.name;
      }

      return res.status(200).json({
        success: true,
        message: "Product image updated",
        data: {
          ...product.toObject(),
          productName: product.name,
          categoryName,
          imageUrl,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to upload product image",
      });
    }
  }

  static async publicGetCategories(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = getTenantFromRequest(req);
      if (!org_id) {
        return res.status(400).json({
          success: false,
          message: "orgId is required for public category access",
        });
      }

      const categories = await StockCategory.find({ org_id })
        .sort({ name: 1 })
        .select({ name: 1, description: 1, createdAt: 1, updatedAt: 1 })
        .lean();

      return res.status(200).json({ success: true, data: categories });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch public categories",
      });
    }
  }

  static async createWebsiteQuotationRequest(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = getTenantFromRequest(req);
      if (!org_id) {
        return res.status(400).json({
          success: false,
          message: "orgId is required for website quotation requests",
        });
      }

      const payload = req.body || {};
      const clientName = String(
        payload.clientName || payload.client?.name || payload.companyName || "Website Client",
      ).trim();
      const clientNumber = String(
        payload.clientNumber || payload.client?.number || payload.phone || "",
      ).trim();
      const clientLocation = String(
        payload.clientLocation || payload.client?.location || payload.location || "Website Request",
      ).trim();
      const contactPerson = String(payload.contactPerson || payload.client?.contactPerson || "").trim();
      const email = String(payload.email || payload.client?.email || "").trim().toLowerCase();
      const items = Array.isArray(payload.items) ? payload.items : [];

      if (!clientName || !clientNumber || !clientLocation || items.length === 0) {
        return res.status(400).json({
          success: false,
          message: "clientName, clientNumber, clientLocation and items are required",
        });
      }

      // NO LONGER CREATE A PORTAL USER FOR THE CLIENT.
      // Website quotation requests are anonymous/guest-driven.
      const portalUser = null;

      const sourceName = clientName;
      const sourceNumber = clientNumber;
      const sourceLocation = clientLocation;

      const clientProfile = await StockClient.findOneAndUpdate(
        {
          org_id,
          sourceName,
          sourceNumber,
          sourceLocation,
        },
        {
          $set: {
            legalName: clientName,
            contactPerson: contactPerson || undefined,
            email: email || undefined,
            updatedBy: portalUser ? String(portalUser._id) : "website",
          },
          $setOnInsert: {
            org_id,
            sourceName,
            sourceNumber,
            sourceLocation,
            createdBy: portalUser ? String(portalUser._id) : "website",
            hasKraDetails: false,
          },
        },
        { upsert: true, new: true },
      );

      const normalizedItems = await buildQuotationItems(org_id, items);
      const { subTotal, taxTotal, grandTotal } =
        summarizeDocumentTotals(normalizedItems);

      const quotation = await StockQuotation.create({
        org_id,
        quotationNumber: generateDocumentNumber("QTN"),
        client: {
          name: clientName,
          number: clientNumber,
          location: clientLocation,
          contactPerson: contactPerson || undefined,
        },
        items: normalizedItems,
        subTotal,
        taxTotal,
        grandTotal,
        status: "pending_approval",
        createdBy: portalUser ? String(portalUser._id) : "website",
        ownerUserId: portalUser ? String(portalUser._id) : undefined,
      });

      // Check company setting to see if website quotations should be auto-approved/converted
      try {
        const company = await Company.findById(org_id).select("stockSettings.bypassWebsiteQuotationApproval").lean();
        const bypass = !!(company && (company as any).stockSettings && (company as any).stockSettings.bypassWebsiteQuotationApproval);

        if (bypass) {
          // Auto-convert quotation to invoice so it's immediately downloadable
          const quotationDoc = await StockQuotation.findById(String(quotation._id));
          if (quotationDoc) {
            const quotationProductIds = [
              ...new Set(
                quotationDoc.items
                  .map((item: any) => item.productId)
                  .filter(Boolean)
                  .filter((value: any) => isCatalogProductIdentifier(String(value))),
              ),
            ];
            const allProducts = await StockProduct.find({ _id: { $in: quotationProductIds }, org_id });
            const productMap = new Map(allProducts.map((p) => [String(p._id), p]));

            const stockManagedItems = quotationDoc.items.filter((item: any) => {
              if (item.isOutsourced) return false;
              if (item.productType === "service") return false;
              const product = productMap.get(String(item.productId));
              return product ? product.productType !== "service" : true;
            });

            for (const item of stockManagedItems) {
              const product = productMap.get(String(item.productId));
              if (!product) {
                // skip conversion if product missing
                continue;
              }
              if (product.currentQuantity < item.quantity) {
                // insufficient stock; skip reducing and continue conversion (keep behavior simple)
                continue;
              }
            }

            const invoice = await StockInvoice.create({
              org_id,
              invoiceNumber: generateDocumentNumber("INV"),
              deliveryNoteNumber: generateDocumentNumber("DN"),
              quotationId: String(quotationDoc._id),
              quotationNumber: quotationDoc.quotationNumber,
              client: quotationDoc.client,
              items: quotationDoc.items,
              subTotal: quotationDoc.subTotal,
              status: "issued",
              dispatch: {
                status: "not_assigned",
                packingItems: stockManagedItems.map((item: any) => ({
                  productId: item.productId,
                  productName: item.productName,
                  requiredQuantity: item.quantity,
                  packedQuantity: 0,
                })),
                packingCompleted: stockManagedItems.length === 0,
                inquiries: [],
              },
              createdBy: portalUser ? String(portalUser._id) : "website",
            });

            const receiptNumber = generateDocumentNumber("RCP");

            const salesToCreate = stockManagedItems.map((item: any) => {
              const product = productMap.get(String(item.productId));
              if (product) product.currentQuantity = Math.max(0, product.currentQuantity - item.quantity);
              return {
                org_id,
                productId: item.productId,
                quantitySold: item.quantity,
                soldPrice: item.unitPrice,
                soldBy: portalUser ? String(portalUser._id) : "website",
                buyerName: quotationDoc.client.name,
                buyerNumber: quotationDoc.client.number,
                buyerLocation: quotationDoc.client.location,
                isWalkInClient: false,
                isSalesCompany: false,
                quotationId: String(quotationDoc._id),
                invoiceId: String(invoice._id),
                receiptNumber,
                remainingQuantity: product ? product.currentQuantity : 0,
              };
            });

            if (stockManagedItems.length > 0) {
              await Promise.all(allProducts.map((p) => p.save()));
              if (salesToCreate.length > 0) await StockSale.insertMany(salesToCreate);
            }

            quotationDoc.status = "converted";
            quotationDoc.convertedInvoiceId = String(invoice._id);
            await quotationDoc.save();
          }
        }
      } catch (err) {
        // non-fatal: log and continue
        console.error("Failed to auto-convert website quotation:", err);
      }

      const quotationId = String(quotation._id);
      let invoiceId: string | null = null;
      let invoiceNumber: string | null = null;

      try {
        if (quotation.status === "converted") {
          const convertedInvoice = await StockInvoice.findOne({ quotationId, org_id }).select("_id invoiceNumber").lean();
          if (convertedInvoice) {
            invoiceId = String(convertedInvoice._id);
            invoiceNumber = String(convertedInvoice.invoiceNumber || "");
          }
        }
      } catch {
        // ignore lookup failures
      }

      return res.status(201).json({
        success: true,
        message: "Quotation request created successfully",
        data: {
          quotationId,
          qtnId: quotationId,
          quoteId: quotationId,
          invoiceId,
          invoiceNumber,
          quotation: quotation.toObject ? quotation.toObject() : quotation,
          clientProfile,
          portalUser,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to create website quotation request",
      });
    }
  }

  static async requestWebsiteInvoice(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = getTenantFromRequest(req);
      if (!org_id) {
        return res.status(400).json({
          success: false,
          message: "orgId is required for website invoice requests",
        });
      }

      const { quotationId } = req.params;
      const quotation = await StockQuotation.findOne({ _id: quotationId, org_id });
      if (!quotation) {
        return res.status(404).json({ success: false, message: "Quotation not found" });
      }

      let invoice = null;
      if (quotation.status === "converted" && quotation.convertedInvoiceId) {
        invoice = await StockInvoice.findById(quotation.convertedInvoiceId).lean();
      }

      const wantsJson = String(req.headers.accept || "")
        .toLowerCase()
        .includes("application/json") || String(req.query.format || "").toLowerCase() === "json";

      if (!invoice) {
        const quotationProductIds = [
          ...new Set(
            quotation.items
              .map((item: any) => item.productId)
              .filter(Boolean)
              .filter((value: any) => isCatalogProductIdentifier(String(value))),
          ),
        ];
        const allProducts = await StockProduct.find({
          _id: { $in: quotationProductIds },
          org_id,
        });
        const productMap = new Map(
          allProducts.map((product) => [String(product._id), product]),
        );

        const stockManagedItems = quotation.items.filter((item: any) => {
          if (item.isOutsourced) return false;
          if (item.productType === "service") return false;
          const product = productMap.get(String(item.productId));
          return product ? product.productType !== "service" : true;
        });

        const stockManagedProductIds = [
          ...new Set(
            stockManagedItems.map((item) => item.productId).filter(Boolean),
          ),
        ];
        const stockManagedProducts = allProducts.filter((product) =>
          stockManagedProductIds.includes(String(product._id)),
        );
        const stockManagedProductMap = new Map(
          stockManagedProducts.map((product) => [String(product._id), product]),
        );

        for (const item of stockManagedItems) {
          const product = stockManagedProductMap.get(String(item.productId));
          if (!product) {
            return res.status(400).json({
              success: false,
              message: `Product not found for quotation item: ${item.productName}`,
            });
          }
          if (availableQuantity(product) < item.quantity) {
            return res.status(400).json({
              success: false,
              message: `Insufficient stock for ${item.productName}. Available: ${availableQuantity(product)}, requested: ${item.quantity}`,
            });
          }
        }

        invoice = await StockInvoice.create({
          org_id,
          invoiceNumber: generateDocumentNumber("INV"),
          deliveryNoteNumber: generateDocumentNumber("DN"),
          quotationId: String(quotation._id),
          quotationNumber: quotation.quotationNumber,
          client: quotation.client,
          items: quotation.items,
          subTotal: quotation.subTotal,
          status: "issued",
          dispatch: {
            status: "not_assigned",
            packingItems: stockManagedItems.map((item: any) => ({
              productId: item.productId,
              productName: item.productName,
              requiredQuantity: item.quantity,
              packedQuantity: 0,
            })),
            packingCompleted: stockManagedItems.length === 0,
            inquiries: [],
          },
          createdBy: String(quotation.createdBy || "website"),
        });

        const receiptNumber = generateDocumentNumber("RCP");
        let websiteCogs = 0;
        const salesToCreate = [];
        for (const item of stockManagedItems) {
          const issuedLine = await issueStock({
            orgId: org_id,
            productId: String(item.productId),
            quantity: Number(item.quantity),
          });
          websiteCogs += issuedLine.totalCost;
          salesToCreate.push({
            org_id,
            productId: item.productId,
            quantitySold: item.quantity,
            soldPrice: item.unitPrice,
            soldBy: "website",
            buyerName: quotation.client.name,
            buyerNumber: quotation.client.number,
            buyerLocation: quotation.client.location,
            isWalkInClient: false,
            isSalesCompany: false,
            quotationId: String(quotation._id),
            invoiceId: String(invoice._id),
            receiptNumber,
            remainingQuantity: issuedLine.remainingQuantity,
            unitCost: issuedLine.unitCost,
            totalCost: issuedLine.totalCost,
            costingMethod: issuedLine.costingMethod,
          });
        }

        if (stockManagedProducts.length > 0) {
          await Promise.all(stockManagedProducts.map((product) => sendLowStockAlert(product, org_id)));
        }
        await postSaleLedgers({
          orgId: org_id,
          userId: String(quotation.createdBy || "website"),
          reference: invoice.invoiceNumber,
          description: `Website invoice ${invoice.invoiceNumber}`,
          revenueAmount: Number(quotation.subTotal || 0),
          taxAmount: Number((quotation as any).taxTotal || 0),
          cogsAmount: websiteCogs,
        });
        (invoice as any).cogsAmount = websiteCogs;
        (invoice as any).glPosted = true;
        await invoice.save();

        if (salesToCreate.length > 0) {
          await StockSale.insertMany(salesToCreate);
        }

        quotation.status = "converted";
        quotation.convertedInvoiceId = String(invoice._id);
        await quotation.save();
      }

      if (wantsJson) {
        return res.status(200).json({
          success: true,
          message: "Invoice ready",
          data: {
            invoiceId: String(invoice._id),
            invoiceNumber: invoice.invoiceNumber,
            quotationId: String(quotation._id),
            quotationNumber: quotation.quotationNumber,
          },
        });
      }

      const pdfBuffer = await buildInvoicePdfBuffer(
        invoice,
        org_id,
        resolvePublicApiBaseUrl(req),
      );
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${invoice.invoiceNumber || "invoice"}.pdf"`,
      );
      return res.status(201).send(pdfBuffer);
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to generate website invoice",
      });
    }
  }

  static async downloadPublicQuotationPdf(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = getTenantFromRequest(req);
      if (!org_id) {
        return res.status(400).json({
          success: false,
          message: "orgId is required for downloading quotation PDFs",
        });
      }

      const { quotationId } = req.params;
      const quotation = await StockQuotation.findOne({ _id: quotationId, org_id }).lean();
      if (!quotation) {
        return res.status(404).json({ success: false, message: "Quotation not found" });
      }

      // Only allow downloads for approved/converted quotations
      if (quotation.status === "pending_approval") {
        return res.status(403).json({ success: false, message: "Quotation is pending approval and cannot be downloaded yet" });
      }

      const pdfBuffer = await buildQuotationPdfBuffer(
        quotation,
        org_id,
        resolvePublicApiBaseUrl(req),
      );
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${quotation.quotationNumber || "quotation"}.pdf"`,
      );
      return res.status(200).send(pdfBuffer);
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to generate quotation PDF",
      });
    }
  }

  static async downloadPublicInvoicePdf(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = getTenantFromRequest(req);
      if (!org_id) {
        return res.status(400).json({
          success: false,
          message: "orgId is required for downloading invoice PDFs",
        });
      }

      const { invoiceId } = req.params;
      const invoice = await StockInvoice.findOne({ _id: invoiceId, org_id }).lean();
      if (!invoice) {
        return res.status(404).json({ success: false, message: "Invoice not found" });
      }

      if (invoice.status === "pending_approval" || invoice.status === "cancelled") {
        return res.status(403).json({
          success: false,
          message: "Invoice is not approved yet and cannot be downloaded",
        });
      }

      const pdfBuffer = await buildInvoicePdfBuffer(
        invoice,
        org_id,
        resolvePublicApiBaseUrl(req),
      );
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${invoice.invoiceNumber || "invoice"}.pdf"`,
      );
      return res.status(200).send(pdfBuffer);
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to generate invoice PDF",
      });
    }
  }

  static async emailInvoiceDocument(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }

      const { invoiceId } = req.params;
      const to = String(req.body?.to || "").trim();
      if (!to) {
        return res.status(400).json({ success: false, message: "Recipient email is required" });
      }

      const invoice = await StockInvoice.findOne({ _id: invoiceId, org_id }).lean();
      if (!invoice) {
        return res.status(404).json({ success: false, message: "Invoice not found" });
      }

      const company = await Company.findById(org_id).lean();
      const companyName = company?.name || "Your company";
      const logoUrl = companyIconUrl(company, req);
      const pdfBuffer = await buildInvoicePdfBuffer(
        invoice,
        org_id,
        resolvePublicApiBaseUrl(req),
      );
      const html = documentAttachmentEmail({
        documentType: "Invoice",
        documentNumber: invoice.invoiceNumber || "invoice",
        recipientName: invoice.client?.name || "there",
        companyName,
        logoUrl,
        accentColor: (company as any)?.primaryColor,
      });
      const sent = await emailService.sendEmail({
        to,
        subject: `Invoice ${invoice.invoiceNumber} from ${companyName}`,
        html,
        text: `Invoice ${invoice.invoiceNumber} from ${companyName}`,
        companyId: org_id,
        mailKey: "stock",
        attachments: [
          {
            filename: `${invoice.invoiceNumber || "invoice"}.pdf`,
            content: pdfBuffer,
          },
        ],
      });

      if (!sent) {
        return res.status(502).json({
          success: false,
          message: "Email could not be sent. Check company email settings.",
        });
      }

      return res.status(200).json({ success: true, message: "Invoice emailed successfully" });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to email invoice",
      });
    }
  }

  static async emailQuotationDocument(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }

      const { quotationId } = req.params;
      const to = String(req.body?.to || "").trim();
      if (!to) {
        return res.status(400).json({ success: false, message: "Recipient email is required" });
      }

      const quotation = await StockQuotation.findOne({ _id: quotationId, org_id }).lean();
      if (!quotation) {
        return res.status(404).json({ success: false, message: "Quotation not found" });
      }

      if (quotation.status === "pending_approval") {
        return res.status(403).json({
          success: false,
          message: "Quotation is pending approval and cannot be emailed yet",
        });
      }

      const company = await Company.findById(org_id).lean();
      const companyName = company?.name || "Your company";
      const logoUrl = companyIconUrl(company, req);
      const pdfBuffer = await buildQuotationPdfBuffer(
        quotation,
        org_id,
        resolvePublicApiBaseUrl(req),
      );
      const html = documentAttachmentEmail({
        documentType: "Quotation",
        documentNumber: quotation.quotationNumber || "quotation",
        recipientName: quotation.client?.name || "there",
        companyName,
        logoUrl,
        accentColor: (company as any)?.primaryColor,
      });
      const sent = await emailService.sendEmail({
        to,
        subject: `Quotation ${quotation.quotationNumber} from ${companyName}`,
        html,
        text: `Quotation ${quotation.quotationNumber} from ${companyName}`,
        companyId: org_id,
        mailKey: "stock",
        attachments: [
          {
            filename: `${quotation.quotationNumber || "quotation"}.pdf`,
            content: pdfBuffer,
          },
        ],
      });

      if (!sent) {
        return res.status(502).json({
          success: false,
          message: "Email could not be sent. Check company email settings.",
        });
      }

      return res.status(200).json({ success: true, message: "Quotation emailed successfully" });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to email quotation",
      });
    }
  }

  static async getPublicQuotationState(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = getTenantFromRequest(req);
      if (!org_id) {
        return res.status(400).json({
          success: false,
          message: "orgId is required for quotation state queries",
        });
      }

      const { quotationId } = req.params;
      const quotation = await StockQuotation.findOne({ _id: quotationId, org_id })
        .select("status convertedInvoiceId quotationNumber")
        .lean();
      if (!quotation) {
        return res.status(404).json({ success: false, message: "Quotation not found" });
      }

      let invoiceStatus: string | null = null;
      let invoiceId: string | null = null;

      if (quotation.convertedInvoiceId) {
        const invoice = await StockInvoice.findById(quotation.convertedInvoiceId)
          .select("status _id")
          .lean();
        if (invoice) {
          invoiceStatus = invoice.status || "issued";
          invoiceId = String(invoice._id);
        }
      }

      return res.status(200).json({
        success: true,
        data: {
          status: quotation.status || "draft",
          convertedInvoiceId: quotation.convertedInvoiceId || null,
          invoiceId: invoiceId,
          invoiceStatus: invoiceStatus,
          quotationNumber: quotation.quotationNumber,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch quotation state",
      });
    }
  }

  static async createOrUpdateClient(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      if (!org_id || !actorId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const {
        sourceName,
        sourceNumber,
        sourceLocation,
        legalName,
        contactPerson,
        contactPersonRole,
        kraPin,
        email,
        branchId,
      } = req.body || {};

      if (!sourceName || !sourceNumber || !sourceLocation) {
        return res.status(400).json({
          success: false,
          message: "sourceName, sourceNumber and sourceLocation are required",
        });
      }

      const profile = await createOrUpdateStockClient({
        org_id,
        actorId: String(actorId),
        sourceName,
        sourceNumber,
        sourceLocation,
        legalName,
        contactPerson,
        contactPersonRole,
        kraPin,
        email,
        branchId,
      })

      return res.status(200).json({ success: true, data: profile })
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to create/update client",
      });
    }
  }

  static async bulkUploadClients(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      if (!org_id || !actorId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({
          success: false,
          message: "Only admin/HR can bulk upload clients",
        });
      }

      const file = req.file as any;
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

      const parseTruthy = (value: unknown) => {
        const raw = String(value ?? "")
          .trim()
          .toLowerCase();
        return ["1", "true", "yes", "y", "active"].includes(raw);
      };

      const cell = (row: Record<string, string>, keys: string[]) => {
        for (const key of keys) {
          if (row[key] !== undefined && String(row[key]).trim() !== "") {
            return String(row[key]).trim();
          }
        }
        return "";
      };

      type ContactDraft = {
        role: string;
        name: string;
        phone?: string;
        email?: string;
        isActive: boolean;
      };

      type ClientDraft = {
        sourceName: string;
        sourceNumber: string;
        sourceLocation: string;
        legalName: string;
        kraPin?: string;
        email?: string;
        branchId?: string;
        legacyContactPerson?: string;
        groupNames: string[];
        contacts: ContactDraft[];
        rowIndexes: number[];
      };

      const drafts = new Map<string, ClientDraft>();
      const errors: string[] = [];

      // Carry facility fields down when continuation rows leave them blank
      // (same layout as the exported multi-contact sheet).
      let lastSourceName = "";
      let lastSourceNumber = "";
      let lastSourceLocation = "";
      let lastGroupNames: string[] = [];

      for (let index = 0; index < rows.length; index += 1) {
        try {
          const row = rows[index];
          const rawName = cell(row, [
            "client_name",
            "Client Name",
            "sourceName",
            "Source Name",
          ]);
          const rawNumber = cell(row, [
            "client_number",
            "Client Number",
            "sourceNumber",
            "Source Number",
            "client_phone",
            "Client Phone",
          ]);
          const rawLocation = cell(row, [
            "client_location",
            "Client Location",
            "Region/Location",
            "sourceLocation",
            "Source Location",
            "client_address_1",
            "Client Address",
          ]);
          const rawGroups = cell(row, [
            "groups",
            "Groups",
            "group",
            "Group",
            "client_groups",
            "Client Groups",
            "county",
            "County",
          ]);

          // Continuation rows leave facility columns blank (export/sample layout).
          // Also inherit location when a new facility row omitted Region/Location.
          const isContinuation = !rawName && Boolean(lastSourceName);
          let sourceName = rawName || (isContinuation ? lastSourceName : "");
          let sourceNumber =
            rawNumber || (isContinuation ? lastSourceNumber : "");
          let sourceLocation = rawLocation || lastSourceLocation || "";
          const groupNames = rawGroups
            ? parseGroupNames(rawGroups)
            : isContinuation
              ? [...lastGroupNames]
              : [];

          const legalName =
            cell(row, ["legalName", "Legal Name"]) || sourceName;
          const kraPin = cell(row, [
            "kraPin",
            "KRA PIN",
            "pin_no",
            "PIN No",
          ]).toUpperCase();
          const facilityEmail = cell(row, [
            "email",
            "Email",
            "client_email",
            "Client Email",
          ]);
          const branchId = cell(row, ["branchId", "Branch ID"]);
          const legacyContactPerson = cell(row, [
            "contact_person",
            "Contact Person",
            "contactPerson",
          ]);

          const contactRole = cell(row, [
            "contact_role",
            "Contact Role",
            "contactRole",
          ]);
          const contactName = cell(row, [
            "contact_name",
            "Contact Name",
            "contactName",
          ]);
          const contactPhone = cell(row, [
            "contact_phone",
            "Contact Phone",
            "contactPhone",
          ]);
          const contactEmail = cell(row, [
            "contact_email",
            "Contact Email",
            "contactEmail",
          ]);
          const contactActiveRaw = cell(row, [
            "contact_active",
            "Contact Active",
            "contactActive",
            "Active",
          ]);

          // Sheets often leave Client Number blank — use this row's contact phone.
          if ((!sourceNumber || sourceNumber === "n/a") && contactPhone) {
            sourceNumber = contactPhone;
          }
          if (!sourceNumber) sourceNumber = "n/a";

          if (!sourceName || !sourceLocation) {
            errors.push(
              `Row ${index + 1}: Missing Client Name or Region/Location. Fill them on the first contact row for each facility.`,
            );
            continue;
          }

          lastSourceName = sourceName;
          lastSourceNumber = sourceNumber;
          lastSourceLocation = sourceLocation;
          if (groupNames.length > 0) lastGroupNames = groupNames;

          // Group by facility name + location so blank Client Number sheets still merge contacts.
          const facilityKey = `${sourceName.toLowerCase()}|${sourceLocation.toLowerCase()}`;
          let draft = drafts.get(facilityKey);
          if (!draft) {
            draft = {
              sourceName,
              sourceNumber,
              sourceLocation,
              legalName,
              kraPin: kraPin || undefined,
              email: facilityEmail || undefined,
              branchId: branchId || undefined,
              legacyContactPerson: legacyContactPerson || undefined,
              groupNames: [...groupNames],
              contacts: [],
              rowIndexes: [index + 1],
            };
            drafts.set(facilityKey, draft);
          } else {
            draft.rowIndexes.push(index + 1);
            if (legalName) draft.legalName = legalName;
            if (kraPin) draft.kraPin = kraPin;
            if (facilityEmail) draft.email = facilityEmail;
            if (branchId) draft.branchId = branchId;
            if (legacyContactPerson)
              draft.legacyContactPerson = legacyContactPerson;
            if (groupNames.length > 0) {
              draft.groupNames = [
                ...new Set([...draft.groupNames, ...groupNames]),
              ];
            }
            if (
              (draft.sourceNumber === "n/a" || !draft.sourceNumber) &&
              sourceNumber &&
              sourceNumber !== "n/a"
            ) {
              draft.sourceNumber = sourceNumber;
            }
          }

          if (contactName) {
            draft.contacts.push({
              role: contactRole || "Contact",
              name: contactName,
              phone: contactPhone || undefined,
              email: contactEmail || undefined,
              isActive: parseTruthy(contactActiveRaw),
            });
          } else if (legacyContactPerson) {
            draft.contacts.push({
              role: contactRole || "Contact",
              name: legacyContactPerson,
              phone: contactPhone || undefined,
              email: contactEmail || facilityEmail || undefined,
              isActive: parseTruthy(contactActiveRaw),
            });
          }
        } catch (rowError: any) {
          errors.push(
            `Row ${index + 1}: ${rowError?.message || "Unknown error"}`,
          );
        }
      }

      let createdCount = 0;
      let updatedCount = 0;
      let groupsAssigned = 0;
      const groupCache = new Map<string, any>();

      const resolveGroup = async (groupName: string) => {
        const cacheKey = groupName.toLowerCase();
        if (groupCache.has(cacheKey)) return groupCache.get(cacheKey);

        let group = await StockClientGroup.findOne({
          org_id,
          name: new RegExp(`^${groupName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
        });

        if (!group) {
          group = await StockClientGroup.create({
            org_id,
            name: groupName,
            description: "Created from bulk client upload",
            memberKeys: [],
            createdBy: String(actorId),
            updatedBy: String(actorId),
          });
        }

        groupCache.set(cacheKey, group);
        return group;
      };

      for (const draft of drafts.values()) {
        try {
          // Deduplicate contacts by role+name; keep last occurrence
          const contactMap = new Map<string, ContactDraft>();
          for (const contact of draft.contacts) {
            const contactKey = `${contact.role.toLowerCase()}|${contact.name.toLowerCase()}`;
            contactMap.set(contactKey, contact);
          }
          const contacts = Array.from(contactMap.values());
          // Multiple contacts may be marked active
          const actives = contacts.filter((c) => c.isActive);
          const primary = actives[0] || contacts[0] || undefined;
          const contactPerson =
            actives.map((c) => c.name).join("; ") ||
            primary?.name ||
            draft.legacyContactPerson ||
            undefined;
          const email = primary?.email || draft.email || undefined;

          const existing = await StockClient.findOne({
            org_id,
            sourceName: draft.sourceName,
            sourceNumber: draft.sourceNumber,
            sourceLocation: draft.sourceLocation,
          });

          const resolvedGroupIds: string[] = [];
          for (const groupName of draft.groupNames) {
            const group = await resolveGroup(groupName);
            resolvedGroupIds.push(String(group._id));
          }

          const nextGroupIds = Array.from(
            new Set([
              ...((existing?.groupIds || []).map(String)),
              ...resolvedGroupIds,
            ]),
          );

          const $set: Record<string, unknown> = {
            legalName: draft.legalName,
            contactPerson,
            kraPin: draft.kraPin || undefined,
            email,
            branchId: draft.branchId || undefined,
            hasKraDetails: Boolean(draft.kraPin),
            updatedBy: String(actorId),
          };

          if (contacts.length > 0) {
            $set.contacts = contacts;
          }
          if (resolvedGroupIds.length > 0) {
            $set.groupIds = nextGroupIds;
          }

          const saved = await StockClient.findOneAndUpdate(
            {
              org_id,
              sourceName: draft.sourceName,
              sourceNumber: draft.sourceNumber,
              sourceLocation: draft.sourceLocation,
            },
            {
              $set,
              $setOnInsert: {
                org_id,
                sourceName: draft.sourceName,
                sourceNumber: draft.sourceNumber,
                sourceLocation: draft.sourceLocation,
                createdBy: String(actorId),
                ...(contacts.length === 0 ? { contacts: [] } : {}),
                ...(resolvedGroupIds.length === 0 ? { groupIds: [] } : {}),
              },
            },
            { upsert: true, new: true },
          );

          if (resolvedGroupIds.length > 0 && saved) {
            const memberKey = buildClientMemberKey(
              saved.sourceName,
              saved.sourceNumber,
              saved.sourceLocation,
            );
            for (const groupId of resolvedGroupIds) {
              await StockClientGroup.findOneAndUpdate(
                { _id: groupId, org_id },
                {
                  $addToSet: { memberKeys: memberKey },
                  $set: { updatedBy: String(actorId) },
                },
              );
            }
            groupsAssigned += 1;
          }

          if (existing) updatedCount += 1;
          else createdCount += 1;
        } catch (draftError: any) {
          errors.push(
            `Client ${draft.sourceName}: ${draftError?.message || "Unknown error"}`,
          );
        }
      }

      // Clean up uploaded file
      try {
        await fs.unlink(file.path);
      } catch {
        // Ignore cleanup errors
      }

      return res.status(200).json({
        success: true,
        message: `Bulk upload completed: ${createdCount} created, ${updatedCount} updated${groupsAssigned > 0 ? `, ${groupsAssigned} with groups` : ""}${errors.length > 0 ? `, ${errors.length} errors` : ""}`,
        data: {
          totalRows: rows.length,
          uniqueClients: drafts.size,
          createdCount,
          updatedCount,
          groupsAssigned,
          errorCount: errors.length,
          errors: errors.slice(0, 10),
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to bulk upload clients",
      });
    }
  }

  static async postInvoiceToEtims(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      if (!org_id || !actorId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { invoiceId } = req.params;
      const invoice = await StockInvoice.findOne({
        _id: invoiceId,
        org_id,
      }).lean();
      if (!invoice)
        return res
          .status(404)
          .json({ success: false, message: "Invoice not found" });

      const source = buildClientSourceKey(invoice.client);
      const clientProfile = await StockClient.findOne({
        org_id,
        sourceName: source.sourceName,
        sourceNumber: source.sourceNumber,
        sourceLocation: source.sourceLocation,
      }).lean();

      if (!clientProfile || !clientProfile.hasKraDetails) {
        return res.status(400).json({
          success: false,
          message: "Save client legal name and KRA PIN first",
        });
      }

      const etimsPayload = {
        invoiceNumber: invoice.invoiceNumber,
        invoiceDate: invoice.createdAt,
        client: {
          legalName: clientProfile.legalName,
          kraPin: clientProfile.kraPin,
          email: clientProfile.email || "",
          branchId: clientProfile.branchId || "",
        },
        totals: {
          subTotal: invoice.subTotal,
        },
        items: invoice.items,
      };

      const kraInvoiceId = `KRA-${String(invoice.invoiceNumber || "").replace(/[^A-Za-z0-9-]/g, "")}`;
      const responseMessage = "Posted to eTIMS (VSCU manual post)";

      const updated = await StockInvoice.findOneAndUpdate(
        { _id: invoiceId, org_id },
        {
          $set: {
            clientProfileId: String(clientProfile._id),
            etims: {
              status: "posted",
              kraInvoiceId,
              postedAt: new Date(),
              postedBy: String(actorId),
              responseMessage,
            },
          },
        },
        { new: true },
      ).lean();

      return res.status(200).json({
        success: true,
        message: responseMessage,
        data: {
          invoice: updated,
          kraInvoiceId,
          payload: etimsPayload,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to post sale to eTIMS",
      });
    }
  }

  static async getExpenses(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const expenses = await StockExpense.find({ org_id })
        .sort({ createdAt: -1 })
        .lean();
      return res.status(200).json({ success: true, data: expenses });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch expenses",
      });
    }
  }

  static async getExpensesSummary(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const expenses = await StockExpense.find({ org_id }).lean();
      const completed = expenses.filter((e) => e.status === "completed");

      const byCategoryMap = new Map<string, { category: string; amount: number; count: number }>();
      for (const expense of completed) {
        const category = expense.category?.trim() || "Uncategorized";
        const current = byCategoryMap.get(category) || {
          category,
          amount: 0,
          count: 0,
        };
        current.amount += Number(expense.amount || 0);
        current.count += 1;
        byCategoryMap.set(category, current);
      }

      const byCategory = [...byCategoryMap.values()].sort(
        (a, b) => b.amount - a.amount,
      );
      const transportExpenses = completed.filter(
        (e) =>
          e.category === "Transport" ||
          e.source === "invoice_transport",
      );
      const transportTotal = transportExpenses.reduce(
        (sum, e) => sum + Number(e.amount || 0),
        0,
      );
      const totalSpend = completed.reduce(
        (sum, e) => sum + Number(e.amount || 0),
        0,
      );
      const pendingApproval = expenses.filter(
        (e) => e.workflowStatus === "submitted",
      ).length;

      return res.status(200).json({
        success: true,
        data: {
          totalSpend,
          transportTotal,
          expenseCount: expenses.length,
          completedCount: completed.length,
          pendingApproval,
          byCategory,
          transportExpenses: transportExpenses
            .sort(
              (a, b) =>
                new Date(b.createdAt || 0).getTime() -
                new Date(a.createdAt || 0).getTime(),
            )
            .slice(0, 20),
          recentExpenses: expenses.slice(0, 15),
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch expenses summary",
      });
    }
  }

  private static async recordInvoiceTransportExpense(
    org_id: string,
    actorId: string,
    params: {
      invoiceId: string;
      invoiceNumber: string;
      quotationId?: string;
      quotationNumber?: string;
      clientName: string;
      transportCost?: number;
      transportNote?: string;
    },
  ) {
    const cost = Number(params.transportCost || 0);
    if (!Number.isFinite(cost) || cost <= 0) return null;

    // Idempotent: convert → later post must not double-count transport
    const existing = await StockExpense.findOne({
      org_id,
      invoiceId: params.invoiceId,
      source: "invoice_transport",
    });
    if (existing) return existing;

    let category = await StockExpenseCategory.findOne({
      org_id,
      name: "Transport",
      isActive: true,
    });
    if (!category) {
      category = await StockExpenseCategory.create({
        org_id,
        name: "Transport",
        isActive: true,
      });
    }

    const expenseNumber = `EXP-${Date.now().toString().slice(-8)}`;
    const quotationRef = params.quotationNumber
      ? ` (${params.quotationNumber})`
      : "";

    return StockExpense.create({
      org_id,
      expenseNumber,
      expenseType: "manual",
      payerPhone: "Company",
      payeePhone: params.clientName || "Transport",
      amount: Number(cost.toFixed(2)),
      purpose: `Transport for ${params.invoiceNumber}${quotationRef}`,
      description: params.transportNote?.trim() || undefined,
      category: "Transport",
      categoryId: String(category._id),
      invoiceId: params.invoiceId,
      quotationId: params.quotationId,
      source: "invoice_transport",
      paymentMethod: "invoice",
      workflowStatus: "approved",
      status: "completed",
      initiatedBy: String(actorId),
    });
  }

  static async getExpenseCategories(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res.status(401).json({ success: false, message: "Unauthorized" });

      let categories = await StockExpenseCategory.find({ org_id, isActive: true })
        .sort({ name: 1 })
        .lean();

      if (categories.length === 0) {
        await StockExpenseCategory.insertMany(
          DEFAULT_EXPENSE_CATEGORIES.map((name) => ({ org_id, name, isActive: true })),
          { ordered: false },
        ).catch(() => {});
        categories = await StockExpenseCategory.find({ org_id, isActive: true })
          .sort({ name: 1 })
          .lean();
      }

      const expenses = await StockExpense.find({ org_id }).lean();
      const breakdownByName = new Map<string, { amount: number; count: number }>();
      for (const expense of expenses) {
        if (expense.status !== "completed") continue;
        const key = expense.category?.trim() || "Uncategorized";
        const current = breakdownByName.get(key) || { amount: 0, count: 0 };
        current.amount += Number(expense.amount || 0);
        current.count += 1;
        breakdownByName.set(key, current);
      }

      const data = categories.map((category) => {
        const stats = breakdownByName.get(category.name) || { amount: 0, count: 0 };
        return {
          ...category,
          expenseCount: stats.count,
          totalAmount: stats.amount,
        };
      });

      return res.status(200).json({ success: true, data });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch expense categories",
      });
    }
  }

  static async createExpenseCategory(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res.status(401).json({ success: false, message: "Unauthorized" });

      const { name, code, description } = req.body || {};
      if (!name?.trim()) {
        return res.status(400).json({ success: false, message: "Category name is required" });
      }

      const category = await StockExpenseCategory.create({
        org_id,
        name: String(name).trim(),
        code: code ? String(code).trim() : undefined,
        description: description ? String(description).trim() : undefined,
      });

      return res.status(201).json({ success: true, data: category });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to create expense category",
      });
    }
  }

  static async getExpenseCategoryDetail(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const { categoryId } = req.params;
      if (!org_id)
        return res.status(401).json({ success: false, message: "Unauthorized" });

      const category = await StockExpenseCategory.findOne({
        _id: categoryId,
        org_id,
      }).lean();
      if (!category) {
        return res.status(404).json({ success: false, message: "Category not found" });
      }

      const expenses = await StockExpense.find({
        org_id,
        $or: [
          { categoryId: String(category._id) },
          { category: category.name },
        ],
      })
        .sort({ expenseDate: -1, createdAt: -1 })
        .lean();

      const completed = expenses.filter((e) => e.status === "completed");
      const totalAmount = completed.reduce((sum, e) => sum + Number(e.amount || 0), 0);
      const totalVat = completed.reduce((sum, e) => sum + Number(e.vat || 0), 0);

      return res.status(200).json({
        success: true,
        data: {
          category,
          expenses,
          summary: {
            expenseCount: expenses.length,
            completedCount: completed.length,
            totalAmount,
            totalVat,
          },
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch category detail",
      });
    }
  }

  static async deleteExpenseCategory(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const { categoryId } = req.params;
      if (!org_id)
        return res.status(401).json({ success: false, message: "Unauthorized" });

      const category = await StockExpenseCategory.findOne({
        _id: categoryId,
        org_id,
      });
      if (!category) {
        return res.status(404).json({ success: false, message: "Category not found" });
      }

      category.isActive = false;
      await category.save();

      return res.status(200).json({
        success: true,
        message: "Category deleted",
        data: category,
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to delete expense category",
      });
    }
  }

  static async createManualExpense(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      if (!org_id || !actorId)
        return res.status(401).json({ success: false, message: "Unauthorized" });

      const {
        payerPhone,
        payeePhone,
        amount,
        purpose,
        description,
        category,
        categoryId,
        branch,
        department,
        vat,
        paymentMethod,
        workflowStatus,
        expenseDate,
        receiptNote,
        isRecurring,
        recurDate,
        proofUrl,
        proofFileName,
        proofOriginalName,
      } = req.body || {};

      if (!payeePhone || !amount || !purpose) {
        return res.status(400).json({
          success: false,
          message: "payee, amount and purpose are required",
        });
      }

      const numericAmount = Number(amount);
      if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
        return res.status(400).json({ success: false, message: "Invalid amount" });
      }

      const method = paymentMethod ? String(paymentMethod).toLowerCase() : "cash";
      const payeeRaw = String(payeePhone).trim();
      const payeeValue =
        method === "mpesa" && mpesaService.normalizePhone(payeeRaw)
          ? mpesaService.normalizePhone(payeeRaw)
          : payeeRaw;
      const payerValue = payerPhone
        ? mpesaService.normalizePhone(String(payerPhone)) || String(payerPhone).trim()
        : "N/A";

      const parsedExpenseDate = expenseDate ? new Date(expenseDate) : new Date();
      if (Number.isNaN(parsedExpenseDate.getTime())) {
        return res.status(400).json({ success: false, message: "Invalid expense date" });
      }

      const recurring = Boolean(isRecurring);
      let parsedRecurDate: Date | undefined;
      if (recurring) {
        if (!recurDate) {
          return res.status(400).json({
            success: false,
            message: "Recur date is required when expense is recurring",
          });
        }
        parsedRecurDate = new Date(recurDate);
        if (Number.isNaN(parsedRecurDate.getTime())) {
          return res.status(400).json({ success: false, message: "Invalid recur date" });
        }
      }

      const expenseNumber = `EXP-${Date.now().toString().slice(-8)}`;
      const expense = await StockExpense.create({
        org_id,
        expenseNumber,
        expenseType: "manual",
        payerPhone: payerValue || "N/A",
        payeePhone: payeeValue,
        amount: Number(numericAmount.toFixed(2)),
        vat: Number(vat || 0),
        purpose: String(purpose).trim(),
        description: description ? String(description).trim() : undefined,
        category: category ? String(category).trim() : undefined,
        categoryId: categoryId ? String(categoryId) : undefined,
        branch: branch ? String(branch).trim() : undefined,
        department: department ? String(department).trim() : undefined,
        paymentMethod: method,
        expenseDate: parsedExpenseDate,
        receiptNote: receiptNote ? String(receiptNote).trim() : undefined,
        isRecurring: recurring,
        recurDate: parsedRecurDate,
        proofUrl: proofUrl ? String(proofUrl).trim() : undefined,
        proofFileName: proofFileName ? String(proofFileName).trim() : undefined,
        proofOriginalName: proofOriginalName
          ? String(proofOriginalName).trim()
          : undefined,
        workflowStatus: workflowStatus || "submitted",
        status: "completed",
        source: "manual",
        initiatedBy: String(actorId),
        requestedByName: req.user?.email || String(actorId),
      });

      try {
        await postExpenseToCashbook({
          orgId: org_id,
          userId: String(actorId),
          expense,
        });
      } catch (cashbookError: any) {
        await StockExpense.deleteOne({ _id: expense._id, org_id });
        throw cashbookError;
      }

      return res.status(201).json({ success: true, data: expense });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to create expense",
      });
    }
  }

  static async uploadExpenseProof(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res.status(401).json({ success: false, message: "Unauthorized" });

      if (!req.file?.buffer) {
        return res.status(400).json({
          success: false,
          message: "Proof file is required (PDF, image, or document)",
        });
      }

      const uploadDir = path.join(process.cwd(), "uploads/expense-proofs");
      await fs.mkdir(uploadDir, { recursive: true });

      const originalName = req.file.originalname || "proof";
      const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
      const baseName = path
        .basename(originalName, path.extname(originalName))
        .replace(/[^a-zA-Z0-9]/g, "_");
      const mime = String(req.file.mimetype || "").toLowerCase();
      const isImage =
        mime.startsWith("image/") ||
        /\.(png|jpe?g|webp|gif|bmp|tiff?)$/i.test(originalName);

      let filename: string;
      let mimeType: string;
      let size: number;

      if (isImage) {
        filename = `${baseName}-${uniqueSuffix}.webp`;
        const outPath = path.join(uploadDir, filename);
        const webpBuffer = await sharp(req.file.buffer)
          .rotate()
          .webp({ quality: 80 })
          .toBuffer();
        await fs.writeFile(outPath, webpBuffer);
        mimeType = "image/webp";
        size = webpBuffer.length;
      } else {
        const ext = path.extname(originalName) || "";
        filename = `${baseName}-${uniqueSuffix}${ext}`;
        await fs.writeFile(path.join(uploadDir, filename), req.file.buffer);
        mimeType = req.file.mimetype || "application/octet-stream";
        size = req.file.buffer.length;
      }

      const proofUrl = `/uploads/expense-proofs/${filename}`;
      return res.status(201).json({
        success: true,
        data: {
          proofUrl,
          proofFileName: filename,
          proofOriginalName: originalName,
          mimeType,
          size,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to upload expense proof",
      });
    }
  }

  static async updateExpenseWorkflow(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      const { expenseId } = req.params;
      const { workflowStatus } = req.body || {};

      if (!org_id || !actorId)
        return res.status(401).json({ success: false, message: "Unauthorized" });

      const allowed = ["draft", "submitted", "approved", "paid", "posted"];
      if (!allowed.includes(workflowStatus)) {
        return res.status(400).json({ success: false, message: "Invalid workflow status" });
      }

      const expense = await StockExpense.findOne({ _id: expenseId, org_id });
      if (!expense)
        return res.status(404).json({ success: false, message: "Expense not found" });

      expense.workflowStatus = workflowStatus;
      if (workflowStatus === "approved") {
        expense.approvedBy = String(actorId);
        expense.approvedAt = new Date();
      }
      await expense.save();

      return res.status(200).json({ success: true, data: expense });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to update expense",
      });
    }
  }

  static async getExpenseClaims(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res.status(401).json({ success: false, message: "Unauthorized" });

      const source = String(req.query.source || "").trim();
      const employeeId = String(req.query.employeeId || "").trim();
      const query: Record<string, unknown> = { org_id };
      if (source) query.source = source;
      if (employeeId) query.employeeId = employeeId;
      const claims = await StockExpenseClaim.find(query)
        .sort({ createdAt: -1 })
        .lean();
      return res.status(200).json({ success: true, data: claims });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch expense claims",
      });
    }
  }

  static async createExpenseClaim(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      if (!org_id || !actorId)
        return res.status(401).json({ success: false, message: "Unauthorized" });

      const { employeeId, employeeName, items, purpose, receiptNote, status, woId, woNumber, lineKey, source } = req.body || {};
      const role = String(req.user?.role || "");
      const isFieldEngineer = ["technical_service_engineer", "technical_service_lead"].includes(role);
      let resolvedEmployeeId = String(employeeId || "").trim();
      let resolvedEmployeeName = String(employeeName || "").trim();
      let resolvedSource =
        source === "engineer" || source === "sales_planner" ? source : "manual";
      if (isFieldEngineer) {
        resolvedEmployeeId = String(actorId);
        resolvedSource = "engineer";
        const me = await User.findById(actorId).select("firstName lastName email").lean();
        const name = `${me?.firstName || ""} ${me?.lastName || ""}`.trim();
        resolvedEmployeeName = name || resolvedEmployeeName || String(req.user?.email || "Engineer");
      }
      if (!resolvedEmployeeId || !resolvedEmployeeName || !Array.isArray(items) || !items.length || !purpose) {
        return res.status(400).json({
          success: false,
          message: "employeeId, employeeName, items and purpose are required",
        });
      }

      const totalAmount = items.reduce(
        (sum: number, item: any) => sum + Number(item.amount || 0),
        0,
      );
      const claimNumber = `CLM-${Date.now().toString().slice(-8)}`;
      const claimStatus = status === "submitted" ? "submitted" : "draft";
      const resolvedWoId = woId ? String(woId).trim() : "";
      const resolvedWoNumber = woNumber ? String(woNumber).trim() : "";
      const resolvedLineKey = String(lineKey || "").trim() || (resolvedWoId ? "all" : "");
      if (resolvedSource === "engineer" && resolvedWoId) {
        const existing = await StockExpenseClaim.find({
          org_id,
          employeeId: resolvedEmployeeId,
          status: { $ne: "rejected" },
          $or: [
            { woId: resolvedWoId },
            ...(resolvedWoNumber ? [{ woId: resolvedWoNumber }, { woNumber: resolvedWoNumber }] : []),
          ],
        })
          .select("lineKey")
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
      }

      const claim = await StockExpenseClaim.create({
        org_id,
        claimNumber,
        employeeId: resolvedEmployeeId,
        employeeName: resolvedEmployeeName,
        items: items.map((item: any) => ({
          description: String(item.description || "").trim(),
          amount: Number(item.amount || 0),
          category: item.category ? String(item.category) : undefined,
        })),
        totalAmount: Number(totalAmount.toFixed(2)),
        purpose: String(purpose).trim(),
        receiptNote: receiptNote ? String(receiptNote).trim() : undefined,
        status: claimStatus,
        submittedAt: claimStatus === "submitted" ? new Date() : undefined,
        source: resolvedSource,
        woId: resolvedWoId || undefined,
        woNumber: resolvedWoNumber || undefined,
        lineKey: resolvedLineKey || undefined,
      });

      if (claim.source === "engineer") {
        void notifyTechnicalService({
          org_id,
          type: "expenseUpdates",
          actorId: String(actorId),
          userIds: [],
          title: "Expense claim submitted",
          message: `${claim.employeeName} submitted ${claim.claimNumber} · ${claim.purpose} · ${Number(claim.totalAmount || 0).toLocaleString()}`,
          related_entity_type: "expense_claim",
          related_entity_id: String(claim._id),
        }).catch(() => undefined);
      }

      return res.status(201).json({ success: true, data: claim });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to create expense claim",
      });
    }
  }

  static async updateExpenseClaimStatus(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      const { claimId } = req.params;
      const { status, rejectionReason } = req.body || {};

      if (!org_id || !actorId)
        return res.status(401).json({ success: false, message: "Unauthorized" });

      const claim = await StockExpenseClaim.findOne({ _id: claimId, org_id });
      if (!claim)
        return res.status(404).json({ success: false, message: "Claim not found" });

      const allowed = ["draft", "submitted", "approved", "rejected", "reimbursed", "paid"];
      const nextStatus = status === "reimbursed" ? "paid" : String(status || "");
      if (!allowed.includes(nextStatus)) {
        return res.status(400).json({ success: false, message: "Invalid claim status" });
      }

      claim.status = nextStatus as typeof claim.status;
      if (nextStatus === "approved") {
        claim.approvedBy = String(actorId);
        claim.approvedAt = new Date();
      }
      if (nextStatus === "rejected") {
        claim.rejectionReason = rejectionReason ? String(rejectionReason) : "Rejected";
      }
      if (nextStatus === "paid") {
        claim.paidAt = new Date();
        if (!claim.approvedAt) {
          claim.approvedBy = String(actorId);
          claim.approvedAt = new Date();
        }
      }
      await claim.save();

      if (claim.source === "engineer") {
        void notifyTechnicalService({
          org_id,
          type: "expenseUpdates",
          actorId: String(actorId),
          userIds: [String(claim.employeeId)],
          title: `Expense claim ${nextStatus}`,
          message: `${claim.claimNumber} was ${nextStatus}${claim.rejectionReason ? ` · ${claim.rejectionReason}` : ""}`,
          related_entity_type: "expense_claim",
          related_entity_id: String(claim._id),
        }).catch(() => undefined);
      }

      if (nextStatus === "paid") {
        const alreadyPosted = await StockExpense.findOne({
          org_id,
          claimId: String(claim._id),
        }).lean();
        if (!alreadyPosted) {
          const lineItems =
            Array.isArray(claim.items) && claim.items.length > 0
              ? claim.items
              : [
                  {
                    description: claim.purpose,
                    amount: claim.totalAmount,
                    category: "Employee Claims",
                  },
                ];

          for (const item of lineItems) {
            const amount = Number(item.amount || 0);
            if (!Number.isFinite(amount) || amount <= 0) continue;
            await StockExpense.create({
              org_id,
              expenseNumber: `EXP-${Date.now().toString().slice(-8)}`,
              expenseType: "claim",
              payerPhone: "COMPANY",
              payeePhone: claim.employeeName || claim.employeeId,
              amount: Number(amount.toFixed(2)),
              purpose: String(item.description || claim.purpose).trim(),
              description: `Settled claim ${claim.claimNumber}${
                claim.plannerDate ? ` · planner ${claim.plannerDate}` : ""
              }`,
              category: item.category || "Employee Claims",
              expenseDate: new Date(),
              workflowStatus: "paid",
              status: "completed",
              source: claim.source === "sales_planner" ? "claim" : "claim",
              initiatedBy: String(actorId),
              requestedByName: claim.employeeName,
              claimId: String(claim._id),
            });
          }
        }
      }

      return res.status(200).json({ success: true, data: claim });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to update claim",
      });
    }
  }

  static async getReceivablesSummary(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res.status(401).json({ success: false, message: "Unauthorized" });

      const invoices = await StockInvoice.find({
        org_id,
        status: { $ne: "cancelled" },
      }).lean();
      const invoiceIds = invoices.map((invoice: any) => String(invoice._id));
      const payments = await StockInvoicePayment.find({
        org_id,
        invoiceId: { $in: invoiceIds },
      }).lean();
      const creditNotes = await CreditNote.find({
        org_id,
        status: { $in: ["issued", "applied"] },
      }).lean();

      const paymentsByInvoice = new Map<string, any[]>();
      for (const payment of payments) {
        const key = String(payment.invoiceId);
        paymentsByInvoice.set(key, [...(paymentsByInvoice.get(key) || []), payment]);
      }

      const summaries = invoices.map((invoice: any) =>
        buildInvoicePaymentSummary(invoice, paymentsByInvoice.get(String(invoice._id)) || []),
      );

      const totalInvoiced = summaries.reduce((sum, row) => sum + Number(row.subTotal || 0), 0);
      const totalCollected = summaries.reduce((sum, row) => sum + Number(row.paidAmount || 0), 0);
      const totalOutstanding = summaries.reduce(
        (sum, row) => sum + Number(row.balanceRemaining || 0),
        0,
      );
      const debtorCount = summaries.filter((row) => Number(row.balanceRemaining || 0) > 0).length;
      const creditNoteTotal = creditNotes.reduce(
        (sum, note) => sum + Number(note.subTotal || 0),
        0,
      );

      return res.status(200).json({
        success: true,
        data: {
          totalInvoiced: Number(totalInvoiced.toFixed(2)),
          totalCollected: Number(totalCollected.toFixed(2)),
          totalOutstanding: Number(totalOutstanding.toFixed(2)),
          debtorCount,
          invoiceCount: summaries.length,
          creditNoteTotal: Number(creditNoteTotal.toFixed(2)),
          creditNoteCount: creditNotes.length,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch receivables summary",
      });
    }
  }

  static async getReceivablesClients(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res.status(401).json({ success: false, message: "Unauthorized" });

      const invoices = await StockInvoice.find({
        org_id,
        status: { $ne: "cancelled" },
      }).lean();
      const invoiceIds = invoices.map((invoice: any) => String(invoice._id));
      const payments = await StockInvoicePayment.find({
        org_id,
        invoiceId: { $in: invoiceIds },
      }).lean();

      const paymentsByInvoice = new Map<string, any[]>();
      for (const payment of payments) {
        const key = String(payment.invoiceId);
        paymentsByInvoice.set(key, [...(paymentsByInvoice.get(key) || []), payment]);
      }

      const clientMap = new Map<string, any>();
      for (const invoice of invoices) {
        const client = (invoice as any).client || {};
        const key = `${client.name}|${client.number}|${client.location}`;
        if (!client.name) continue;

        const summary = buildInvoicePaymentSummary(
          invoice,
          paymentsByInvoice.get(String(invoice._id)) || [],
        );

        if (!clientMap.has(key)) {
          clientMap.set(key, {
            client,
            invoiceCount: 0,
            totalInvoiced: 0,
            totalPaid: 0,
            balanceRemaining: 0,
          });
        }

        const row = clientMap.get(key);
        row.invoiceCount += 1;
        row.totalInvoiced += Number(summary.subTotal || 0);
        row.totalPaid += Number(summary.paidAmount || 0);
        row.balanceRemaining += Number(summary.balanceRemaining || 0);
      }

      const data = Array.from(clientMap.values())
        .map((row) => ({
          ...row,
          totalInvoiced: Number(row.totalInvoiced.toFixed(2)),
          totalPaid: Number(row.totalPaid.toFixed(2)),
          balanceRemaining: Number(row.balanceRemaining.toFixed(2)),
        }))
        .sort((a, b) => b.balanceRemaining - a.balanceRemaining);

      return res.status(200).json({ success: true, data });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch receivables clients",
      });
    }
  }

  static async getCustomerStatement(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res.status(401).json({ success: false, message: "Unauthorized" });

      const { clientName, clientNumber, clientLocation, from, to } = req.query as Record<
        string,
        string
      >;

      if (!clientName || !clientNumber) {
        return res.status(400).json({
          success: false,
          message: "clientName and clientNumber are required",
        });
      }

      const parseDay = (value: string | undefined, fallback: Date, endOfDay = false) => {
        if (!value || value === "undefined" || value === "null" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
          return fallback
        }
        const parsed = new Date(endOfDay ? `${value}T23:59:59.999` : `${value}T00:00:00`)
        return Number.isNaN(parsed.getTime()) ? fallback : parsed
      }
      const yearStart = new Date(new Date().getFullYear(), 0, 1)
      const yearEnd = new Date(new Date().getFullYear(), 11, 31, 23, 59, 59, 999)
      const fromDate = parseDay(from, yearStart)
      const toDate = parseDay(to, yearEnd, true)

      const invoices = await StockInvoice.find({
        org_id,
        status: { $ne: "cancelled" },
        "client.name": String(clientName).trim(),
        "client.number": String(clientNumber).trim(),
        ...(clientLocation ? { "client.location": String(clientLocation).trim() } : {}),
      }).lean();

      const invoiceIds = invoices.map((invoice: any) => String(invoice._id));
      const [payments, creditNotes] = await Promise.all([
        StockInvoicePayment.find({ org_id, invoiceId: { $in: invoiceIds } }).lean(),
        CreditNote.find({
          org_id,
          status: { $in: ["issued", "applied"] },
          "client.name": String(clientName).trim(),
          "client.number": String(clientNumber).trim(),
        }).lean(),
      ]);

      type StatementLine = {
        date: string
        reference: string
        description: string
        type: "invoice" | "payment" | "credit_note"
        debit: number
        credit: number
      };

      const lines: StatementLine[] = [];

      for (const invoice of invoices) {
        const createdAt = new Date((invoice as any).createdAt);
        if (createdAt >= fromDate && createdAt <= toDate) {
          lines.push({
            date: createdAt.toISOString(),
            reference: (invoice as any).invoiceNumber,
            description: `Sales invoice — ${(invoice as any).client?.name || ""}`,
            type: "invoice",
            debit: Number((invoice as any).subTotal || 0),
            credit: 0,
          });
        }
      }

      for (const payment of payments) {
        const paidAt = new Date((payment as any).paidAt || (payment as any).createdAt);
        if (paidAt >= fromDate && paidAt <= toDate) {
          lines.push({
            date: paidAt.toISOString(),
            reference: (payment as any).reference || `PAY-${String(payment._id).slice(-6)}`,
            description: `Payment (${String((payment as any).paymentMethod || "").toUpperCase()}) — ${(payment as any).invoiceNumber || ""}`,
            type: "payment",
            debit: 0,
            credit: Number((payment as any).amount || 0),
          });
        }
      }

      for (const note of creditNotes) {
        const createdAt = new Date((note as any).createdAt);
        if (createdAt >= fromDate && createdAt <= toDate) {
          lines.push({
            date: createdAt.toISOString(),
            reference: (note as any).creditNoteNumber,
            description: `Credit note — ${(note as any).invoiceNumber}`,
            type: "credit_note",
            debit: 0,
            credit: Number((note as any).subTotal || 0),
          });
        }
      }

      lines.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

      let runningBalance = 0;
      const linesWithBalance = lines.map((line) => {
        runningBalance = Number((runningBalance + line.debit - line.credit).toFixed(2));
        return { ...line, balance: runningBalance };
      });

      const openingBalance = 0;
      const closingBalance = linesWithBalance.length
        ? linesWithBalance[linesWithBalance.length - 1].balance
        : openingBalance;

      return res.status(200).json({
        success: true,
        data: {
          client: {
            name: String(clientName).trim(),
            number: String(clientNumber).trim(),
            location: clientLocation ? String(clientLocation).trim() : "",
          },
          period: {
            from: fromDate.toISOString(),
            to: toDate.toISOString(),
          },
          openingBalance,
          closingBalance,
          totalDebit: Number(lines.reduce((sum, line) => sum + line.debit, 0).toFixed(2)),
          totalCredit: Number(lines.reduce((sum, line) => sum + line.credit, 0).toFixed(2)),
          lines: linesWithBalance,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch customer statement",
      });
    }
  }

  static async getAccountsPayments(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const invoices = await StockInvoice.find({
        org_id,
        status: { $ne: "cancelled" },
      })
        .sort({ createdAt: -1 })
        .lean();
      const invoiceIds = invoices.map((invoice: any) => String(invoice._id));

      const payments = await StockInvoicePayment.find({
        org_id,
        invoiceId: { $in: invoiceIds },
      })
        .sort({ paidAt: -1, createdAt: -1 })
        .lean();

      const [debitNotes, creditNotes] = await Promise.all([
        DebitNote.find({
          org_id,
          invoiceId: { $in: invoiceIds },
          status: "issued",
        }).lean(),
        CreditNote.find({
          org_id,
          invoiceId: { $in: invoiceIds },
          status: { $in: ["issued", "applied"] },
        }).lean(),
      ]);

      const paymentsByInvoice = new Map<string, any[]>();
      for (const payment of payments) {
        const key = String(payment.invoiceId);
        const existing = paymentsByInvoice.get(key) || [];
        existing.push(payment);
        paymentsByInvoice.set(key, existing);
      }

      const debitByInvoice = new Map<string, number>();
      for (const note of debitNotes) {
        const key = String(note.invoiceId);
        debitByInvoice.set(
          key,
          Number(((debitByInvoice.get(key) || 0) + Number(note.subTotal || 0)).toFixed(2)),
        );
      }
      const creditByInvoice = new Map<string, number>();
      for (const note of creditNotes) {
        const key = String(note.invoiceId);
        creditByInvoice.set(
          key,
          Number(((creditByInvoice.get(key) || 0) + Number(note.subTotal || 0)).toFixed(2)),
        );
      }

      const data = invoices
        .map((invoice: any) => {
          const invoicePayments =
            paymentsByInvoice.get(String(invoice._id)) || [];
          return buildInvoicePaymentSummary(invoice, invoicePayments, {
            debitTotal: debitByInvoice.get(String(invoice._id)) || 0,
            creditTotal: creditByInvoice.get(String(invoice._id)) || 0,
          });
        });

      return res.status(200).json({ success: true, data });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch payment management data",
      });
    }
  }

  static async getAccountsClients(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const [quotations, invoices, sales] = await Promise.all([
        StockQuotation.find({ org_id })
          .select("quotationNumber client subTotal status createdAt")
          .sort({ createdAt: -1 })
          .lean(),
        StockInvoice.find({ org_id, status: { $ne: "cancelled" } })
          .select("invoiceNumber client subTotal status createdAt")
          .sort({ createdAt: -1 })
          .lean(),
        StockSale.find({ org_id, isWalkInClient: { $ne: true } })
          .select(
            "buyerName buyerNumber buyerLocation quantitySold soldPrice receiptNumber createdAt",
          )
          .sort({ createdAt: -1 })
          .lean(),
      ]);

      const invoiceIds = invoices.map((invoice: any) => String(invoice._id));
      const payments = await StockInvoicePayment.find({
        org_id,
        invoiceId: { $in: invoiceIds },
      })
        .select(
          "invoiceId invoiceNumber amount paymentMethod reference paidAt createdAt",
        )
        .sort({ paidAt: -1, createdAt: -1 })
        .lean();

      const paymentsByInvoice = new Map<string, any[]>();
      for (const payment of payments) {
        const key = String(payment.invoiceId);
        const existing = paymentsByInvoice.get(key) || [];
        existing.push(payment);
        paymentsByInvoice.set(key, existing);
      }

      const clientsMap = new Map<string, any>();

      const ensureClient = (client: {
        name?: string;
        number?: string;
        location?: string;
      }) => {
        const normalized = buildClientSourceKey(client);
        if (
          !normalized.sourceName ||
          !normalized.sourceNumber ||
          !normalized.sourceLocation
        )
          return null;

        const key = `${normalized.sourceName}|${normalized.sourceNumber}|${normalized.sourceLocation}`;
        if (!clientsMap.has(key)) {
          clientsMap.set(key, {
            key,
            client: {
              name: String(client.name || "").trim(),
              number: String(client.number || "").trim(),
              location: String(client.location || "").trim(),
            },
            quotationsCount: 0,
            quotationsValue: 0,
            pendingQuotationsCount: 0,
            invoicesCount: 0,
            purchasesValue: 0,
            paidAmount: 0,
            debtAmount: 0,
            salesCount: 0,
            salesValue: 0,
            lastActivityAt: null,
            activities: [],
          });
        }

        return clientsMap.get(key);
      };

      for (const quotation of quotations) {
        const clientRecord = ensureClient((quotation as any).client);
        if (!clientRecord) continue;

        const subTotal = Number((quotation as any).subTotal || 0);
        const createdAt = (quotation as any).createdAt;

        clientRecord.quotationsCount += 1;
        clientRecord.quotationsValue += subTotal;
        const qStatus = String((quotation as any).status || "");
        if (qStatus === "draft" || qStatus === "pending_approval") {
          clientRecord.pendingQuotationsCount += 1;
        }
        clientRecord.activities.push({
          type: "quotation",
          reference: (quotation as any).quotationNumber,
          amount: subTotal,
          status: (quotation as any).status,
          date: createdAt,
        });

        if (
          !clientRecord.lastActivityAt ||
          new Date(createdAt) > new Date(clientRecord.lastActivityAt)
        ) {
          clientRecord.lastActivityAt = createdAt;
        }
      }

      for (const invoice of invoices) {
        const clientRecord = ensureClient((invoice as any).client);
        if (!clientRecord) continue;

        const subTotal = Number((invoice as any).subTotal || 0);
        const createdAt = (invoice as any).createdAt;
        const invoicePayments =
          paymentsByInvoice.get(String((invoice as any)._id)) || [];
        const paidAmount = invoicePayments.reduce(
          (sum, payment) => sum + Number(payment.amount || 0),
          0,
        );
        const debtAmount = Math.max(
          0,
          Number((subTotal - paidAmount).toFixed(2)),
        );

        clientRecord.invoicesCount += 1;
        clientRecord.purchasesValue += subTotal;
        clientRecord.paidAmount += paidAmount;
        clientRecord.debtAmount += debtAmount;

        clientRecord.activities.push({
          type: "invoice",
          reference: (invoice as any).invoiceNumber,
          amount: subTotal,
          paidAmount: Number(paidAmount.toFixed(2)),
          debtAmount,
          status: (invoice as any).status,
          date: createdAt,
        });

        for (const payment of invoicePayments) {
          const paymentDate = payment.paidAt || payment.createdAt;
          clientRecord.activities.push({
            type: "payment",
            reference: payment.invoiceNumber || (invoice as any).invoiceNumber,
            amount: Number(payment.amount || 0),
            paymentMethod: payment.paymentMethod,
            externalReference: payment.reference,
            date: paymentDate,
          });

          if (
            !clientRecord.lastActivityAt ||
            new Date(paymentDate) > new Date(clientRecord.lastActivityAt)
          ) {
            clientRecord.lastActivityAt = paymentDate;
          }
        }

        if (
          !clientRecord.lastActivityAt ||
          new Date(createdAt) > new Date(clientRecord.lastActivityAt)
        ) {
          clientRecord.lastActivityAt = createdAt;
        }
      }

      for (const sale of sales) {
        const clientRecord = ensureClient({
          name: String((sale as any).buyerName || "").trim(),
          number: String((sale as any).buyerNumber || "").trim(),
          location: String((sale as any).buyerLocation || "").trim(),
        });
        if (!clientRecord) continue;

        const saleAmount =
          Number((sale as any).soldPrice || 0) *
          Number((sale as any).quantitySold || 0);
        const createdAt = (sale as any).createdAt;

        clientRecord.salesCount += 1;
        clientRecord.salesValue += saleAmount;
        clientRecord.activities.push({
          type: "sale",
          reference: (sale as any).receiptNumber,
          amount: Number(saleAmount.toFixed(2)),
          date: createdAt,
        });

        if (
          !clientRecord.lastActivityAt ||
          new Date(createdAt) > new Date(clientRecord.lastActivityAt)
        ) {
          clientRecord.lastActivityAt = createdAt;
        }
      }

      const profiles = await StockClient.find({ org_id })
        .select(
          "sourceName sourceNumber sourceLocation legalName contactPerson email contacts groupIds",
        )
        .lean();

      const profileByKey = new Map<string, any>();
      for (const profile of profiles) {
        const source = buildClientSourceKey(profile as any);
        if (
          !source.sourceName ||
          !source.sourceNumber ||
          !source.sourceLocation
        ) {
          continue;
        }
        profileByKey.set(
          `${source.sourceName}|${source.sourceNumber}|${source.sourceLocation}`,
          profile,
        );
      }

      const data = Array.from(clientsMap.values())
        .map((row: any) => {
          const profile = profileByKey.get(row.key);
          return {
            ...row,
            client: {
              ...row.client,
              contactPerson:
                profile?.contactPerson || row.client?.contactPerson,
              email: profile?.email || row.client?.email,
            },
            contacts: Array.isArray(profile?.contacts) ? profile.contacts : [],
            groupIds: Array.isArray(profile?.groupIds) ? profile.groupIds : [],
            isSavedClient: Boolean(profile),
            quotationsValue: Number(row.quotationsValue.toFixed(2)),
            purchasesValue: Number(row.purchasesValue.toFixed(2)),
            paidAmount: Number(row.paidAmount.toFixed(2)),
            debtAmount: Number(row.debtAmount.toFixed(2)),
            salesValue: Number(row.salesValue.toFixed(2)),
            activities: (row.activities || [])
              .sort(
                (a: any, b: any) =>
                  new Date(b.date || 0).getTime() -
                  new Date(a.date || 0).getTime(),
              )
              .slice(0, 50),
          };
        })
        .sort(
          (a: any, b: any) =>
            new Date(b.lastActivityAt || 0).getTime() -
            new Date(a.lastActivityAt || 0).getTime(),
        );

      const requestedPage = Number(req.query.page);
      const requestedLimit = Number(req.query.limit);
      const paginated =
        Number.isFinite(requestedPage) || Number.isFinite(requestedLimit);
      if (!paginated) {
        return res.status(200).json({ success: true, data });
      }

      const page = Math.max(
        1,
        Number.isFinite(requestedPage) ? requestedPage : 1,
      );
      const limit = Math.min(
        100,
        Math.max(1, Number.isFinite(requestedLimit) ? requestedLimit : 20),
      );
      const total = data.length;
      const start = (page - 1) * limit;
      return res.status(200).json({
        success: true,
        data: data.slice(start, start + limit),
        meta: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
          hasMore: page * limit < total,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch accounts clients",
      });
    }
  }

  static async getBulkSmsAudience(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      if (!isAdminRole(req.user?.role)) {
        return res
          .status(403)
          .json({ success: false, message: "Only admin/HR can use bulk SMS" });
      }

      const audience = await buildBulkSmsAudience(org_id, req.query || {});
      return res
        .status(200)
        .json({ success: true, data: audience.clients, meta: audience.meta });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to build SMS audience",
      });
    }
  }

  static async getBulkEmailAudience(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      if (!isAdminRole(req.user?.role)) {
        return res
          .status(403)
          .json({ success: false, message: "Only admin/HR can use bulk email" });
      }

      const audience = await buildBulkSmsAudience(org_id, req.query || {}, "email");
      const { suppressedEmailSet, normalizeMarketingEmail } = await import(
        "../lib/email-suppression"
      );
      const blocked = await suppressedEmailSet(org_id);
      const matching = audience.clients.length;
      const eligible = audience.clients.filter(
        (client: any) =>
          !blocked.has(normalizeMarketingEmail(String(client.email || ""))),
      );
      return res.status(200).json({
        success: true,
        data: eligible,
        meta: {
          ...audience.meta,
          matching,
          validEmail: matching,
          eligible: eligible.length,
          excluded: matching - eligible.length,
          suppressed: matching - eligible.length,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to build Email audience",
      });
    }
  }

  static async getBulkEmailCampaigns(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({
          success: false,
          message: "Only admin/HR can view bulk email campaigns",
        });
      }

      const { isListmonkEnabled, syncListmonkCampaigns } = await import("../lib/listmonk");
      if (await isListmonkEnabled(org_id)) {
        await syncListmonkCampaigns(org_id);
      }

      const campaigns = await EmailCampaign.find({ org_id })
        .sort({ createdAt: -1 })
        .limit(30)
        .lean();
      return res.status(200).json({ success: true, data: campaigns });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch Email campaigns",
      });
    }
  }

  static async sendBulkEmailCampaign(req: AuthenticatedRequest, res: Response) {
    return EmailMarketingController.launchCampaign(req, res);
  }

  static async getBulkSmsCampaigns(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({
          success: false,
          message: "Only admin/HR can view bulk SMS campaigns",
        });
      }

      const campaigns = await BulkSmsCampaign.find({ org_id })
        .sort({ createdAt: -1 })
        .limit(30)
        .lean();
      return res.status(200).json({ success: true, data: campaigns });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch SMS campaigns",
      });
    }
  }

  static async sendBulkSmsCampaign(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = req.user?.userId;
      if (!org_id || !userId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({
          success: false,
          message: "Only admin/HR can send bulk SMS campaigns",
        });
      }

      const name = String(req.body?.name || "").trim();
      const message = String(req.body?.message || "").trim();
      const filters = req.body?.filters || {};
      const selectedRecipientKeys = Array.isArray(
        req.body?.selectedRecipientKeys,
      )
        ? req.body.selectedRecipientKeys.map((key: any) => String(key))
        : [];

      if (!name)
        return res
          .status(400)
          .json({ success: false, message: "Campaign name is required" });
      if (!message)
        return res
          .status(400)
          .json({ success: false, message: "Message is required" });
      if (name.length > 120)
        return res.status(400).json({
          success: false,
          message: "Campaign name is too long (max 120 characters)",
        });
      if (message.length > 800)
        return res.status(400).json({
          success: false,
          message: "Message is too long (max 800 characters)",
        });

      const audience = await buildBulkSmsAudience(org_id, filters);
      let recipients = audience.clients;

      if (selectedRecipientKeys.length > 0) {
        const selected = new Set(selectedRecipientKeys);
        recipients = recipients.filter((recipient) =>
          selected.has(recipient.key),
        );
      }

      if (recipients.length === 0) {
        return res.status(400).json({
          success: false,
          message: "No recipients selected for this campaign",
        });
      }

      const company = await Company.findById(org_id)
        .select("name dispatchSmsSettings")
        .lean();
      const smsSenderName = String(
        company?.dispatchSmsSettings?.smsSenderName ||
          company?.name ||
          "ELEVATE",
      ).trim();

      const recipientResults = [];
      const seenPhones = new Map<
        string,
        { key: string; name: string; phone: string }
      >();

      for (const recipient of recipients) {
        if (!hasValidSmsPhone(recipient.phone)) {
          recipientResults.push({
            key: recipient.key,
            name: recipient.name,
            phone: recipient.phone,
            location: recipient.location,
            status: "skipped",
            skipReason: "invalid_phone",
            errorMessage: "Missing or invalid phone number",
          });
          continue;
        }

        const normalizedPhone = smsService.normalizePhone(recipient.phone);
        const contactLabel =
          recipient.contactName ||
          recipient.contactPerson ||
          recipient.name;
        const alreadySentTo = seenPhones.get(normalizedPhone);

        if (alreadySentTo) {
          recipientResults.push({
            key: recipient.key,
            name: recipient.name,
            phone: recipient.phone,
            normalizedPhone,
            location: recipient.location,
            status: "skipped",
            skipReason: "duplicate",
            duplicateOfKey: alreadySentTo.key,
            duplicateOfName: alreadySentTo.name,
            errorMessage: `Duplicate number — already sent once to ${alreadySentTo.name} (${alreadySentTo.phone})`,
          });
          continue;
        }

        seenPhones.set(normalizedPhone, {
          key: recipient.key,
          name: contactLabel,
          phone: recipient.phone,
        });

        const personalizedMessage = personalizeBulkSmsMessage(
          message,
          recipient,
        );

        try {
          const smsResult = await smsService.sendDispatchSms({
            to: recipient.phone,
            message: personalizedMessage,
            senderName: smsSenderName,
          });

          recipientResults.push({
            key: recipient.key,
            name: recipient.name,
            phone: recipient.phone,
            normalizedPhone: smsResult.normalizedTo || normalizedPhone,
            location: recipient.location,
            status: smsResult.success ? "sent" : "failed",
            providerMessageId: smsResult.providerMessageId,
            providerRawResponse: smsResult.providerRawResponse,
            errorMessage: smsResult.success ? undefined : smsResult.error,
            sentAt: smsResult.success ? new Date() : undefined,
          });
        } catch (sendError: any) {
          recipientResults.push({
            key: recipient.key,
            name: recipient.name,
            phone: recipient.phone,
            normalizedPhone,
            location: recipient.location,
            status: "failed",
            errorMessage: sendError?.message || "Failed to send SMS",
          });
        }
      }

      const sentCount = recipientResults.filter(
        (recipient) => recipient.status === "sent",
      ).length;
      const failedCount = recipientResults.filter(
        (recipient) => recipient.status === "failed",
      ).length;
      const skippedCount = recipientResults.filter(
        (recipient) => recipient.status === "skipped",
      ).length;
      const duplicateCount = recipientResults.filter(
        (recipient) =>
          recipient.status === "skipped" &&
          recipient.skipReason === "duplicate",
      ).length;

      const campaign = await BulkSmsCampaign.create({
        org_id,
        name,
        message,
        filters,
        audienceCount: recipients.length,
        sentCount,
        deliveredCount: 0,
        failedCount,
        skippedCount,
        duplicateCount,
        status:
          failedCount > 0
            ? sentCount > 0
              ? "completed_with_errors"
              : "failed"
            : "completed",
        recipients: recipientResults,
        createdBy: String(userId),
      });

      const uniqueSentTarget = seenPhones.size;
      return res.status(201).json({
        success: true,
        message:
          duplicateCount > 0
            ? `Campaign sent to ${sentCount}/${uniqueSentTarget} unique numbers (${duplicateCount} duplicate${duplicateCount === 1 ? "" : "s"} skipped)`
            : `Campaign sent to ${sentCount}/${recipients.length} clients`,
        data: campaign,
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to send bulk SMS campaign",
      });
    }
  }

  static async addInvoicePayment(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      if (!org_id || !actorId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { invoiceId } = req.params;
      const { amount, paymentMethod, reference, note, paidAt } = req.body || {};

      const numericAmount = Number(amount);
      if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
        return res.status(400).json({
          success: false,
          message: "Valid payment amount is required",
        });
      }

      const invoice = await StockInvoice.findOne({ _id: invoiceId, org_id });
      if (!invoice)
        return res
          .status(404)
          .json({ success: false, message: "Invoice not found" });
      if (invoice.status === "cancelled") {
        return res.status(400).json({
          success: false,
          message: "Cannot add payment to cancelled invoice",
        });
      }

      const existingPayments = await StockInvoicePayment.find({
        org_id,
        invoiceId: String(invoice._id),
      }).lean();

      const [debitNotes, creditNotes] = await Promise.all([
        DebitNote.find({
          org_id,
          invoiceId: String(invoice._id),
          status: "issued",
        }).lean(),
        CreditNote.find({
          org_id,
          invoiceId: String(invoice._id),
          status: { $in: ["issued", "applied"] },
        }).lean(),
      ]);
      const debitTotal = debitNotes.reduce(
        (sum, note) => sum + Number(note.subTotal || 0),
        0,
      );
      const creditTotal = creditNotes.reduce(
        (sum, note) => sum + Number(note.subTotal || 0),
        0,
      );

      const paymentSummary = buildInvoicePaymentSummary(
        invoice,
        existingPayments,
        { debitTotal, creditTotal },
      );
      const balanceRemaining = Number(paymentSummary.balanceRemaining || 0);

      if (numericAmount > balanceRemaining) {
        return res.status(400).json({
          success: false,
          message: `Payment exceeds remaining balance (${balanceRemaining.toFixed(2)})`,
        });
      }

      const normalizedPaidAt = paidAt ? new Date(paidAt) : new Date();
      if (Number.isNaN(normalizedPaidAt.getTime())) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid paidAt date" });
      }

      const payment = await StockInvoicePayment.create({
        org_id,
        invoiceId: String(invoice._id),
        invoiceNumber: String(invoice.invoiceNumber),
        amount: Number(numericAmount.toFixed(2)),
        paymentMethod: String(paymentMethod || "cash").trim() || "cash",
        reference: String(reference || "").trim() || undefined,
        note: String(note || "").trim() || undefined,
        paidAt: normalizedPaidAt,
        receivedBy: String(actorId),
      });

      try {
        await postInvoicePaymentToCashbook({
          orgId: org_id,
          userId: String(actorId),
          payment,
        });
      } catch (cashbookError: any) {
        await StockInvoicePayment.deleteOne({ _id: payment._id, org_id });
        throw cashbookError;
      }

      const afterSummary = buildInvoicePaymentSummary(
        invoice,
        [...existingPayments, payment],
        { debitTotal, creditTotal },
      );
      const isFullyPaid = Number(afterSummary.balanceRemaining || 0) <= 0;
      await StockInvoice.updateOne(
        { _id: invoiceId, org_id },
        { $set: { status: isFullyPaid ? "paid" : "issued" } },
      );

      return res.status(201).json({
        success: true,
        message: isFullyPaid
          ? "Payment saved. Invoice is now fully settled"
          : "Payment saved",
        data: payment,
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to add payment",
      });
    }
  }

  static async getDebtManagement(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const invoices = await StockInvoice.find({
        org_id,
        status: { $ne: "cancelled" },
      })
        .sort({ createdAt: -1 })
        .lean();
      const invoiceIds = invoices.map((invoice: any) => String(invoice._id));

      const payments = await StockInvoicePayment.find({
        org_id,
        invoiceId: { $in: invoiceIds },
      })
        .sort({ paidAt: -1, createdAt: -1 })
        .lean();

      const [debitNotes, creditNotes] = await Promise.all([
        DebitNote.find({
          org_id,
          invoiceId: { $in: invoiceIds },
          status: "issued",
        }).lean(),
        CreditNote.find({
          org_id,
          invoiceId: { $in: invoiceIds },
          status: { $in: ["issued", "applied"] },
        }).lean(),
      ]);

      const paymentsByInvoice = new Map<string, any[]>();
      for (const payment of payments) {
        const key = String(payment.invoiceId);
        const existing = paymentsByInvoice.get(key) || [];
        existing.push(payment);
        paymentsByInvoice.set(key, existing);
      }

      const debitByInvoice = new Map<string, number>();
      for (const note of debitNotes) {
        const key = String(note.invoiceId);
        debitByInvoice.set(
          key,
          Number(((debitByInvoice.get(key) || 0) + Number(note.subTotal || 0)).toFixed(2)),
        );
      }
      const creditByInvoice = new Map<string, number>();
      for (const note of creditNotes) {
        const key = String(note.invoiceId);
        creditByInvoice.set(
          key,
          Number(((creditByInvoice.get(key) || 0) + Number(note.subTotal || 0)).toFixed(2)),
        );
      }

      const data = invoices
        .map((invoice: any) => {
          const invoicePayments =
            paymentsByInvoice.get(String(invoice._id)) || [];
          return buildInvoicePaymentSummary(invoice, invoicePayments, {
            debitTotal: debitByInvoice.get(String(invoice._id)) || 0,
            creditTotal: creditByInvoice.get(String(invoice._id)) || 0,
          });
        })
        .filter((invoice: any) => Number(invoice.balanceRemaining || 0) > 0);

      return res.status(200).json({ success: true, data });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch debt management data",
      });
    }
  }

  static async getAgingDebtReport(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const invoices = await StockInvoice.find({
        org_id,
        status: { $ne: "cancelled" },
      })
        .sort({ createdAt: -1 })
        .lean();
      const invoiceIds = invoices.map((invoice: any) => String(invoice._id));
      const payments = await StockInvoicePayment.find({
        org_id,
        invoiceId: { $in: invoiceIds },
      }).lean();

      const [debitNotes, creditNotes] = await Promise.all([
        DebitNote.find({
          org_id,
          invoiceId: { $in: invoiceIds },
          status: "issued",
        }).lean(),
        CreditNote.find({
          org_id,
          invoiceId: { $in: invoiceIds },
          status: { $in: ["issued", "applied"] },
        }).lean(),
      ]);

      const paymentsByInvoice = new Map<string, any[]>();
      for (const payment of payments) {
        const key = String(payment.invoiceId);
        paymentsByInvoice.set(key, [
          ...(paymentsByInvoice.get(key) || []),
          payment,
        ]);
      }

      const debitByInvoice = new Map<string, number>();
      for (const note of debitNotes) {
        const key = String(note.invoiceId);
        debitByInvoice.set(
          key,
          Number(((debitByInvoice.get(key) || 0) + Number(note.subTotal || 0)).toFixed(2)),
        );
      }
      const creditByInvoice = new Map<string, number>();
      for (const note of creditNotes) {
        const key = String(note.invoiceId);
        creditByInvoice.set(
          key,
          Number(((creditByInvoice.get(key) || 0) + Number(note.subTotal || 0)).toFixed(2)),
        );
      }

      const buckets = {
        current: { label: "0-30 days", count: 0, amount: 0 },
        days31To60: { label: "31-60 days", count: 0, amount: 0 },
        days61To90: { label: "61-90 days", count: 0, amount: 0 },
        over90: { label: "90+ days", count: 0, amount: 0 },
      };

      const rows = invoices
        .map((invoice: any) =>
          buildInvoicePaymentSummary(
            invoice,
            paymentsByInvoice.get(String(invoice._id)) || [],
            {
              debitTotal: debitByInvoice.get(String(invoice._id)) || 0,
              creditTotal: creditByInvoice.get(String(invoice._id)) || 0,
            },
          ),
        )
        .filter((invoice: any) => Number(invoice.balanceRemaining || 0) > 0)
        .map((invoice: any) => {
          const ageDays = Math.max(
            0,
            Math.floor(
              (Date.now() -
                new Date(invoice.createdAt || Date.now()).getTime()) /
                (24 * 60 * 60 * 1000),
            ),
          );
          const bucketKey =
            ageDays <= 30
              ? "current"
              : ageDays <= 60
                ? "days31To60"
                : ageDays <= 90
                  ? "days61To90"
                  : "over90";
          buckets[bucketKey].count += 1;
          buckets[bucketKey].amount = Number(
            (
              buckets[bucketKey].amount + Number(invoice.balanceRemaining || 0)
            ).toFixed(2),
          );

          return {
            invoiceId: String(invoice._id),
            invoiceNumber: invoice.invoiceNumber,
            client: invoice.client,
            invoiceDate: invoice.createdAt,
            ageDays,
            bucket: buckets[bucketKey].label,
            subTotal: invoice.subTotal,
            paidAmount: invoice.paidAmount,
            debitTotal: invoice.debitTotal,
            creditTotal: invoice.creditTotal,
            balanceRemaining: invoice.balanceRemaining,
            nextPaymentDate: invoice.nextPaymentDate,
          };
        });

      const totalOutstanding = rows.reduce(
        (sum, row) => sum + Number(row.balanceRemaining || 0),
        0,
      );

      return res.status(200).json({
        success: true,
        data: {
          totalOutstanding: Number(totalOutstanding.toFixed(2)),
          buckets,
          rows,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch aging debt report",
      });
    }
  }

  static async getProfitMarginAnalytics(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const [products, sales, invoices] = await Promise.all([
        StockProduct.find({ org_id, isActive: { $ne: false } }).lean(),
        StockSale.find({ org_id }).lean(),
        StockInvoice.find({ org_id, status: { $ne: "cancelled" } }).lean(),
      ]);

      const productMap = new Map(
        products.map((product: any) => [String(product._id), product]),
      );
      const marginByProduct = new Map<string, any>();

      const ensureRow = (
        productId: string,
        productName: string,
        startingPrice = 0,
      ) => {
        if (!marginByProduct.has(productId)) {
          marginByProduct.set(productId, {
            productId,
            productName,
            quantity: 0,
            revenue: 0,
            estimatedCost: 0,
            grossProfit: 0,
            grossMarginPercent: 0,
          });
        }
        const row = marginByProduct.get(productId);
        row.productName = row.productName || productName;
        row.startingPrice = startingPrice;
        return row;
      };

      for (const sale of sales as any[]) {
        const product = productMap.get(String(sale.productId));
        const quantity = Number(sale.quantitySold || 0);
        const revenue = Number(sale.soldPrice || 0) * quantity;
        const unitCost = Number(product?.startingPrice || 0);
        const row = ensureRow(
          String(sale.productId),
          product?.name || "Unknown product",
          unitCost,
        );
        row.quantity += quantity;
        row.revenue += revenue;
        row.estimatedCost += unitCost * quantity;
      }

      for (const invoice of invoices as any[]) {
        for (const item of invoice.items || []) {
          const product = productMap.get(String(item.productId));
          const quantity = Number(item.quantity || 0);
          const revenue = Number(
            item.lineTotal || Number(item.unitPrice || 0) * quantity,
          );
          const unitCost = Number(product?.startingPrice || 0);
          const row = ensureRow(
            String(item.productId),
            item.productName || product?.name || "Unknown product",
            unitCost,
          );
          row.quantity += quantity;
          row.revenue += revenue;
          row.estimatedCost += unitCost * quantity;
        }
      }

      const results = Array.from(marginByProduct.values()).map((row) => {
        const grossProfit = row.revenue - row.estimatedCost;
        return {
          ...row,
          grossProfit: Number(grossProfit.toFixed(2)),
          revenue: Number(row.revenue.toFixed(2)),
          estimatedCost: Number(row.estimatedCost.toFixed(2)),
          grossMarginPercent:
            row.revenue > 0
              ? Number(((grossProfit / row.revenue) * 100).toFixed(1))
              : 0,
        };
      });

      const totals = results.reduce(
        (acc, row) => ({
          revenue: acc.revenue + row.revenue,
          estimatedCost: acc.estimatedCost + row.estimatedCost,
          grossProfit: acc.grossProfit + row.grossProfit,
        }),
        { revenue: 0, estimatedCost: 0, grossProfit: 0 },
      );

      return res.status(200).json({
        success: true,
        data: {
          totals: {
            revenue: Number(totals.revenue.toFixed(2)),
            estimatedCost: Number(totals.estimatedCost.toFixed(2)),
            grossProfit: Number(totals.grossProfit.toFixed(2)),
            grossMarginPercent:
              totals.revenue > 0
                ? Number(
                    ((totals.grossProfit / totals.revenue) * 100).toFixed(1),
                  )
                : 0,
          },
          rows: results.sort((a, b) => b.revenue - a.revenue),
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch profit margin analytics",
      });
    }
  }

  static async getFinancialBreakdown(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { startDate, endDate, branchId, userId } = req.query as any;

      // Sanitize inputs to prevent "undefined" string artifacts
      const cleanStartDate =
        startDate && startDate !== "undefined" ? startDate : null;
      const cleanEndDate = endDate && endDate !== "undefined" ? endDate : null;
      const cleanBranchId =
        branchId && branchId !== "undefined" && branchId !== "all"
          ? branchId
          : null;
      const cleanUserId =
        userId && userId !== "undefined" && userId !== "all" ? userId : null;

      const query: any = { org_id };
      const dateQuery: any = {};
      if (cleanStartDate) dateQuery.$gte = new Date(cleanStartDate);
      if (cleanEndDate) dateQuery.$lte = new Date(cleanEndDate);
      if (Object.keys(dateQuery).length > 0) query.createdAt = dateQuery;

      const branchQuery = cleanBranchId ? { branchId: cleanBranchId } : {};

      const fetchPeriodData = async (filterQuery: any) => {
        const [payments, expenses, sales, invoices, products, categoriesRaw] =
          await Promise.all([
            StockInvoicePayment.find({
              ...filterQuery,
              ...(cleanUserId ? { addedBy: cleanUserId } : {}),
            }).lean(),
            StockExpense.find({
              ...filterQuery,
              status: "completed",
              ...(cleanUserId ? { addedBy: cleanUserId } : {}),
            }).lean(),
            StockSale.find({
              ...filterQuery,
              ...(cleanUserId ? { soldBy: cleanUserId } : {}),
            }).lean(),
            StockInvoice.find({
              ...filterQuery,
              status: { $ne: "cancelled" },
              ...(cleanUserId ? { createdBy: cleanUserId } : {}),
            }).lean(),
            StockProduct.find({ org_id, isActive: { $ne: false } }).lean(),
            StockCategory.find({ org_id }).lean(),
          ]);

        const totalInflow = payments.reduce(
          (sum, p) => sum + Number(p.amount || 0),
          0,
        );
        const totalOutflow = expenses.reduce(
          (sum, e) => sum + Number(e.amount || 0),
          0,
        );

        const categoryMap = new Map(
          categoriesRaw.map((c: any) => [String(c._id), c.name]),
        );
        const productStats = new Map<string, any>();

        for (const prod of products as any[]) {
          const catName =
            categoryMap.get(String(prod.category)) ||
            prod.category ||
            "Uncategorized";
          productStats.set(String(prod._id), {
            productId: String(prod._id),
            productName: prod.name,
            category: catName,
            currentQuantity: Number(prod.currentQuantity || 0),
            unitCost: Number(prod.startingPrice || 0),
            unitPrice: Number(prod.sellingPrice || 0),
            quantitySold: 0,
            revenue: 0,
            cogs: 0,
            stockValue:
              Number(prod.currentQuantity || 0) *
              Number(prod.startingPrice || 0),
          });
        }

        for (const sale of sales as any[]) {
          const row = productStats.get(String(sale.productId));
          if (row) {
            const qty = Number(sale.quantitySold || 0);
            const rev = Number(sale.soldPrice || 0) * qty;
            row.quantitySold += qty;
            row.revenue += rev;
            row.cogs += row.unitCost * qty;
          }
        }

        for (const invoice of invoices as any[]) {
          for (const item of invoice.items || []) {
            const row = productStats.get(String(item.productId));
            if (row) {
              const qty = Number(item.quantity || 0);
              const rev = Number(
                item.lineTotal || Number(item.unitPrice || 0) * qty,
              );
              row.quantitySold += qty;
              row.revenue += rev;
              row.cogs += row.unitCost * qty;
            }
          }
        }

        const breakdown = Array.from(productStats.values()).map((row) => {
          const profit = row.revenue - row.cogs;
          const margin = row.revenue > 0 ? (profit / row.revenue) * 100 : 0;
          return { ...row, profit, margin };
        });

        const categoryStatsMap = new Map<string, any>();
        breakdown.forEach((item) => {
          if (!categoryStatsMap.has(item.category)) {
            categoryStatsMap.set(item.category, {
              category: item.category,
              revenue: 0,
              profit: 0,
              items: 0,
            });
          }
          const cat = categoryStatsMap.get(item.category);
          cat.revenue += item.revenue;
          cat.profit += item.profit;
          cat.items += 1;
        });

        const categories = Array.from(categoryStatsMap.values())
          .map((c) => ({
            ...c,
            margin: c.revenue > 0 ? (c.profit / c.revenue) * 100 : 0,
          }))
          .sort((a, b) => b.revenue - a.revenue);

        return {
          summary: {
            totalInflow,
            totalOutflow,
            netCashFlow: totalInflow - totalOutflow,
            totalRevenue: breakdown.reduce((sum, r) => sum + r.revenue, 0),
            totalProfit: breakdown.reduce((sum, r) => sum + r.profit, 0),
            totalInventoryValue: breakdown.reduce(
              (sum, r) => sum + r.stockValue,
              0,
            ),
          },
          breakdown: breakdown.sort((a, b) => b.revenue - a.revenue),
          categories,
        };
      };

      const currentData = await fetchPeriodData({ ...query, ...branchQuery });

      // Calculate Comparison if date range is provided
      let comparison: any = null;
      if (startDate && endDate) {
        const start = new Date(startDate);
        const end = new Date(endDate);
        const diff = end.getTime() - start.getTime();
        const prevStart = new Date(start.getTime() - diff);
        const prevEnd = new Date(end.getTime() - diff);

        const prevQuery = {
          org_id,
          createdAt: { $gte: prevStart, $lte: prevEnd },
          ...branchQuery,
        };
        const prevData = await fetchPeriodData(prevQuery);

        const calcChange = (curr: number, prev: number) => {
          if (prev === 0) return curr > 0 ? 100 : 0;
          return ((curr - prev) / prev) * 100;
        };

        comparison = {
          revenueChange: calcChange(
            currentData.summary.totalRevenue,
            prevData.summary.totalRevenue,
          ),
          profitChange: calcChange(
            currentData.summary.totalProfit,
            prevData.summary.totalProfit,
          ),
          inflowChange: calcChange(
            currentData.summary.totalInflow,
            prevData.summary.totalInflow,
          ),
          outflowChange: calcChange(
            currentData.summary.totalOutflow,
            prevData.summary.totalOutflow,
          ),
        };
      }

      return res.status(200).json({
        success: true,
        data: {
          ...currentData,
          comparison,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch financial breakdown",
      });
    }
  }

  static async getProductMovementForecast(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
      const [products, sales] = await Promise.all([
        StockProduct.find({ org_id, isActive: { $ne: false } }).lean(),
        StockSale.find({ org_id, createdAt: { $gte: since } }).lean(),
      ]);

      const soldByProduct = new Map<string, number>();
      for (const sale of sales as any[]) {
        const key = String(sale.productId);
        soldByProduct.set(
          key,
          (soldByProduct.get(key) || 0) + Number(sale.quantitySold || 0),
        );
      }

      const rows = products
        .map((product: any) => {
          const quantitySold90Days =
            soldByProduct.get(String(product._id)) || 0;
          const averageDailyMovement = quantitySold90Days / 90;
          const daysOfStockRemaining =
            averageDailyMovement > 0
              ? Math.floor(
                  Number(product.currentQuantity || 0) / averageDailyMovement,
                )
              : null;

          return {
            productId: String(product._id),
            productName: product.name,
            currentQuantity: Number(product.currentQuantity || 0),
            minAlertQuantity: Number(product.minAlertQuantity || 0),
            quantitySold90Days,
            averageDailyMovement: Number(averageDailyMovement.toFixed(2)),
            daysOfStockRemaining,
            riskLevel:
              Number(product.currentQuantity || 0) <=
              Number(product.minAlertQuantity || 0)
                ? "low_stock"
                : daysOfStockRemaining !== null && daysOfStockRemaining <= 14
                  ? "reorder_soon"
                  : "healthy",
          };
        })
        .sort((a, b) => {
          const aDays = a.daysOfStockRemaining ?? Number.MAX_SAFE_INTEGER;
          const bDays = b.daysOfStockRemaining ?? Number.MAX_SAFE_INTEGER;
          return aDays - bDays;
        });

      return res.status(200).json({ success: true, data: rows });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch product movement forecast",
      });
    }
  }

  static async getInventoryValuationReport(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const products = await StockProduct.find({
        org_id,
        isActive: { $ne: false },
      })
        .sort({ name: 1 })
        .lean();
      const rows = products.map((product: any) => {
        const quantity = Number(product.currentQuantity || 0);
        const costValue = quantity * Number(product.startingPrice || 0);
        const retailValue = quantity * Number(product.sellingPrice || 0);
        return {
          productId: String(product._id),
          productName: product.name,
          category: product.category,
          quantity,
          startingPrice: Number(product.startingPrice || 0),
          sellingPrice: Number(product.sellingPrice || 0),
          costValue: Number(costValue.toFixed(2)),
          retailValue: Number(retailValue.toFixed(2)),
          unrealizedMargin: Number((retailValue - costValue).toFixed(2)),
        };
      });

      const totals = rows.reduce(
        (acc, row) => ({
          quantity: acc.quantity + row.quantity,
          costValue: acc.costValue + row.costValue,
          retailValue: acc.retailValue + row.retailValue,
          unrealizedMargin: acc.unrealizedMargin + row.unrealizedMargin,
        }),
        { quantity: 0, costValue: 0, retailValue: 0, unrealizedMargin: 0 },
      );

      return res.status(200).json({
        success: true,
        data: {
          totals: {
            quantity: totals.quantity,
            costValue: Number(totals.costValue.toFixed(2)),
            retailValue: Number(totals.retailValue.toFixed(2)),
            unrealizedMargin: Number(totals.unrealizedMargin.toFixed(2)),
          },
          rows,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch inventory valuation report",
      });
    }
  }

  static async initiateExpense(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      if (!org_id || !actorId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { payerPhone, payeePhone, amount, purpose } = req.body || {};
      if (!payerPhone || !payeePhone || !amount || !purpose) {
        return res.status(400).json({
          success: false,
          message: "payerPhone, payeePhone, amount and purpose are required",
        });
      }

      const numericAmount = Number(amount);
      if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid amount" });
      }

      const accountReference = `EXP-${Date.now()}`;
      const transactionDesc =
        String(purpose).trim().slice(0, 180) || "Business expense";
      const stkResult = await mpesaService.initiateStkPush({
        payerPhone: String(payerPhone),
        amount: numericAmount,
        accountReference,
        transactionDesc,
      });

      const expenseNumber = `EXP-${Date.now().toString().slice(-8)}`;
      const expense = await StockExpense.create({
        org_id,
        expenseNumber,
        expenseType: "mpesa_prompt",
        payerPhone: mpesaService.normalizePhone(String(payerPhone)),
        payeePhone: mpesaService.normalizePhone(String(payeePhone)),
        amount: Number(numericAmount.toFixed(2)),
        purpose: String(purpose).trim(),
        workflowStatus: "submitted",
        status: stkResult.success ? "prompt_sent" : "failed",
        mpesaCheckoutRequestId: stkResult.checkoutRequestId,
        mpesaMerchantRequestId: stkResult.merchantRequestId,
        responseMessage: stkResult.responseMessage,
        initiatedBy: String(actorId),
      });

      return res.status(201).json({
        success: stkResult.success,
        message: stkResult.responseMessage,
        data: expense,
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to initiate expense",
      });
    }
  }

  static async getRepeatBills(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const repeatBills = await StockRepeatBill.find({ org_id })
        .sort({ createdAt: -1 })
        .lean();
      return res.status(200).json({ success: true, data: repeatBills });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch repeat bills",
      });
    }
  }

  static async createRepeatBill(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      if (!org_id || !actorId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { payerPhone, payeePhones, amount, purpose, sendNow } =
        req.body || {};
      if (!payerPhone || !amount || !purpose) {
        return res.status(400).json({
          success: false,
          message: "payerPhone, amount and purpose are required",
        });
      }

      const normalizedPayees = Array.isArray(payeePhones)
        ? Array.from(
            new Set(
              payeePhones.map((value) => String(value).trim()).filter(Boolean),
            ),
          )
        : splitPhoneList(String(payeePhones || ""));

      if (!normalizedPayees.length) {
        return res.status(400).json({
          success: false,
          message: "At least one payee number is required",
        });
      }

      const numericAmount = Number(amount);
      if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid amount" });
      }

      const payer = mpesaService.normalizePhone(String(payerPhone));
      const payees = normalizedPayees
        .map((phone) => mpesaService.normalizePhone(phone))
        .filter(Boolean);

      const repeatBill = await StockRepeatBill.create({
        org_id,
        payerPhone: payer,
        payeePhones: payees,
        amount: Number(numericAmount.toFixed(2)),
        purpose: String(purpose).trim(),
        createdBy: String(actorId),
        updatedBy: String(actorId),
      });

      let sentCount = 0;
      let failedCount = 0;

      if (sendNow !== false) {
        for (const payeePhone of payees) {
          const accountReference = `EXP-${Date.now()}-${Math.floor(Math.random() * 9999)}`;
          const transactionDesc =
            String(purpose).trim().slice(0, 180) || "Business expense";
          const stkResult = await mpesaService.initiateStkPush({
            payerPhone: payer,
            amount: numericAmount,
            accountReference,
            transactionDesc,
          });

          await StockExpense.create({
            org_id,
            payerPhone: payer,
            payeePhone,
            amount: Number(numericAmount.toFixed(2)),
            purpose: String(purpose).trim(),
            status: stkResult.success ? "prompt_sent" : "failed",
            mpesaCheckoutRequestId: stkResult.checkoutRequestId,
            mpesaMerchantRequestId: stkResult.merchantRequestId,
            responseMessage: stkResult.responseMessage,
            initiatedBy: String(actorId),
          });

          if (stkResult.success) sentCount += 1;
          else failedCount += 1;
        }

        await StockRepeatBill.updateOne(
          { _id: repeatBill._id, org_id },
          {
            $set: {
              lastRunAt: new Date(),
              lastRunCount: sentCount,
              updatedBy: String(actorId),
            },
          },
        );
      }

      return res.status(201).json({
        success: true,
        message:
          sendNow === false
            ? "Repeat bill saved"
            : `Repeat bill saved and prompts sent (${sentCount} success, ${failedCount} failed)`,
        data: {
          repeatBillId: String(repeatBill._id),
          sentCount,
          failedCount,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to create repeat bill",
      });
    }
  }

  static async runRepeatBill(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      if (!org_id || !actorId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { repeatBillId } = req.params;
      const repeatBill = await StockRepeatBill.findOne({
        _id: repeatBillId,
        org_id,
      }).lean();
      if (!repeatBill)
        return res
          .status(404)
          .json({ success: false, message: "Repeat bill not found" });

      let sentCount = 0;
      let failedCount = 0;

      for (const payeePhone of repeatBill.payeePhones || []) {
        const accountReference = `EXP-${Date.now()}-${Math.floor(Math.random() * 9999)}`;
        const transactionDesc = String(repeatBill.purpose || "Business expense")
          .trim()
          .slice(0, 180);

        const stkResult = await mpesaService.initiateStkPush({
          payerPhone: repeatBill.payerPhone,
          amount: repeatBill.amount,
          accountReference,
          transactionDesc,
        });

        await StockExpense.create({
          org_id,
          payerPhone: repeatBill.payerPhone,
          payeePhone,
          amount: repeatBill.amount,
          purpose: repeatBill.purpose,
          status: stkResult.success ? "prompt_sent" : "failed",
          mpesaCheckoutRequestId: stkResult.checkoutRequestId,
          mpesaMerchantRequestId: stkResult.merchantRequestId,
          responseMessage: stkResult.responseMessage,
          initiatedBy: String(actorId),
        });

        if (stkResult.success) sentCount += 1;
        else failedCount += 1;
      }

      await StockRepeatBill.updateOne(
        { _id: repeatBillId, org_id },
        {
          $set: {
            lastRunAt: new Date(),
            lastRunCount: sentCount,
            updatedBy: String(actorId),
          },
        },
      );

      return res.status(200).json({
        success: true,
        message: `Repeat bill executed (${sentCount} success, ${failedCount} failed)`,
        data: { sentCount, failedCount },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to run repeat bill",
      });
    }
  }

  static async convertQuotationToInvoice(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    return SalesOrderController.fromQuotation(req, res);
  }


  static async approveInvoice(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      const role = req.user?.role;
      if (!org_id || !actorId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      if (!isAdminRole(role)) {
        return res.status(403).json({
          success: false,
          message: "Only admin/HR can post invoices",
        });
      }

      const invoiceId = req.params.invoiceId;
      const invoiceBefore = await StockInvoice.findOne({
        _id: invoiceId,
        org_id,
      });
      if (!invoiceBefore) {
        return res.status(404).json({ success: false, message: "Invoice not found" });
      }
      if (
        invoiceBefore.status !== "pending_approval" &&
        invoiceBefore.status !== "draft"
      ) {
        return res.status(400).json({
          success: false,
          message: "Only draft or pending invoices can be posted",
        });
      }

      const previousStatus = invoiceBefore.status;

      // Claim post lock so concurrent posts cannot double-decrement stock
      const claimed = await StockInvoice.findOneAndUpdate(
        {
          _id: invoiceId,
          org_id,
          status: { $in: ["draft", "pending_approval"] },
        },
        {
          $set: {
            status: "issued",
            postedAt: new Date(),
            postedBy: String(actorId),
          },
        },
        { new: true },
      );
      if (!claimed) {
        return res.status(409).json({
          success: false,
          message: "Invoice was already posted or is no longer postable",
        });
      }

      const invoice = claimed;
      const quotation = invoice.quotationId
        ? await StockQuotation.findOne({ _id: invoice.quotationId, org_id })
        : null;

      const sourceItems =
        invoice.items?.length > 0
          ? invoice.items
          : quotation?.items || [];
      const quotationProductIds = [
        ...new Set(sourceItems.map((item: any) => item.productId).filter(Boolean)),
      ];
      const allProducts = await StockProduct.find({
        _id: { $in: quotationProductIds },
        org_id,
      });
      const productMap = new Map(
        allProducts.map((product) => [String(product._id), product]),
      );
      const stockManagedItems = sourceItems.filter((item: any) =>
        isStockManagedLine(item, productMap.get(String(item.productId))),
      );

      const issued: Array<{
        productId: string;
        quantity: number;
        unitCost: number;
        reservedReleased: number;
      }> = [];
      const remainingByProduct = new Map<string, number>();
      const costByProduct = new Map<string, { unitCost: number; totalCost: number; costingMethod: string }>();
      let createdSaleIds: string[] = [];
      let createdMachineIds: string[] = [];
      const fromReservation = Boolean((invoice as any).salesOrderId);

      const rollbackPost = async () => {
        if (createdSaleIds.length > 0) {
          await StockSale.deleteMany({
            _id: { $in: createdSaleIds },
            org_id,
          });
        }
        if (createdMachineIds.length > 0) {
          await InstalledMachine.deleteMany({
            _id: { $in: createdMachineIds },
            org_id,
          });
        }
        for (const entry of issued) {
          await restoreIssuedStock({
            orgId: org_id,
            productId: entry.productId,
            quantity: entry.quantity,
            unitCost: entry.unitCost,
            actorId: String(actorId),
            sourceId: invoiceId,
          });
          if (entry.reservedReleased > 0) {
            await StockProduct.updateOne(
              { _id: entry.productId, org_id },
              { $inc: { reservedQuantity: entry.reservedReleased } },
            );
          }
        }
        await StockInvoice.updateOne(
          { _id: invoiceId, org_id },
          {
            $set: { status: previousStatus },
            $unset: { postedAt: 1, postedBy: 1 },
          },
        );
      };

      try {
        for (const item of stockManagedItems) {
          const qty = Number(item.quantity || 0);
          if (!Number.isFinite(qty) || qty <= 0) {
            throw new Error(`Invalid quantity for ${item.productName}`);
          }
          const issuedLine = await issueStock({
            orgId: org_id,
            productId: String(item.productId),
            quantity: qty,
            fromReservation,
          });
          issued.push({
            productId: String(item.productId),
            quantity: qty,
            unitCost: issuedLine.unitCost,
            reservedReleased: issuedLine.reservedReleased || 0,
          });
          remainingByProduct.set(
            String(item.productId),
            issuedLine.remainingQuantity,
          );
          costByProduct.set(String(item.productId), {
            unitCost: issuedLine.unitCost,
            totalCost: issuedLine.totalCost,
            costingMethod: issuedLine.costingMethod,
          });
        }

        const receiptNumber = generateDocumentNumber("RCP");
        const salesToCreate = stockManagedItems.map((item: any) => {
          const cost = costByProduct.get(String(item.productId));
          return {
          org_id,
          productId: item.productId,
          quantitySold: item.quantity,
          soldPrice: item.unitPrice,
          soldBy: actorId,
          buyerName: invoice.client.name,
          buyerNumber: invoice.client.number,
          buyerLocation: invoice.client.location,
          isWalkInClient: false,
          isSalesCompany: false,
          quotationId: invoice.quotationId,
          invoiceId: String(invoice._id),
          receiptNumber,
          remainingQuantity:
            remainingByProduct.get(String(item.productId)) ?? 0,
          unitCost: cost?.unitCost || 0,
          totalCost: cost?.totalCost || 0,
          costingMethod: cost?.costingMethod || "average",
        };
        });

        if (salesToCreate.length > 0) {
          const sales = await StockSale.insertMany(salesToCreate);
          createdSaleIds = sales.map((sale) => String(sale._id));
        }

        for (const productId of issued.map((entry) => entry.productId)) {
          const product = await StockProduct.findOne({ _id: productId, org_id });
          if (product) await sendLowStockAlert(product, org_id);
        }

        const machineRecordsToCreate = sourceItems
          .filter((item: any) => {
            if (item.isOutsourced) return false;
            if (item.productType === "service") return false;
            const product = productMap.get(String(item.productId));
            return product ? product.productType !== "service" : true;
          })
          .map((item: any) => ({
            org_id,
            client: {
              name: invoice.client.name,
              number: invoice.client.number,
              location: invoice.client.location,
              contactPerson: quotation?.client?.contactPerson,
            },
            productId: String(item.productId),
            productName: item.productName,
            category:
              productMap.get(String(item.productId))?.category ||
              item.productType ||
              "Uncategorized",
            invoiceId: String(invoice._id),
            quotationId: invoice.quotationId,
            status: "installation_pending",
            isActive: true,
            createdBy: actorId,
          }));

        if (machineRecordsToCreate.length > 0) {
          const machines = await InstalledMachine.insertMany(
            machineRecordsToCreate,
          );
          createdMachineIds = machines.map((m) => String(m._id));
        }

        await StockController.recordInvoiceTransportExpense(org_id, actorId, {
          invoiceId: String(invoice._id),
          invoiceNumber: invoice.invoiceNumber,
          quotationId: invoice.quotationId,
          quotationNumber: invoice.quotationNumber,
          clientName: invoice.client?.name || "Client",
          transportCost: Number((invoice as any).transportCost || 0),
          transportNote: (invoice as any).transportNote,
        });

        const dispatch =
          invoice.dispatch || ({} as NonNullable<typeof invoice.dispatch>);
        dispatch.status = dispatch.status || "not_assigned";
        dispatch.packingItems = stockManagedItems.map((item: any) => ({
          productId: item.productId,
          productName: item.productName,
          requiredQuantity: item.quantity,
          packedQuantity: 0,
        }));
        dispatch.packingCompleted = stockManagedItems.length === 0;
        dispatch.inquiries = dispatch.inquiries || [];
        invoice.dispatch = dispatch;
        invoice.markModified("dispatch");
        await invoice.save();

        if (quotation) {
          quotation.status = "converted";
          quotation.convertedInvoiceId = String(invoice._id);
          await quotation.save();
        }

        const cogsAmount = [...costByProduct.values()].reduce(
          (sum, row) => sum + Number(row.totalCost || 0),
          0,
        );
        await postSaleLedgers({
          orgId: org_id,
          userId: String(actorId),
          date: new Date(),
          reference: invoice.invoiceNumber,
          description: `Invoice ${invoice.invoiceNumber} · ${invoice.client?.name || "Client"}`,
          revenueAmount: Number(invoice.subTotal || 0),
          taxAmount: Number((invoice as any).taxTotal || 0),
          cogsAmount,
        });
        (invoice as any).cogsAmount = cogsAmount;
        (invoice as any).glPosted = true;
        await invoice.save();

        if ((invoice as any).salesOrderId) {
          await StockSalesOrder.updateOne(
            { _id: (invoice as any).salesOrderId, org_id },
            {
              $set: {
                status: "invoiced",
                convertedInvoiceId: String(invoice._id),
                invoicedAt: new Date(),
              },
            },
          );
        }

        return res.status(200).json({
          success: true,
          message: "Invoice posted, stock issued, and COGS journal recorded",
          data: invoice,
        });
      } catch (postError: any) {
        await rollbackPost();
        throw postError;
      }
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to post invoice",
      });
    }
  }

  static async postInvoice(req: AuthenticatedRequest, res: Response) {
    return StockController.approveInvoice(req, res);
  }

  static async updateDraftInvoice(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      const role = req.user?.role;
      if (!org_id || !actorId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      if (!isAdminRole(role)) {
        return res.status(403).json({
          success: false,
          message: "Only admin/HR can edit draft invoices",
        });
      }

      const invoice = await StockInvoice.findOne({
        _id: req.params.invoiceId,
        org_id,
      });
      if (!invoice) {
        return res.status(404).json({ success: false, message: "Invoice not found" });
      }
      if (invoice.status !== "draft") {
        return res.status(400).json({
          success: false,
          message: "Only draft invoices can be edited. Create a revision to change a posted invoice.",
        });
      }

      const { client, items, transportCost, transportNote } = req.body || {};

      if (client && typeof client === "object") {
        invoice.client = {
          name: String(client.name || invoice.client.name).trim(),
          number: String(client.number || invoice.client.number).trim(),
          location: String(client.location || invoice.client.location).trim(),
        };
      }

      if (Array.isArray(items) && items.length > 0) {
        const normalizedItems = await buildQuotationItems(org_id, items);
        const totals = summarizeDocumentTotals(normalizedItems);
        invoice.items = normalizedItems as any;
        invoice.subTotal = totals.subTotal;
        invoice.taxTotal = totals.taxTotal;
        invoice.grandTotal = totals.grandTotal;

        const stockManagedItems = normalizedItems.filter(
          (i: any) => !i.isOutsourced && i.productType !== "service",
        );
        const dispatch = invoice.dispatch || ({} as NonNullable<typeof invoice.dispatch>);
        dispatch.packingItems = stockManagedItems.map((item: any) => ({
          productId: item.productId,
          productName: item.productName,
          requiredQuantity: item.quantity,
          packedQuantity: 0,
        }));
        dispatch.packingCompleted = stockManagedItems.length === 0;
        invoice.dispatch = dispatch;
        invoice.markModified("dispatch");
        invoice.markModified("items");
      }

      if (transportCost !== undefined) {
        const cost = Number(transportCost || 0);
        (invoice as any).transportCost =
          Number.isFinite(cost) && cost > 0 ? Number(cost.toFixed(2)) : undefined;
      }
      if (transportNote !== undefined) {
        const note = String(transportNote || "").trim();
        (invoice as any).transportNote = note || undefined;
      }

      await invoice.save();
      return res.status(200).json({ success: true, data: invoice });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to update draft invoice",
      });
    }
  }

  static async cancelInvoice(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      const role = req.user?.role;
      if (!org_id || !actorId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      if (!isAdminRole(role)) {
        return res.status(403).json({
          success: false,
          message: "Only admin/HR can cancel invoices",
        });
      }

      const invoice = await StockInvoice.findOne({
        _id: req.params.invoiceId,
        org_id,
      });
      if (!invoice) {
        return res.status(404).json({ success: false, message: "Invoice not found" });
      }
      if (invoice.status === "cancelled") {
        return res.status(400).json({
          success: false,
          message: "Invoice is already cancelled",
        });
      }
      if (invoice.status === "paid") {
        return res.status(400).json({
          success: false,
          message:
            "Paid invoices cannot be cancelled. Create a credit note instead.",
        });
      }

      const invoiceId = String(invoice._id);

      if (invoice.status === "issued") {
        const payments = await StockInvoicePayment.find({
          org_id,
          invoiceId,
        }).lean();
        const paidAmount = payments.reduce(
          (sum, p: any) => sum + Number(p.amount || 0),
          0,
        );
        if (paidAmount > 0) {
          return res.status(400).json({
            success: false,
            message:
              "This invoice has payments recorded. Create a credit note instead of cancelling.",
          });
        }

        const sales = await StockSale.find({ org_id, invoiceId });
        for (const sale of sales) {
          await restoreIssuedStock({
            orgId: org_id,
            productId: String(sale.productId),
            quantity: Number(sale.quantitySold || 0),
            unitCost: Number((sale as any).unitCost || 0),
            actorId: String(actorId),
            sourceId: invoiceId,
          });
        }
        if (sales.length > 0) {
          await StockSale.deleteMany({ org_id, invoiceId });
        }
        await InstalledMachine.updateMany(
          { org_id, invoiceId },
          { $set: { isActive: false, status: "ended" } },
        );
        if ((invoice as any).salesOrderId) {
          for (const sale of sales) {
            await reserveStock({
              orgId: org_id,
              productId: String(sale.productId),
              quantity: Number(sale.quantitySold || 0),
            });
          }
        }
      }

      invoice.status = "cancelled";
      await invoice.save();

      if ((invoice as any).salesOrderId) {
        const order = await StockSalesOrder.findOne({
          _id: (invoice as any).salesOrderId,
          org_id,
        });
        if (order) {
          order.status = "confirmed";
          order.convertedInvoiceId = undefined;
          order.invoicedAt = undefined;
          order.items = order.items.map((item) => ({
            ...item,
            invoicedQuantity: 0,
          }));
          await order.save();
        }
      }

      if (
        invoice.quotationId &&
        (invoice.status === "cancelled")
      ) {
        await StockQuotation.updateOne(
          {
            _id: invoice.quotationId,
            org_id,
            convertedInvoiceId: invoiceId,
          },
          { $unset: { convertedInvoiceId: 1 } },
        );
      }

      return res.status(200).json({
        success: true,
        message: "Invoice cancelled",
        data: invoice,
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to cancel invoice",
      });
    }
  }

  static async reviseInvoice(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      const role = req.user?.role;
      if (!org_id || !actorId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      if (!isAdminRole(role)) {
        return res.status(403).json({
          success: false,
          message: "Only admin/HR can create invoice revisions",
        });
      }

      const source = await StockInvoice.findOne({
        _id: req.params.invoiceId,
        org_id,
      }).lean();
      if (!source) {
        return res.status(404).json({ success: false, message: "Invoice not found" });
      }
      if (source.status !== "issued" && source.status !== "cancelled") {
        return res.status(400).json({
          success: false,
          message: "Revisions can only be created from posted or cancelled invoices",
        });
      }

      const revision = await StockInvoice.create({
        org_id,
        invoiceNumber: generateDocumentNumber("INV"),
        deliveryNoteNumber: generateDocumentNumber("DN"),
        quotationId: source.quotationId,
        quotationNumber: source.quotationNumber,
        client: source.client,
        clientProfileId: source.clientProfileId,
        items: source.items,
        subTotal: source.subTotal,
        taxTotal: source.taxTotal,
        grandTotal: source.grandTotal,
        transportCost: (source as any).transportCost,
        transportNote: (source as any).transportNote,
        revisedFromInvoiceId: String(source._id),
        status: "draft",
        dispatch: {
          status: "not_assigned",
          packingItems: (source.dispatch?.packingItems || []).map((item: any) => ({
            productId: item.productId,
            productName: item.productName,
            requiredQuantity: item.requiredQuantity,
            packedQuantity: 0,
          })),
          packingCompleted: !(source.dispatch?.packingItems || []).length,
          inquiries: [],
        },
        createdBy: String(actorId),
      });

      return res.status(201).json({
        success: true,
        message: "Revision draft created",
        data: revision,
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to create revision",
      });
    }
  }

  static async rejectInvoice(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const role = req.user?.role;
      if (!org_id) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      if (!isAdminRole(role)) {
        return res.status(403).json({
          success: false,
          message: "Only admin/HR can reject invoices",
        });
      }

      const invoice = await StockInvoice.findOne({ _id: req.params.invoiceId, org_id });
      if (!invoice) {
        return res.status(404).json({ success: false, message: "Invoice not found" });
      }
      if (invoice.status !== "pending_approval" && invoice.status !== "draft") {
        return res.status(400).json({
          success: false,
          message: "Only draft or pending invoices can be rejected",
        });
      }

      invoice.status = "cancelled";
      await invoice.save();

      if (invoice.quotationId) {
        await StockQuotation.updateOne(
          { _id: invoice.quotationId, org_id, convertedInvoiceId: String(invoice._id) },
          { $unset: { convertedInvoiceId: 1 } },
        );
      }

      return res.status(200).json({ success: true, message: "Invoice cancelled", data: invoice });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to reject invoice",
      });
    }
  }

  static async createInvoiceFromItems(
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
        clientName,
        clientNumber,
        clientLocation,
        client,
        items,
        payNow = false,
      } = req.body || {};
      if (!Array.isArray(items) || items.length === 0) {
        return res
          .status(400)
          .json({ success: false, message: "At least one item is required" });
      }

      const resolvedClientName = String(
        clientName || client?.name || "Walk-in Client",
      ).trim();
      const resolvedClientNumber = String(
        clientNumber || client?.number || "WALK-IN",
      ).trim();
      const resolvedClientLocation = String(
        clientLocation || client?.location || "Walk-in",
      ).trim();

      const normalizedItems = await buildQuotationItems(org_id, items || []);
      const { subTotal, taxTotal, grandTotal } =
        summarizeDocumentTotals(normalizedItems);

      const stockManagedItems = normalizedItems.filter(
        (i: any) => !i.isOutsourced && i.productType !== "service",
      );
      const productIds = [
        ...new Set(
          stockManagedItems.map((item: any) => item.productId).filter(Boolean),
        ),
      ];
      const products = await StockProduct.find({
        _id: { $in: productIds },
        org_id,
      });
      const productMap = new Map(products.map((p) => [String(p._id), p]));

      for (const item of stockManagedItems) {
        const product = productMap.get(String(item.productId));
        if (!product) {
          return res.status(400).json({
            success: false,
            message: `Product not found: ${item.productName}`,
          });
        }
        if (availableQuantity(product) < item.quantity) {
          return res.status(400).json({
            success: false,
            message: `Insufficient stock for ${item.productName}. Available: ${availableQuantity(product)}, requested: ${item.quantity}`,
          });
        }
      }

      const invoice = await StockInvoice.create({
        org_id,
        invoiceNumber: generateDocumentNumber("INV"),
        deliveryNoteNumber: generateDocumentNumber("DN"),
        client: {
          name: resolvedClientName,
          number: resolvedClientNumber,
          location: resolvedClientLocation,
        },
        items: normalizedItems,
        subTotal,
        taxTotal,
        grandTotal,
        status: payNow ? "paid" : "issued",
        dispatch: {
          status: "not_assigned",
          packingItems: stockManagedItems.map((item: any) => ({
            productId: item.productId,
            productName: item.productName,
            requiredQuantity: item.quantity,
            packedQuantity: 0,
          })),
          packingCompleted: stockManagedItems.length === 0,
          inquiries: [],
        },
        createdBy: String(actorId),
      });

      const receiptNumber = generateDocumentNumber("RCP");
      let cogsAmount = 0;
      const salesToCreate = [];
      for (const item of stockManagedItems) {
        const issuedLine = await issueStock({
          orgId: org_id,
          productId: String(item.productId),
          quantity: Number(item.quantity),
        });
        cogsAmount += issuedLine.totalCost;
        salesToCreate.push({
          org_id,
          productId: item.productId,
          quantitySold: item.quantity,
          soldPrice: item.unitPrice,
          soldBy: actorId,
          buyerName: invoice.client.name,
          buyerNumber: invoice.client.number,
          buyerLocation: invoice.client.location,
          isWalkInClient:
            invoice.client.name === "Walk-in Client" ||
            invoice.client.number === "WALK-IN",
          isSalesCompany: false,
          quotationId: undefined,
          invoiceId: String(invoice._id),
          receiptNumber,
          remainingQuantity: issuedLine.remainingQuantity,
          unitCost: issuedLine.unitCost,
          totalCost: issuedLine.totalCost,
          costingMethod: issuedLine.costingMethod,
        });
      }

      if (products.length > 0) {
        await Promise.all(products.map((p) => sendLowStockAlert(p, org_id)));
      }

      await postSaleLedgers({
        orgId: org_id,
        userId: String(actorId),
        reference: invoice.invoiceNumber,
        description: `Invoice ${invoice.invoiceNumber} · ${invoice.client.name}`,
        revenueAmount: subTotal,
        taxAmount: taxTotal,
        cogsAmount,
      });
      (invoice as any).cogsAmount = cogsAmount;
      (invoice as any).glPosted = true;
      await invoice.save();

      if (salesToCreate.length > 0) {
        await StockSale.insertMany(salesToCreate);
      }

      // Auto-create InstalledMachine records for physical products (machines)
      const machineRecordsToCreate = stockManagedItems
        .map((item: any) => ({
          org_id,
          client: {
            name: invoice.client.name,
            number: invoice.client.number,
            location: invoice.client.location,
          },
          productId: String(item.productId),
          productName: item.productName,
          category:
            productMap.get(String(item.productId))?.category || "Uncategorized",
          invoiceId: String(invoice._id),
          status: "installation_pending",
          isActive: true,
          createdBy: actorId,
        }))
        .filter((record: any) => !!record.productId);

      if (machineRecordsToCreate.length > 0) {
        await InstalledMachine.insertMany(machineRecordsToCreate);
      }

      // If payNow requested, create a payment record marking invoice fully paid
      let payment: any = null;
      if (payNow) {
        const settleAmount = Number(
          (grandTotal ?? subTotal ?? 0).toFixed(2),
        );
        payment = await StockInvoicePayment.create({
          org_id,
          invoiceId: String(invoice._id),
          invoiceNumber: String(invoice.invoiceNumber),
          amount: settleAmount,
          paymentMethod: "cash",
          reference: receiptNumber,
          paidAt: new Date(),
          receivedBy: String(actorId),
        });
        try {
          await postInvoicePaymentToCashbook({
            orgId: org_id,
            userId: String(actorId),
            payment,
          });
        } catch (cashbookError: any) {
          await StockInvoicePayment.deleteOne({ _id: payment._id, org_id });
          await StockInvoice.updateOne(
            { _id: invoice._id, org_id },
            { $set: { status: "issued" } },
          );
          throw cashbookError;
        }
        await StockInvoice.updateOne(
          { _id: invoice._id, org_id },
          { $set: { status: "paid" } },
        );
      }

      return res
        .status(201)
        .json({ success: true, data: { invoice, payment } });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to create invoice from items",
      });
    }
  }

  static addQuotationFollowUp = QuotationController.addQuotationFollowUp;
  static getQuotationFollowUps = QuotationController.getQuotationFollowUps;

  static async getInvoices(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = req.user?.userId;
      const role = req.user?.role;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const query: any = { org_id };
      
      // If they are checking the dispatch page specifically (by checking a query parameter or path),
      // we might want to filter. But since we use the same getInvoices endpoint for both sales/invoices
      // and dispatch, we'll let the frontend filter, UNLESS they are a pure dispatch role.
      // Assuming 'employee' or 'manager' roles might be restricted to their assigned dispatches.
      
      if (isOwnDocumentsRole(role)) {
        if (!userId)
          return res
            .status(401)
            .json({ success: false, message: "Unauthorized" });
            
        // For restricted roles, they should see invoices they created OR invoices assigned to them for dispatch
        query.$or = [
          { createdBy: String(userId) },
          { "dispatch.assignedToUserId": String(userId) }
        ];
      }

      const statusFilter = typeof req.query.status === "string" ? req.query.status.trim() : ""
      if (statusFilter) query.status = statusFilter

      const invoiceSearch = listSearchRegex(req.query.q || req.query.client)
      if (invoiceSearch) {
        applySearchOr(query, [
          { invoiceNumber: invoiceSearch },
          { deliveryNoteNumber: invoiceSearch },
          { quotationNumber: invoiceSearch },
          { "client.name": invoiceSearch },
          { "client.number": invoiceSearch },
          { "client.location": invoiceSearch },
        ])
      }

      if (String(req.query.count) === "1") {
        const count = await StockInvoice.countDocuments(query)
        return res.status(200).json({ success: true, data: { count } })
      }

      const { page, limit } = parseListPagination(req.query)
      const sort = documentListSort(req.query.sort)

      const [invoices, total, statusRows] = await Promise.all([
        StockInvoice.find(query)
          .sort(sort)
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
        StockInvoice.countDocuments(query),
        StockInvoice.aggregate([
          { $match: query },
          {
            $group: {
              _id: "$status",
              count: { $sum: 1 },
              amount: { $sum: { $ifNull: ["$subTotal", 0] } },
            },
          },
        ]),
      ])

      const invoiceIds = invoices.map((inv) => String(inv._id));
      const payments = invoiceIds.length
        ? await StockInvoicePayment.find({
            org_id,
            invoiceId: { $in: invoiceIds },
          })
            .select("invoiceId amount paidAt createdAt")
            .lean()
        : [];

      const paymentsByInvoice = new Map<string, any[]>();
      for (const payment of payments) {
        const key = String(payment.invoiceId);
        const bucket = paymentsByInvoice.get(key) || [];
        bucket.push(payment);
        paymentsByInvoice.set(key, bucket);
      }

      const data = invoices.map((invoice) => {
        const invoicePayments =
          paymentsByInvoice.get(String(invoice._id)) || [];
        const summary = buildInvoicePaymentSummary(invoice, invoicePayments);
        return {
          ...invoice,
          paymentSummary: {
            paidAmount: summary.paidAmount,
            balanceRemaining: summary.balanceRemaining,
            paymentCount: summary.paymentCount,
          },
        };
      });

      const summary = {
        total,
        amount: 0,
        paid: 0,
        issued: 0,
        draft: 0,
        pending: 0,
        cancelled: 0,
      }
      for (const row of statusRows as Array<{ _id?: string; count?: number; amount?: number }>) {
        summary.amount += Number(row.amount || 0)
        const status = String(row._id || "")
        const count = Number(row.count || 0)
        if (status === "paid") summary.paid = count
        else if (status === "issued") summary.issued = count
        else if (status === "draft") summary.draft = count
        else if (status === "pending_approval") summary.pending = count
        else if (status === "cancelled") summary.cancelled = count
      }

      return res.status(200).json({
        success: true,
        data,
        meta: { ...paginationMeta(page, limit, total), summary },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch invoices",
      });
    }
  }

  static async getInvoiceLifecycle(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { invoiceId } = req.params;
      const invoice = await StockInvoice.findOne({
        _id: invoiceId,
        org_id,
      }).lean();
      if (!invoice)
        return res
          .status(404)
          .json({ success: false, message: "Invoice not found" });

      const [payments, creditNotes, quotation] = await Promise.all([
        StockInvoicePayment.find({ org_id, invoiceId: String(invoice._id) })
          .sort({ paidAt: -1, createdAt: -1 })
          .lean(),
        CreditNote.find({ org_id, invoiceId: String(invoice._id) })
          .sort({ createdAt: -1 })
          .lean(),
        invoice.quotationId
          ? StockQuotation.findOne({ _id: invoice.quotationId, org_id }).lean()
          : Promise.resolve(null),
      ]);

      const paymentSummary = buildInvoicePaymentSummary(invoice, payments);
      const dispatchStatus = String(invoice.dispatch?.status || "not_assigned");
      const creditNoteTotal = creditNotes.reduce(
        (sum: number, note: any) => sum + Number(note.subTotal || 0),
        0,
      );
      const steps = [
        {
          key: "quotation",
          label: "Quotation",
          status:
            quotation || invoice.quotationId ? "completed" : "not_started",
          reference:
            quotation?.quotationNumber || invoice.quotationNumber || null,
          completedAt: quotation?.createdAt || null,
        },
        {
          key: "sales_order",
          label: "Sales order",
          status: (invoice as any).salesOrderId
            ? "completed"
            : quotation && (quotation as any).convertedSalesOrderId
              ? "completed"
              : "not_started",
          reference: (invoice as any).salesOrderNumber || null,
          completedAt: null,
        },
        {
          key: "draft",
          label: "Invoice draft",
          status:
            invoice.status === "draft" || invoice.status === "pending_approval"
              ? "in_progress"
              : invoice.status === "cancelled" && !(invoice as any).postedAt
                ? "cancelled"
                : "completed",
          reference: invoice.invoiceNumber,
          completedAt: invoice.createdAt || null,
        },
        {
          key: "posted",
          label: "Posted invoice",
          status:
            invoice.status === "issued" || invoice.status === "paid"
              ? "completed"
              : invoice.status === "cancelled" && (invoice as any).postedAt
                ? "cancelled"
                : "pending",
          reference:
            invoice.status === "issued" || invoice.status === "paid"
              ? invoice.invoiceNumber
              : null,
          completedAt: (invoice as any).postedAt || null,
        },
        {
          key: "payment",
          label: "Payment",
          status:
            paymentSummary.balanceRemaining <= 0
              ? "completed"
              : paymentSummary.paidAmount > 0
                ? "in_progress"
                : "pending",
          paidAmount: paymentSummary.paidAmount,
          balanceRemaining: paymentSummary.balanceRemaining,
          completedAt:
            paymentSummary.balanceRemaining <= 0
              ? paymentSummary.lastPayment?.paidAt ||
                paymentSummary.lastPayment?.createdAt ||
                null
              : null,
        },
        {
          key: "dispatch",
          label: "Dispatch",
          status: ["dispatched", "delivered"].includes(dispatchStatus)
            ? "completed"
            : dispatchStatus,
          assignedToUserId: invoice.dispatch?.assignedToUserId || null,
          completedAt: invoice.dispatch?.dispatchedAt || null,
        },
        {
          key: "delivery",
          label: "Delivery",
          status: dispatchStatus === "delivered" ? "completed" : "pending",
          condition: invoice.dispatch?.delivery?.condition || null,
          completedAt: invoice.dispatch?.delivery?.confirmedAt || null,
        },
        {
          key: "credit_note",
          label: "Credit Note",
          status: creditNotes.length > 0 ? "has_credit_notes" : "not_started",
          count: creditNotes.length,
          totalAmount: Number(creditNoteTotal.toFixed(2)),
        },
      ];

      return res.status(200).json({
        success: true,
        data: {
          invoice,
          quotation,
          payments,
          creditNotes,
          paymentSummary,
          steps,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch invoice lifecycle",
      });
    }
  }

  static async getInvoiceById(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = req.user?.userId;
      const role = req.user?.role;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { invoiceId } = req.params;
      const invoice = await StockInvoice.findOne({
        _id: invoiceId,
        org_id,
      }).lean();
      if (!invoice)
        return res
          .status(404)
          .json({ success: false, message: "Invoice not found" });

      if (
        isOwnDocumentsRole(role) &&
        String((invoice as any).createdBy || "") !== String(userId || "")
      ) {
        return res.status(403).json({
          success: false,
          message: "You can only view your own invoice",
        });
      }

      return res.status(200).json({ success: true, data: invoice });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch invoice",
      });
    }
  }

  /** Cmd-K / global search across invoices, quotations, products, clients */
  static async globalSearch(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }

      const q = String(req.query.q || "").trim();
      if (q.length < 2) {
        return res.status(200).json({
          success: true,
          data: { invoices: [], quotations: [], products: [], clients: [] },
        });
      }

      const regex = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      const limit = 8;

      const [invoices, quotations, products, clients] = await Promise.all([
        StockInvoice.find({
          org_id,
          $or: [
            { invoiceNumber: regex },
            { deliveryNoteNumber: regex },
            { "client.name": regex },
            { "client.number": regex },
          ],
        })
          .select("invoiceNumber client status subTotal createdAt")
          .sort({ createdAt: -1 })
          .limit(limit)
          .lean(),
        StockQuotation.find({
          org_id,
          $or: [
            { quotationNumber: regex },
            { "client.name": regex },
            { "client.number": regex },
          ],
        })
          .select("quotationNumber client status subTotal createdAt")
          .sort({ createdAt: -1 })
          .limit(limit)
          .lean(),
        StockProduct.find({
          org_id,
          isActive: true,
          $or: [{ name: regex }, { category: regex }, { description: regex }],
        })
          .select("name category currentQuantity productType")
          .sort({ name: 1 })
          .limit(limit)
          .lean(),
        StockClient.find({
          org_id,
          $or: [
            { legalName: regex },
            { sourceName: regex },
            { sourceNumber: regex },
            { kraPin: regex },
            { email: regex },
          ],
        })
          .select("legalName sourceName sourceNumber sourceLocation kraPin")
          .sort({ legalName: 1 })
          .limit(limit)
          .lean(),
      ]);

      return res.status(200).json({
        success: true,
        data: { invoices, quotations, products, clients },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Global search failed",
      });
    }
  }

  static async assignInvoiceToDispatch(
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

      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({
          success: false,
          message: "Only admin/HR can assign dispatch",
        });
      }

      const { invoiceId } = req.params;
      const { assignedToUserId } = req.body;
      if (!assignedToUserId) {
        return res
          .status(400)
          .json({ success: false, message: "assignedToUserId is required" });
      }

      const [invoice, user] = await Promise.all([
        StockInvoice.findOne({ _id: invoiceId, org_id }).lean(),
        User.findOne({ _id: assignedToUserId, org_id }).select(
          "_id role firstName lastName",
        ),
      ]);

      if (!invoice)
        return res
          .status(404)
          .json({ success: false, message: "Invoice not found" });
      if (!user)
        return res
          .status(404)
          .json({ success: false, message: "Assigned user not found" });

      const packingItems =
        invoice.dispatch?.packingItems?.length > 0
          ? invoice.dispatch.packingItems
          : invoice.items.map((item: any) => ({
              productId: item.productId,
              productName: item.productName,
              requiredQuantity: item.quantity,
              packedQuantity: 0,
            }));

      const updatedInvoice = await StockInvoice.findOneAndUpdate(
        { _id: invoiceId, org_id },
        {
          $set: {
            "dispatch.status": "assigned",
            "dispatch.assignedToUserId": String(assignedToUserId),
            "dispatch.assignedByUserId": String(actorId),
            "dispatch.assignedAt": new Date(),
            "dispatch.packingItems": packingItems,
            "dispatch.packingCompleted": false,
            "dispatch.inquiries": invoice.dispatch?.inquiries || [],
          },
          $unset: {
            "dispatch.courier": 1,
            "dispatch.delivery": 1,
            "dispatch.transportMeans": 1,
            "dispatch.dispatchedAt": 1,
            "dispatch.dispatchedByUserId": 1,
          },
        },
        { new: true },
      );

      await upsertPackagingDutyTask({
        orgId: org_id,
        invoice: updatedInvoice,
        assignedToUserId: String(assignedToUserId),
        assignedByUserId: String(actorId),
        status: "in_progress",
      });

      return res.status(200).json({ success: true, data: updatedInvoice });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to assign dispatch",
      });
    }
  }

  static async getMyDispatchInvoices(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = req.user?.userId;
      if (!org_id || !userId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const query: any = { org_id };
      if (!isAdminRole(req.user?.role)) {
        query["dispatch.assignedToUserId"] = String(userId);
      }

      const invoices = await StockInvoice.find(query)
        .sort({ createdAt: -1 })
        .lean();
      return res.status(200).json({ success: true, data: invoices });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch dispatch invoices",
      });
    }
  }

  static async updateDispatchPacking(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = req.user?.userId;
      if (!org_id || !userId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { invoiceId } = req.params;
      const { items } = req.body;

      const invoice = await StockInvoice.findOne({
        _id: invoiceId,
        org_id,
      }).lean();
      if (!invoice)
        return res
          .status(404)
          .json({ success: false, message: "Invoice not found" });

      if (!canManageDispatchForInvoice(req, invoice)) {
        return res.status(403).json({
          success: false,
          message: "Not allowed to update this dispatch",
        });
      }

      const currentPacking = invoice.dispatch?.packingItems || [];
      const packedMap = new Map<string, { packedQuantity: number; serials?: string[] }>();
      if (Array.isArray(items)) {
        for (const item of items) {
          packedMap.set(String(item.productId), {
            packedQuantity: Math.max(0, Number(item.packedQuantity || 0)),
            serials: Array.isArray(item.serials)
              ? item.serials.map((value: string) => String(value || "").trim()).filter(Boolean)
              : undefined,
          });
        }
      }

      const nextPacking = currentPacking.map((item: any) => {
        const next = packedMap.get(String(item.productId));
        return {
          productId: item.productId,
          productName: item.productName,
          requiredQuantity: Number(item.requiredQuantity),
          packedQuantity: next
            ? Math.min(Number(item.requiredQuantity), Number(next.packedQuantity))
            : Number(item.packedQuantity || 0),
          scannedAt: item.scannedAt,
          serials: next?.serials ?? item.serials ?? [],
        };
      });

      const packingCompleted = computePackingCompletion(nextPacking);

      const updatedInvoice = await StockInvoice.findOneAndUpdate(
        { _id: invoiceId, org_id },
        {
          $set: {
            "dispatch.status": packingCompleted ? "packed" : "packing",
            "dispatch.packingItems": nextPacking,
            "dispatch.packingCompleted": packingCompleted,
            ...(packingCompleted && {
              "dispatch.packingCompletedAt": new Date(),
            }),
          },
        },
        { new: true },
      );

      if (updatedInvoice?.dispatch?.assignedToUserId) {
        await upsertPackagingDutyTask({
          orgId: org_id,
          invoice: updatedInvoice,
          assignedToUserId: String(updatedInvoice.dispatch.assignedToUserId),
          assignedByUserId: String(
            updatedInvoice.dispatch.assignedByUserId || userId,
          ),
          status: packingCompleted ? "completed" : "in_progress",
        });
      }

      return res.status(200).json({ success: true, data: updatedInvoice });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to update packing",
      });
    }
  }

  static async getCouriers(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      const couriers = await StockCourier.find({ org_id, isActive: true })
        .sort({ createdAt: -1 })
        .lean();
      return res.status(200).json({ success: true, data: couriers });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch couriers",
      });
    }
  }

  static async createCourier(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      if (!org_id || !actorId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { name, contactName, contactNumber } = req.body;
      if (!name || !contactName || !contactNumber) {
        return res.status(400).json({
          success: false,
          message: "Courier name, contact name and contact number are required",
        });
      }

      const courier = await StockCourier.create({
        org_id,
        name: String(name).trim(),
        contactName: String(contactName).trim(),
        contactNumber: String(contactNumber).trim(),
        createdBy: String(actorId),
      });

      return res.status(201).json({ success: true, data: courier });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to create courier",
      });
    }
  }

  static async markInvoiceDispatched(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = req.user?.userId;
      if (!org_id || !userId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { invoiceId } = req.params;
      const {
        transportMeans,
        courierId,
        courierName,
        courierContactName,
        courierContactNumber,
      } = req.body;

      const invoice = await StockInvoice.findOne({ _id: invoiceId, org_id });
      if (!invoice)
        return res
          .status(404)
          .json({ success: false, message: "Invoice not found" });

      if (!canManageDispatchForInvoice(req, invoice)) {
        return res.status(403).json({
          success: false,
          message: "Not allowed to dispatch this invoice",
        });
      }

      const packingItems = invoice.dispatch?.packingItems || [];
      if (!computePackingCompletion(packingItems)) {
        return res.status(400).json({
          success: false,
          message: "All items must be fully packed before dispatch",
        });
      }

      if (!transportMeans) {
        return res
          .status(400)
          .json({ success: false, message: "transportMeans is required" });
      }

      let courierPayload: any;
      if (courierId) {
        const courier = await StockCourier.findOne({ _id: courierId, org_id });
        if (!courier) {
          return res
            .status(404)
            .json({ success: false, message: "Courier not found" });
        }
        courierPayload = {
          courierId: String(courier._id),
          name: courier.name,
          contactName: courier.contactName,
          contactNumber: courier.contactNumber,
          isNewCourier: false,
        };
      } else {
        if (!courierName || !courierContactName || !courierContactNumber) {
          return res.status(400).json({
            success: false,
            message: "Provide courier details or select an existing courier",
          });
        }
        const newCourier = await StockCourier.create({
          org_id,
          name: String(courierName).trim(),
          contactName: String(courierContactName).trim(),
          contactNumber: String(courierContactNumber).trim(),
          createdBy: String(userId),
        });
        courierPayload = {
          courierId: String(newCourier._id),
          name: newCourier.name,
          contactName: newCourier.contactName,
          contactNumber: newCourier.contactNumber,
          isNewCourier: true,
        };
      }

      const updatedInvoice = await StockInvoice.findOneAndUpdate(
        { _id: invoiceId, org_id },
        {
          $set: {
            "dispatch.status": "dispatched",
            "dispatch.packingItems": packingItems,
            "dispatch.packingCompleted": true,
            "dispatch.packingCompletedAt":
              invoice.dispatch?.packingCompletedAt || new Date(),
            "dispatch.dispatchedAt": new Date(),
            "dispatch.dispatchedByUserId": String(userId),
            "dispatch.transportMeans": String(transportMeans).trim(),
            "dispatch.courier": courierPayload,
            "dispatch.inquiries": invoice.dispatch?.inquiries || [],
          },
        },
        { new: true },
      );

      if (!updatedInvoice) {
        return res.status(404).json({
          success: false,
          message: "Invoice not found after dispatch update",
        });
      }

      const smsNotification = await sendDispatchNotificationForInvoice({
        orgId: org_id,
        userId: String(userId),
        invoice: updatedInvoice,
      });

      return res
        .status(200)
        .json({ success: true, data: updatedInvoice, smsNotification });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to dispatch invoice",
      });
    }
  }

  static async getDispatchNotifications(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      const userId = req.user?.userId;
      if (!org_id || !userId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { invoiceId } = req.params;
      const invoice = await StockInvoice.findOne({ _id: invoiceId, org_id });
      if (!invoice)
        return res
          .status(404)
          .json({ success: false, message: "Invoice not found" });

      if (!canManageDispatchForInvoice(req, invoice)) {
        return res.status(403).json({
          success: false,
          message: "Not allowed to view dispatch notifications",
        });
      }

      const notifications = await DispatchNotification.find({
        org_id,
        invoiceId: String(invoice._id),
      })
        .sort({ createdAt: -1 })
        .lean();

      return res.status(200).json({ success: true, data: notifications });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch dispatch notifications",
      });
    }
  }

  static async sendDispatchClientNotification(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      const userId = req.user?.userId;
      if (!org_id || !userId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { invoiceId } = req.params;
      const invoice = await StockInvoice.findOne({ _id: invoiceId, org_id });
      if (!invoice)
        return res
          .status(404)
          .json({ success: false, message: "Invoice not found" });

      if (!canManageDispatchForInvoice(req, invoice)) {
        return res.status(403).json({
          success: false,
          message: "Not allowed to send dispatch notification for this invoice",
        });
      }

      const smsNotification = await sendDispatchNotificationForInvoice({
        orgId: org_id,
        userId: String(userId),
        invoice,
      });

      return res.status(200).json({ success: true, smsNotification });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to send dispatch notification",
      });
    }
  }

  static async retryDispatchNotification(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      const userId = req.user?.userId;
      if (!org_id || !userId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { notificationId } = req.params;
      const notification = await DispatchNotification.findOne({
        _id: notificationId,
        org_id,
      });
      if (!notification) {
        return res
          .status(404)
          .json({ success: false, message: "Notification log not found" });
      }

      const invoice = await StockInvoice.findOne({
        _id: notification.invoiceId,
        org_id,
      });
      if (!invoice)
        return res
          .status(404)
          .json({ success: false, message: "Invoice not found" });

      if (!canManageDispatchForInvoice(req, invoice)) {
        return res.status(403).json({
          success: false,
          message: "Not allowed to retry this dispatch notification",
        });
      }

      const company = await Company.findById(org_id)
        .select("name dispatchSmsSettings")
        .lean();
      const smsSenderName = String(
        company?.dispatchSmsSettings?.smsSenderName ||
          company?.name ||
          process.env.WEBSMS_DEFAULT_SENDER_NAME ||
          "YourCompany",
      ).trim();

      const smsResult = await smsService.sendDispatchSms({
        to: notification.clientNumber,
        message: notification.message,
        senderName: smsSenderName,
      });

      const now = new Date();
      if (smsResult.success) {
        notification.status = "sent";
        notification.sentAt = now;
        notification.lastAttemptAt = now;
        notification.providerMessageId = smsResult.providerMessageId;
        notification.providerRawResponse = smsResult.providerRawResponse;
        notification.errorMessage = undefined;
      } else {
        notification.status = "failed";
        notification.lastAttemptAt = now;
        notification.errorMessage = smsResult.error;
        notification.providerRawResponse = smsResult.providerRawResponse;
      }

      notification.attempts = Number(notification.attempts || 0) + 1;
      await notification.save();

      return res.status(200).json({
        success: true,
        data: notification,
        smsResult: {
          success: smsResult.success,
          message: smsResult.success
            ? `${notification.notificationType === "delivery" ? "Delivery" : "Dispatch"} SMS resent successfully`
            : smsResult.error ||
              `${notification.notificationType === "delivery" ? "Delivery" : "Dispatch"} SMS resend failed`,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to retry dispatch notification",
      });
    }
  }

  static async addDispatchInquiry(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = req.user?.userId;
      if (!org_id || !userId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { invoiceId } = req.params;
      const { mode, note } = req.body;

      const invoice = await StockInvoice.findOne({ _id: invoiceId, org_id });
      if (!invoice)
        return res
          .status(404)
          .json({ success: false, message: "Invoice not found" });
      if (!canManageDispatchForInvoice(req, invoice)) {
        return res
          .status(403)
          .json({ success: false, message: "Not allowed to add inquiry" });
      }

      if (!["client", "courier"].includes(String(mode))) {
        return res
          .status(400)
          .json({ success: false, message: "mode must be client or courier" });
      }

      const inquiries = (invoice.dispatch?.inquiries || []).map((i: any) => ({
        mode: i.mode,
        method: i.method,
        note: i.note,
        createdBy: i.createdBy,
        createdAt: new Date(i.createdAt),
      }));
      inquiries.push({
        mode: mode,
        method: "call",
        note: note ? String(note).trim() : undefined,
        createdBy: String(userId),
        createdAt: new Date(),
      });

      const updatedInvoice = await StockInvoice.findOneAndUpdate(
        { _id: invoiceId, org_id },
        {
          $set: {
            "dispatch.inquiries": inquiries,
          },
        },
        { new: true },
      );

      return res.status(200).json({
        success: true,
        data: updatedInvoice.dispatch?.inquiries || [],
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to add inquiry",
      });
    }
  }

  static async confirmInvoiceDelivery(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      const userId = req.user?.userId;
      if (!org_id || !userId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { invoiceId } = req.params;
      const { condition, arrivalTime, everythingPacked, note } = req.body;

      const invoice = await StockInvoice.findOne({ _id: invoiceId, org_id });
      if (!invoice)
        return res
          .status(404)
          .json({ success: false, message: "Invoice not found" });
      if (!canManageDispatchForInvoice(req, invoice)) {
        return res
          .status(403)
          .json({ success: false, message: "Not allowed to confirm delivery" });
      }

      if (!invoice.dispatch || invoice.dispatch.status !== "dispatched") {
        return res.status(400).json({
          success: false,
          message: "Invoice must be dispatched before delivery confirmation",
        });
      }

      if (!["good", "not_good"].includes(String(condition))) {
        return res.status(400).json({
          success: false,
          message: "condition must be good or not_good",
        });
      }

      const updatedInvoice = await StockInvoice.findOneAndUpdate(
        { _id: invoiceId, org_id },
        {
          $set: {
            "dispatch.status": "delivered",
            "dispatch.delivery": {
              received: true,
              condition,
              arrivalTime: arrivalTime ? new Date(arrivalTime) : new Date(),
              everythingPacked: Boolean(everythingPacked),
              note: note ? String(note).trim() : undefined,
              confirmedBy: String(userId),
              confirmedAt: new Date(),
            },
          },
        },
        { new: true },
      );

      if (!updatedInvoice) {
        return res.status(404).json({
          success: false,
          message: "Invoice not found after delivery update",
        });
      }

      const deliverySmsNotification = await sendDeliveryNotificationForInvoice({
        orgId: org_id,
        userId: String(userId),
        invoice: updatedInvoice,
      });

      return res
        .status(200)
        .json({ success: true, data: updatedInvoice, deliverySmsNotification });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to confirm delivery",
      });
    }
  }

  static async getDispatchAnalytics(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({
          success: false,
          message: "Only admin/HR can view dispatch analytics",
        });
      }

      const invoices = await StockInvoice.find({ org_id }).lean();
      const counts = {
        total: invoices.length,
        not_assigned: 0,
        assigned: 0,
        packing: 0,
        packed: 0,
        dispatched: 0,
        delivered: 0,
      } as Record<string, number>;

      let totalPackingRatio = 0;
      let packingSamples = 0;

      invoices.forEach((invoice: any) => {
        const status = String(invoice.dispatch?.status || "not_assigned");
        if (counts[status] !== undefined) counts[status] += 1;

        const packingItems = invoice.dispatch?.packingItems || [];
        if (packingItems.length > 0) {
          const required = packingItems.reduce(
            (sum: number, item: any) =>
              sum + Number(item.requiredQuantity || 0),
            0,
          );
          const packed = packingItems.reduce(
            (sum: number, item: any) => sum + Number(item.packedQuantity || 0),
            0,
          );
          if (required > 0) {
            totalPackingRatio += Math.min(1, packed / required);
            packingSamples += 1;
          }
        }
      });

      const completionRate =
        counts.total > 0
          ? Number(((counts.delivered / counts.total) * 100).toFixed(2))
          : 0;
      const averagePackingProgress =
        packingSamples > 0
          ? Number(((totalPackingRatio / packingSamples) * 100).toFixed(2))
          : 0;

      return res.status(200).json({
        success: true,
        data: {
          counts,
          completionRate,
          averagePackingProgress,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch dispatch analytics",
      });
    }
  }

  static async createCategory(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const createdBy = req.user?.userId;

      if (!org_id || !createdBy) {
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      }

      const { name, description } = req.body;
      if (!name) {
        return res
          .status(400)
          .json({ success: false, message: "Category name is required" });
      }

      const existing = await StockCategory.findOne({
        org_id,
        name: String(name).trim(),
      });
      if (existing) {
        return res.status(200).json({
          success: true,
          data: existing,
          message: "Category already exists",
        });
      }

      const category = await StockCategory.create({
        org_id,
        name: String(name).trim(),
        description: description ? String(description).trim() : undefined,
        createdBy,
      });

      return res.status(201).json({ success: true, data: category });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to create category",
      });
    }
  }

  static async getCategories(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const categories = await StockCategory.find({ org_id })
        .sort({ name: 1 })
        .lean();
      return res.status(200).json({ success: true, data: categories });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch categories",
      });
    }
  }

  static async createProduct(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const createdBy = req.user?.userId;

      if (!org_id || !createdBy) {
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      }

      const getVal = (v: any) => (Array.isArray(v) ? v[0] : v);

      const name = getVal(req.body.name);
      const category = getVal(req.body.category);
      const startingPrice = getVal(req.body.startingPrice);
      const buyingPrice = getVal(req.body.buyingPrice);
      const sellingPrice = getVal(req.body.sellingPrice);
      const minAlertQuantity = getVal(req.body.minAlertQuantity);
      const currentQuantity = getVal(req.body.currentQuantity) || 0;
      const assignedUsers = req.body.assignedUsers || [];
      const isOutsourced = getVal(req.body.isOutsourced);
      const taxable = getVal(req.body.taxable);
      const taxRate = getVal(req.body.taxRate);
      const expiryEnabled = getVal(req.body.expiryEnabled);
      const expiryDate = getVal(req.body.expiryDate);
      const expiryReminderDays = getVal(req.body.expiryReminderDays) || 7;
      const branchId = getVal(req.body.branchId);
      const productType = getVal(req.body.productType) || "physical";
      const isRecurring = getVal(req.body.isRecurring);
      const intervalDays = getVal(req.body.intervalDays) || 0;
      const manufacturer = getVal(req.body.manufacturer);
      const description = getVal(req.body.description);
      const sku = getVal(req.body.sku);
      const manufacturerBarcode = getVal(req.body.manufacturerBarcode);
      const batchNumber = String(getVal(req.body.batchNumber) || "").trim();

      const resolvedBuyingPrice =
        buyingPrice !== undefined ? buyingPrice : startingPrice;

      if (!name || !category) {
        return res.status(400).json({
          success: false,
          message: "Product name and category are required",
        });
      }

      if (
        resolvedBuyingPrice === undefined ||
        resolvedBuyingPrice === null ||
        sellingPrice === undefined ||
        sellingPrice === null
      ) {
        return res.status(400).json({
          success: false,
          message: "Buying price and selling price are required",
        });
      }

      if (
        Number(resolvedBuyingPrice) < 0 ||
        Number(sellingPrice) < 0 ||
        Number(minAlertQuantity) < 0 ||
        Number(currentQuantity) < 0
      ) {
        return res.status(400).json({
          success: false,
          message: "Price and quantity values must be positive",
        });
      }

      if ((expiryEnabled === "true" || expiryEnabled === true) && !expiryDate) {
        return res.status(400).json({
          success: false,
          message: "Expiry date is required when expiry checker is enabled",
        });
      }

      const categoryExists = await StockCategory.findOne({
        _id: category,
        org_id,
      });
      if (!categoryExists) {
        return res
          .status(404)
          .json({ success: false, message: "Category not found" });
      }

      const trimmedBranchId = branchId ? String(branchId).trim() : "";
      if (trimmedBranchId) {
        const branch = await Branch.findOne({ _id: trimmedBranchId, org_id })
          .select("_id")
          .lean();
        if (!branch) {
          return res
            .status(404)
            .json({ success: false, message: "Branch not found" });
        }
      }

      let imageUrl = undefined;
      if (req.file) {
        imageUrl = await StockController.processProductImage(req.file);
      }

      let productPayload: Record<string, unknown> = {
        org_id,
        name: String(name).trim(),
        category,
        startingPrice: Number(resolvedBuyingPrice),
        averageCost: Number(resolvedBuyingPrice),
        sellingPrice: Number(sellingPrice),
        minAlertQuantity: Number(minAlertQuantity),
        currentQuantity: Number(currentQuantity),
        reservedQuantity: 0,
        assignedUsers: Array.isArray(assignedUsers) ? assignedUsers : [],
        isOutsourced: isOutsourced === "true" || isOutsourced === true,
        taxable: taxable === "true" || taxable === true,
        taxRate: Number(
          taxRate !== undefined && taxRate !== null && taxRate !== ""
            ? taxRate
            : 16,
        ),
        expiryEnabled: expiryEnabled === "true" || expiryEnabled === true,
        expiryDate:
          (expiryEnabled === "true" || expiryEnabled === true) && expiryDate
            ? new Date(expiryDate)
            : null,
        expiryReminderDays: Number(expiryReminderDays),
        expiryLastReminderOn: null,
        createdBy,
        productType,
        isRecurring: isRecurring === "true" || isRecurring === true,
        intervalDays: Number(intervalDays),
        manufacturer: manufacturer ? String(manufacturer).trim() : undefined,
        description: description ? String(description).trim() : undefined,
        imageUrl,
        ...(batchNumber ? { batchNumber } : {}),
      };

      try {
        productPayload = await assignBarcodeFields(org_id, productPayload, {
          sku: sku ? String(sku) : "",
          manufacturerBarcode: manufacturerBarcode
            ? String(manufacturerBarcode)
            : "",
          category: String(category || ""),
          productType: String(productType || "physical"),
        });
      } catch (barcodeError: any) {
        return res.status(400).json({
          success: false,
          message: barcodeError.message || "Could not assign product SKU",
        });
      }

      const product = await StockProduct.create(productPayload);

      if (Number(currentQuantity) > 0) {
        await receiveStock({
          orgId: org_id,
          productId: String(product._id),
          quantity: Number(currentQuantity),
          unitCost: Number(resolvedBuyingPrice),
          actorId: String(createdBy),
          source: "opening",
          branchId: trimmedBranchId || undefined,
          applyQuantity: false,
        });
      }

      if (Number(currentQuantity) > 0 && trimmedBranchId) {
        await StockEntry.create({
          org_id,
          productId: String(product._id),
          branchId: trimmedBranchId,
          quantityAdded: Number(currentQuantity),
          isOutsourced: Boolean(isOutsourced),
          expiryEnabled: Boolean(expiryEnabled),
          expiryDate: expiryEnabled && expiryDate ? new Date(expiryDate) : null,
          expiryReminderDays: Number(expiryReminderDays),
          addedBy: createdBy,
          note: "Initial stock from product create",
          ...(batchNumber ? { batchNumber } : {}),
        });
      }

      return res.status(201).json({ success: true, data: product });
    } catch (error: any) {
      if (error?.code === 11000) {
        return res.status(400).json({
          success: false,
          message: "That SKU or barcode is already used",
        });
      }
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to create product",
      });
    }
  }

  static async getProducts(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const categoryFilter = String(req.query.categoryIds || "").trim()
      const warehouseId = String(req.query.warehouseId || "").trim()
      const searchQuery = String(req.query.q || req.query.search || "").trim()
      const lite =
        req.query.lite === "1" ||
        req.query.lite === "true" ||
        req.query.summary === "1"
      const productQuery: any = {
        org_id,
        isActive: { $ne: false },
      }

      if (categoryFilter) {
        const categoryIds = categoryFilter
          .split(",")
          .map((id) => String(id).trim())
          .filter(Boolean)
        if (categoryIds.length) {
          productQuery.category = { $in: categoryIds }
        }
      }

      const idFilter = toValidObjectIds(
        String(req.query.productIds || "").split(","),
      )
      if (String(req.query.productIds || "").trim()) {
        productQuery._id = { $in: idFilter }
      }

      if (searchQuery) {
        const escaped = searchQuery.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        const rx = new RegExp(escaped, "i")
        productQuery.$or = [
          { name: rx },
          { sku: rx },
          { barcode: rx },
          { manufacturerBarcode: rx },
          { batchNumber: rx },
        ]
      }

      const { page, limit } = parseListPagination(req.query, {
        defaultLimit: 20,
        maxLimit: 100,
      })
      const productsQuery = StockProduct.find(productQuery)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
      if (lite) {
        productsQuery.select(
          "_id name category startingPrice sellingPrice minAlertQuantity currentQuantity assignedUsers isOutsourced taxable taxRate expiryEnabled expiryDate expiryReminderDays productType isRecurring intervalDays manufacturer description isActive createdAt updatedAt imageUrl sku barcode manufacturerBarcode",
        )
      }
      const [products, total] = await Promise.all([
        productsQuery.lean(),
        StockProduct.countDocuments(productQuery),
      ])
      const productListMeta = paginationMeta(page, limit, total)

      if (searchQuery && lite) {
        return res.status(200).json({
          success: true,
          data: products,
          meta: productListMeta,
        });
      }

      const categoryIds = toValidObjectIds(
        products.map((product) => String((product as any).category || "")),
      );
      const categories = categoryIds.length
        ? await StockCategory.find({
            _id: { $in: categoryIds },
            org_id,
          }).lean()
        : [];
      const categoryMap = new Map(
        categories.map((category) => [String(category._id), category]),
      );

      const warehouseQuantities = new Map<string, number>();
      if (warehouseId && Types.ObjectId.isValid(warehouseId)) {
        const pageProductIds = products.map((product) => String(product._id))
        const productLocations = await StockProductLocation.find({
          org_id,
          branchId: warehouseId,
          ...(pageProductIds.length ? { productId: { $in: pageProductIds } } : { productId: { $in: [] } }),
        }).lean();
        productLocations.forEach((location) => {
          const productId = String(location.productId);
          warehouseQuantities.set(
            productId,
            (warehouseQuantities.get(productId) || 0) + Number(location.quantity || 0),
          );
        });
      }

      // attach manufacturer details when available (skip in lite list mode)
      let manufacturerMap = new Map();
      if (!lite) {
        try {
          const manufacturerIds = toValidObjectIds(
            products.map((p) => String((p as any).manufacturer || "")),
          );
          const manufacturers = manufacturerIds.length
            ? await StockManufacturer.find({
                _id: { $in: manufacturerIds },
                org_id,
              }).lean()
            : [];
          manufacturerMap = new Map(manufacturers.map((m) => [String(m._id), m]));
        } catch (manErr) {
          console.error(
            "Failed to load manufacturers for products list:",
            manErr,
          );
          manufacturerMap = new Map();
        }
      }

      const data = products.map((product) => {
        const productId = String(product._id);
        return {
          ...product,
          categoryDetails: categoryMap.get(String(product.category)) || null,
          manufacturerDetails: product.manufacturer
            ? manufacturerMap.get(String(product.manufacturer)) || null
            : null,
          warehouseQuantity: warehouseId
            ? warehouseQuantities.get(productId) ?? Number(product.currentQuantity || 0)
            : Number(product.currentQuantity || 0),
        }
      });

      return res.status(200).json({
        success: true,
        data,
        meta: productListMeta,
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch products",
      });
    }
  }

  static async updateProduct(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      if (!isAdminRole(req.user?.role)) {
        const bodyKeys = Object.keys(req.body || {}).filter(
          (key) => !["taxable", "taxRate"].includes(key),
        );
        if (bodyKeys.length > 0 || req.file) {
          return res.status(403).json({
            success: false,
            message: "Only admin/HR can update products",
          });
        }
      }

      const { id } = req.params;
      const {
        name,
        category,
        startingPrice,
        buyingPrice,
        sellingPrice,
        minAlertQuantity,
        currentQuantity,
        assignedUsers,
        isOutsourced,
        taxable,
        taxRate,
        isActive,
        expiryEnabled,
        expiryDate,
        expiryReminderDays,
        description,
      } = req.body;

      const getVal = (v: any) => (Array.isArray(v) ? v[0] : v);

      const payload: any = {};
      if (name !== undefined) payload.name = String(getVal(name)).trim();
      if (category !== undefined) payload.category = getVal(category);

      const resolvedBuyingPrice =
        buyingPrice !== undefined ? getVal(buyingPrice) : getVal(startingPrice);
      if (resolvedBuyingPrice !== undefined)
        payload.startingPrice = Number(resolvedBuyingPrice);

      if (sellingPrice !== undefined)
        payload.sellingPrice = Number(getVal(sellingPrice));
      if (minAlertQuantity !== undefined)
        payload.minAlertQuantity = Number(getVal(minAlertQuantity));
      if (currentQuantity !== undefined)
        payload.currentQuantity = Number(getVal(currentQuantity));
      if (assignedUsers !== undefined)
        payload.assignedUsers = Array.isArray(assignedUsers)
          ? assignedUsers
          : [];
      if (isOutsourced !== undefined) {
        const val = getVal(isOutsourced);
        payload.isOutsourced = val === "true" || val === true;
      }
      if (taxable !== undefined) {
        const val = getVal(taxable);
        payload.taxable = val === "true" || val === true;
      }
      if (taxRate !== undefined) {
        const parsed = Number(getVal(taxRate));
        if (Number.isFinite(parsed) && parsed >= 0) payload.taxRate = parsed;
      }
      if (isActive !== undefined) {
        const val = getVal(isActive);
        payload.isActive = val === "true" || val === true;
      }
      if (expiryEnabled !== undefined) {
        const val = getVal(expiryEnabled);
        payload.expiryEnabled = val === "true" || val === true;
      }
      if (expiryDate !== undefined)
        payload.expiryDate = getVal(expiryDate)
          ? new Date(getVal(expiryDate))
          : null;
      if (expiryReminderDays !== undefined)
        payload.expiryReminderDays = Number(getVal(expiryReminderDays));
      if (req.body.manufacturer !== undefined) {
        const val = getVal(req.body.manufacturer);
        payload.manufacturer = val ? String(val).trim() : null;
      }
      if (description !== undefined) {
        payload.description = description ? String(description).trim() : null;
      }
      if (req.body.sku !== undefined) {
        const val = String(getVal(req.body.sku) || "").trim().toUpperCase();
        if (val) {
          payload.sku = val;
          payload.barcode = val;
        }
      }
      if (req.body.manufacturerBarcode !== undefined) {
        const val = String(getVal(req.body.manufacturerBarcode) || "").trim();
        payload.manufacturerBarcode = val || null;
      }
      if (req.body.batchNumber !== undefined) {
        const val = String(getVal(req.body.batchNumber) || "").trim();
        payload.batchNumber = val || null;
      }

      if (req.file) {
        payload.imageUrl = await StockController.processProductImage(req.file);
      }

      if (
        (payload.expiryEnabled === "true" || payload.expiryEnabled === true) &&
        !payload.expiryDate
      ) {
        return res.status(400).json({
          success: false,
          message: "Expiry date is required when expiry checker is enabled",
        });
      }

      if (
        payload.startingPrice < 0 ||
        payload.sellingPrice < 0 ||
        payload.minAlertQuantity < 0 ||
        payload.currentQuantity < 0 ||
        payload.expiryReminderDays < 0
      ) {
        return res.status(400).json({
          success: false,
          message: "Price and quantity values must be positive",
        });
      }

      const product = await StockProduct.findOne({ _id: id, org_id });
      if (!product) {
        return res
          .status(404)
          .json({ success: false, message: "Product not found" });
      }

      if (payload.sku && payload.sku !== product.sku) {
        const taken = await StockProduct.findOne({
          org_id,
          sku: payload.sku,
          _id: { $ne: product._id },
        }).select("_id");
        if (taken) {
          return res.status(400).json({
            success: false,
            message: `SKU ${payload.sku} is already used`,
          });
        }
      }

      if (
        product.productType !== "service" &&
        !product.sku &&
        !payload.sku
      ) {
        try {
          const assigned = await assignBarcodeFields(
            org_id,
            {},
            {
              category: String(payload.category || product.category || ""),
              productType: String(product.productType || "physical"),
            },
          );
          Object.assign(payload, assigned);
        } catch (barcodeError: any) {
          return res.status(400).json({
            success: false,
            message: barcodeError.message || "Could not assign product SKU",
          });
        }
      }

      const updated = await StockProduct.findOneAndUpdate(
        { _id: id, org_id },
        { $set: payload },
        { new: true },
      );

      return res.status(200).json({ success: true, data: updated });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to update product",
      });
    }
  }

  static async deleteProduct(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({
          success: false,
          message: "Only admin/HR can delete products",
        });
      }

      const { id } = req.params;

      const product = await StockProduct.findOneAndUpdate(
        { _id: id, org_id },
        {
          $set: {
            isActive: false,
          },
        },
        { new: true },
      );

      if (!product) {
        return res
          .status(404)
          .json({ success: false, message: "Product not found" });
      }

      return res
        .status(200)
        .json({ success: true, message: "Product removed successfully" });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to delete product",
      });
    }
  }

  static async bulkUploadProducts(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      if (!org_id || !actorId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({
          success: false,
          message: "Only admin/HR can bulk upload products",
        });
      }

      const file = req.file as any;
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

      const defaultBranchId = String(req.body?.branchId || "").trim();

      // Get all categories for lookup
      const [categories, orgBranches] = await Promise.all([
        StockCategory.find({ org_id }).lean(),
        Branch.find({ org_id, isActive: { $ne: false } })
          .select("_id name code")
          .lean(),
      ]);
      const categoryMap = new Map(
        categories.map((cat: any) => [
          String(cat.name).toLowerCase(),
          String(cat._id),
        ]),
      );
      const branchMap = new Map<string, string>();
      for (const branch of orgBranches) {
        branchMap.set(String(branch._id).toLowerCase(), String(branch._id));
        branchMap.set(
          String(branch.name || "")
            .trim()
            .toLowerCase(),
          String(branch._id),
        );
        branchMap.set(
          String(branch.code || "")
            .trim()
            .toLowerCase(),
          String(branch._id),
        );
      }

      const resolveBranchId = (row: Record<string, string>) => {
        const raw = String(
          row.branch ||
            row["Branch"] ||
            row.branchId ||
            row["Branch ID"] ||
            row.branch_code ||
            row["Branch Code"] ||
            defaultBranchId ||
            "",
        ).trim();
        if (!raw) return "";
        return branchMap.get(raw.toLowerCase()) || "";
      };

      let createdCount = 0;
      let updatedCount = 0;
      const errors: string[] = [];

      for (let index = 0; index < rows.length; index += 1) {
        try {
          const row = rows[index];
          const name = String(
            row.name || row["Product Name"] || row.product_name || "",
          ).trim();
          let categoryName = String(
            row.category || row["Category"] || row.category_name || "",
          ).trim();
          const startingPrice = parseBuyingPrice(row);
          const sellingPrice = parseAmount(
            row.sellingPrice || row["Selling Price"] || "0",
          );
          const minAlertQuantityRaw = Number(
            row.minAlertQuantity || row["Min Alert Quantity"] || "0",
          );
          const currentQuantityRaw = Number(
            row.currentQuantity || row["Current Quantity"] || "0",
          );
          const minAlertQuantity = Number.isFinite(minAlertQuantityRaw)
            ? minAlertQuantityRaw
            : 0;
          const currentQuantity = Number.isFinite(currentQuantityRaw)
            ? currentQuantityRaw
            : 0;
          const branchId = resolveBranchId(row);
          const description = String(
            row.description || row["Description"] || row.notes || "",
          ).trim();
          const sku = String(
            row.sku || row.SKU || row.barcode || row.Barcode || "",
          ).trim();
          const manufacturerBarcode = String(
            row.manufacturerBarcode ||
              row["Manufacturer Barcode"] ||
              row.ean ||
              row.EAN ||
              "",
          ).trim();
          const batchNumber = String(
            row.batchNumber ||
              row["Batch Number"] ||
              row.batch ||
              row.Batch ||
              "",
          ).trim();

          if (!name) {
            errors.push(`Row ${index + 1}: Missing product name`);
            continue;
          }

          let categoryId = "";
          if (categoryName) {
            categoryId = categoryMap.get(categoryName.toLowerCase()) || "";
            if (!categoryId) {
              try {
                const newCat = await StockCategory.create({
                  org_id,
                  name: categoryName,
                  createdBy: actorId,
                });
                categoryId = String(newCat._id);
              } catch (catError: any) {
                if (catError?.code === 11000) {
                  const existingCat = await StockCategory.findOne({
                    org_id,
                    name: categoryName,
                  }).lean();
                  if (!existingCat) throw catError;
                  categoryId = String(existingCat._id);
                } else {
                  throw catError;
                }
              }
              categoryMap.set(categoryName.toLowerCase(), categoryId);
            }
          }

          const branchLookup = String(
            row.branch ||
              row["Branch"] ||
              row.branchId ||
              row["Branch ID"] ||
              row.branch_code ||
              row["Branch Code"] ||
              "",
          ).trim();

          if (branchLookup && !branchId) {
            errors.push(`Row ${index + 1}: Branch "${branchLookup}" not found`);
            continue;
          }

          if (orgBranches.length > 0 && currentQuantity > 0 && !branchId) {
            errors.push(`Row ${index + 1}: Select a branch for stock quantity`);
            continue;
          }

          const existingProduct = await StockProduct.findOne({ org_id, name });
          let productId = existingProduct ? String(existingProduct._id) : "";

          if (existingProduct) {
            const barcodePatch: Record<string, unknown> = {
              category: categoryId || existingProduct.category,
              startingPrice:
                Number.isFinite(startingPrice) && startingPrice >= 0
                  ? startingPrice
                  : existingProduct.startingPrice,
              sellingPrice:
                Number.isFinite(sellingPrice) && sellingPrice >= 0
                  ? sellingPrice
                  : existingProduct.sellingPrice,
              minAlertQuantity: Number.isFinite(minAlertQuantity)
                ? minAlertQuantity
                : existingProduct.minAlertQuantity,
              currentQuantity:
                Number(existingProduct.currentQuantity || 0) +
                (Number.isFinite(currentQuantity) ? currentQuantity : 0),
              description: description || existingProduct.description,
              isActive: true,
            };
            if (sku) {
              barcodePatch.sku = sku.toUpperCase();
              barcodePatch.barcode = sku.toUpperCase();
            } else if (!existingProduct.sku) {
              Object.assign(
                barcodePatch,
                await assignBarcodeFields(org_id, {}, {
                  category: String(categoryId || existingProduct.category || ""),
                  productType: String(existingProduct.productType || "physical"),
                }),
              );
            }
            if (manufacturerBarcode) {
              barcodePatch.manufacturerBarcode = manufacturerBarcode;
            }
            if (batchNumber) {
              barcodePatch.batchNumber = batchNumber;
            }
            await StockProduct.findOneAndUpdate(
              { _id: existingProduct._id, org_id },
              { $set: barcodePatch },
            );
            updatedCount += 1;
          } else {
            const createdPayload = await assignBarcodeFields(
              org_id,
              {
                org_id,
                name,
                category: categoryId || undefined,
                startingPrice: Number.isFinite(startingPrice) ? startingPrice : 0,
                sellingPrice: Number.isFinite(sellingPrice) ? sellingPrice : 0,
                minAlertQuantity: Number.isFinite(minAlertQuantity)
                  ? minAlertQuantity
                  : 0,
                currentQuantity: Number.isFinite(currentQuantity)
                  ? currentQuantity
                  : 0,
                description,
                assignedUsers: [],
                createdBy: actorId,
                isActive: true,
              },
              {
                sku,
                manufacturerBarcode,
                category: categoryId,
                productType: "physical",
              },
            );
            if (batchNumber) createdPayload.batchNumber = batchNumber;
            const created = await StockProduct.create(createdPayload);
            productId = String(created._id);
            createdCount += 1;
          }

          if (branchId && currentQuantity > 0 && productId) {
            await StockEntry.create({
              org_id,
              productId,
              branchId,
              quantityAdded: currentQuantity,
              addedBy: actorId,
              note: "Bulk upload stock",
              ...(batchNumber ? { batchNumber } : {}),
            });
          }
        } catch (rowError: any) {
          errors.push(
            `Row ${index + 1}: ${rowError?.message || "Unknown error"}`,
          );
        }
      }

      // Clean up uploaded file
      try {
        await fs.unlink(file.path);
      } catch {
        // Ignore cleanup errors
      }

      return res.status(200).json({
        success: true,
        message: `Bulk upload completed: ${createdCount} created, ${updatedCount} updated${errors.length > 0 ? `, ${errors.length} errors` : ""}`,
        data: {
          totalRows: rows.length,
          createdCount,
          updatedCount,
          errorCount: errors.length,
          errors: errors.slice(0, 10),
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to bulk upload products",
      });
    }
  }

  static async addStock(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;

      if (!org_id || !actorId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const {
        productId,
        quantityAdded,
        note,
        isOutsourced,
        outsourcedCompany,
        expiryEnabled,
        expiryDate,
        expiryReminderDays,
        branchId,
        batchNumber: bodyBatchNumber,
      } = req.body;

      if (!productId || Number(quantityAdded) <= 0) {
        return res.status(400).json({
          success: false,
          message: "productId and positive quantityAdded are required",
        });
      }

      if (Boolean(isOutsourced) && !String(outsourcedCompany || "").trim()) {
        return res.status(400).json({
          success: false,
          message:
            "outsourcedCompany is required when stock entry is outsourced",
        });
      }

      const product = await StockProduct.findOne({ _id: productId, org_id });
      if (!product)
        return res
          .status(404)
          .json({ success: false, message: "Product not found" });

      let resolvedBranchId = branchId;
      let locationId = String(req.body.locationId || "").trim() || undefined;

      if (locationId) {
        const location = await StockLocation.findOne({
          _id: locationId,
          org_id,
        });
        if (!location) {
          return res
            .status(404)
            .json({ success: false, message: "Warehouse location not found" });
        }
        resolvedBranchId = resolvedBranchId || location.branchId;
      }

      if (resolvedBranchId) {
        const branch = await Branch.findOne({
          _id: String(resolvedBranchId).trim(),
          org_id,
        });
        if (!branch) {
          return res
            .status(404)
            .json({ success: false, message: "Branch not found" });
        }
      }

      const canManage =
        isAdminRole(req.user?.role) ||
        product.assignedUsers.map(String).includes(String(actorId));

      if (!canManage) {
        return res.status(403).json({
          success: false,
          message: "You are not assigned to manage this product",
        });
      }

      const receiptCost = Number(
        req.body.unitCost ?? req.body.buyingPrice ?? product.averageCost ?? product.startingPrice ?? 0,
      );
      await receiveStock({
        orgId: org_id,
        productId: String(product._id),
        quantity: Number(quantityAdded),
        unitCost: receiptCost,
        actorId: String(actorId),
        source: "receipt",
        branchId: resolvedBranchId ? String(resolvedBranchId).trim() : undefined,
        applyQuantity: true,
      });
      const freshProduct = await StockProduct.findOne({ _id: product._id, org_id });
      if (freshProduct) {
        product.currentQuantity = freshProduct.currentQuantity;
        (product as any).averageCost = (freshProduct as any).averageCost;
        (product as any).reservedQuantity = (freshProduct as any).reservedQuantity;
      }

      if (expiryEnabled !== undefined) {
        product.expiryEnabled = Boolean(expiryEnabled);
      }
      if (expiryDate !== undefined) {
        product.expiryDate = expiryDate ? new Date(expiryDate) : null;
        product.expiryLastReminderOn = null;
      }
      if (expiryReminderDays !== undefined) {
        product.expiryReminderDays = Number(expiryReminderDays);
      }

      const incomingBatch = String(bodyBatchNumber || "").trim();
      if (incomingBatch) {
        product.batchNumber = incomingBatch;
      }
      const batchNumber =
        incomingBatch || String(product.batchNumber || "").trim();

      if (product.expiryEnabled && !product.expiryDate) {
        return res.status(400).json({
          success: false,
          message: "Expiry date is required when expiry checker is enabled",
        });
      }

      if (Number(product.expiryReminderDays || 0) < 0) {
        return res.status(400).json({
          success: false,
          message: "Expiry reminder days must be zero or positive",
        });
      }

      await product.save();

      const stockEntry = await StockEntry.create({
        org_id,
        productId,
        branchId: resolvedBranchId
          ? String(resolvedBranchId).trim()
          : undefined,
        locationId,
        quantityAdded: Number(quantityAdded),
        isOutsourced: Boolean(isOutsourced),
        outsourcedCompany: Boolean(isOutsourced)
          ? String(outsourcedCompany).trim()
          : undefined,
        expiryEnabled: product.expiryEnabled,
        expiryDate: product.expiryDate || null,
        expiryReminderDays: Number(product.expiryReminderDays || 7),
        addedBy: actorId,
        note: note ? String(note) : undefined,
        entryDate: req.body?.entryDate
          ? new Date(req.body.entryDate)
          : undefined,
        ...(batchNumber ? { batchNumber } : {}),
      });

      if (locationId) {
        await StockProductLocation.findOneAndUpdate(
          { org_id, productId, locationId },
          {
            $set: {
              org_id,
              branchId: resolvedBranchId
                ? String(resolvedBranchId).trim()
                : undefined,
              productId,
              locationId,
            },
            $inc: { quantity: Number(quantityAdded) },
          },
          { upsert: true, new: true },
        );
      }

      await sendLowStockAlert(product, org_id);
      await sendExpiryReminderEmail(product, org_id);

      return res.status(201).json({
        success: true,
        data: {
          stockEntry,
          product,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to add stock",
      });
    }
  }

  static async getWarehouseLocations(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const branchId = String(req.query.branchId || "").trim();
      const withOccupancy =
        req.query.occupancy === "1" || req.query.occupancy === "true";
      const filter: Record<string, any> = { org_id };
      if (branchId) filter.branchId = branchId;

      const locations = await StockLocation.find(filter)
        .sort({ createdAt: -1 })
        .lean();

      if (!withOccupancy || !locations.length) {
        return res.status(200).json({ success: true, data: locations });
      }

      const locationIds = locations.map((location) => String(location._id));
      const occupancyRows = await StockProductLocation.aggregate([
        {
          $match: {
            org_id,
            locationId: { $in: locationIds },
          },
        },
        {
          $group: {
            _id: "$locationId",
            quantity: { $sum: "$quantity" },
            products: { $sum: 1 },
          },
        },
      ]);
      const occupancyByLocation = new Map(
        occupancyRows.map((row) => [String(row._id), row]),
      );

      return res.status(200).json({
        success: true,
        data: locations.map((location) => {
          const occupancy = occupancyByLocation.get(String(location._id));
          return {
            ...location,
            occupancyQty: Number(occupancy?.quantity || 0),
            occupancyProducts: Number(occupancy?.products || 0),
          };
        }),
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch warehouse locations",
      });
    }
  }

  static async createWarehouseLocation(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const {
        name,
        code,
        locationType,
        parentId,
        branchId,
        x,
        y,
        width,
        height,
        color,
      } = req.body;
      if (
        !name ||
        !code ||
        typeof x !== "number" ||
        typeof y !== "number" ||
        typeof width !== "number" ||
        typeof height !== "number"
      ) {
        return res.status(400).json({
          success: false,
          message: "Name, code, x, y, width and height are required",
        });
      }

      if (!branchId) {
        return res.status(400).json({
          success: false,
          message: "branchId is required",
        });
      }

      const existing = await StockLocation.findOne({
        org_id,
        branchId: String(branchId).trim(),
        code: String(code).trim(),
      });
      if (existing) {
        return res.status(409).json({
          success: false,
          message: "A location with this code already exists",
        });
      }

      const location = await StockLocation.create({
        org_id,
        branchId: String(branchId).trim(),
        name: String(name).trim(),
        code: String(code).trim(),
        locationType: String(locationType || "bin").trim(),
        parentId: parentId ? String(parentId).trim() : null,
        x: Number(x),
        y: Number(y),
        width: Number(width),
        height: Number(height),
        color: String(color || "#38bdf8"),
      });

      return res.status(201).json({ success: true, data: location });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to create warehouse location",
      });
    }
  }

  static async updateWarehouseLocation(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const locationId = String(req.params.locationId || "").trim();
      if (!locationId)
        return res
          .status(400)
          .json({ success: false, message: "Location ID is required" });

      const updates: Record<string, any> = {};
      const allowed = [
        "name",
        "code",
        "locationType",
        "parentId",
        "x",
        "y",
        "width",
        "height",
        "color",
        "isActive",
      ];
      for (const key of allowed) {
        if (req.body[key] !== undefined) updates[key] = req.body[key];
      }

      const location = await StockLocation.findOneAndUpdate(
        { _id: locationId, org_id },
        { $set: updates },
        { new: true },
      );
      if (!location)
        return res
          .status(404)
          .json({ success: false, message: "Location not found" });

      return res.status(200).json({ success: true, data: location });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to update warehouse location",
      });
    }
  }

  static async deleteWarehouseLocation(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const locationId = String(req.params.locationId || "").trim();
      if (!locationId)
        return res
          .status(400)
          .json({ success: false, message: "Location ID is required" });

      const deleted = await StockLocation.findOneAndDelete({
        _id: locationId,
        org_id,
      });
      if (!deleted)
        return res
          .status(404)
          .json({ success: false, message: "Location not found" });

      await StockProductLocation.deleteMany({ org_id, locationId });
      return res.status(200).json({ success: true, data: deleted });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to delete warehouse location",
      });
    }
  }

  static async getWarehouseLocationInventory(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const locationId = String(req.params.locationId || "").trim();
      if (!locationId)
        return res
          .status(400)
          .json({ success: false, message: "Location ID is required" });

      const inventory = await StockProductLocation.find({
        org_id,
        locationId,
      }).lean();
      return res.status(200).json({ success: true, data: inventory });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch location inventory",
      });
    }
  }

  static async getProductLocations(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const productId = String(req.query.productId || "").trim();
      const search = String(req.query.search || "").trim();

      if (!productId && !search) {
        return res.status(400).json({
          success: false,
          message: "productId or search query is required",
        });
      }

      let productIds: string[] = [];
      if (productId) {
        productIds = [productId];
      } else {
        const matchingProducts = await StockProduct.find({
          org_id,
          name: { $regex: search, $options: "i" },
        })
          .select("_id")
          .lean();
        productIds = matchingProducts.map((product) => String(product._id));
      }

      const locations = await StockProductLocation.find({
        org_id,
        productId: { $in: productIds },
      }).lean();
      return res.status(200).json({ success: true, data: locations });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch product locations",
      });
    }
  }

  static async assignProductLocation(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      if (!org_id || !actorId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { productId, locationId, quantity } = req.body;
      if (!productId || !locationId || Number(quantity) < 0) {
        return res.status(400).json({
          success: false,
          message:
            "productId, locationId and non-negative quantity are required",
        });
      }

      const product = await StockProduct.findOne({ _id: productId, org_id });
      if (!product)
        return res
          .status(404)
          .json({ success: false, message: "Product not found" });

      const location = await StockLocation.findOne({ _id: locationId, org_id });
      if (!location)
        return res
          .status(404)
          .json({ success: false, message: "Warehouse location not found" });

      const existing = await StockProductLocation.findOneAndUpdate(
        { org_id, productId, locationId },
        {
          $set: {
            org_id,
            branchId: location.branchId,
            productId,
            locationId,
          },
          $inc: { quantity: Number(quantity) },
        },
        { upsert: true, new: true },
      );

      return res.status(200).json({ success: true, data: existing });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to assign product location",
      });
    }
  }

  static async createSale(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const actorId = req.user?.userId;
      if (!org_id || !actorId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const {
        productId,
        quantitySold,
        soldPrice,
        isSalesCompany = false,
        salesEmployeeId,
        isWalkInClient = false,
        buyerName,
        buyerNumber,
        buyerLocation,
        quotationId,
        invoiceId,
      } = req.body;

      if (!productId || Number(quantitySold) <= 0 || Number(soldPrice) < 0) {
        return res.status(400).json({
          success: false,
          message:
            "productId, positive quantitySold and soldPrice are required",
        });
      }

      if (isSalesCompany && !salesEmployeeId) {
        return res.status(400).json({
          success: false,
          message: "salesEmployeeId is required when isSalesCompany is true",
        });
      }

      if (!isWalkInClient && (!buyerName || !buyerNumber || !buyerLocation)) {
        return res.status(400).json({
          success: false,
          message:
            "Buyer details are required unless walk-in client is selected",
        });
      }

      const product = await StockProduct.findOne({ _id: productId, org_id });
      if (!product)
        return res
          .status(404)
          .json({ success: false, message: "Product not found" });

      const canManage =
        isAdminRole(req.user?.role) ||
        product.assignedUsers.map(String).includes(String(actorId));

      if (!canManage) {
        return res.status(403).json({
          success: false,
          message: "You are not assigned to sell this product",
        });
      }

      if (availableQuantity(product) < Number(quantitySold)) {
        return res.status(400).json({
          success: false,
          message: "Cannot sell more than available stock",
        });
      }

      const issuedLine = await issueStock({
        orgId: org_id,
        productId: String(product._id),
        quantity: Number(quantitySold),
      });

      const sale = await StockSale.create({
        org_id,
        productId,
        quantitySold: Number(quantitySold),
        soldPrice: Number(soldPrice),
        soldBy: actorId,
        buyerName: isWalkInClient
          ? "Walk-in Client"
          : String(buyerName || "").trim(),
        buyerNumber: isWalkInClient
          ? undefined
          : String(buyerNumber || "").trim(),
        buyerLocation: isWalkInClient
          ? undefined
          : String(buyerLocation || "").trim(),
        isWalkInClient: Boolean(isWalkInClient),
        isSalesCompany: Boolean(isSalesCompany),
        salesEmployeeId: isSalesCompany ? String(salesEmployeeId) : undefined,
        quotationId: quotationId ? String(quotationId) : undefined,
        invoiceId: invoiceId ? String(invoiceId) : undefined,
        receiptNumber: generateDocumentNumber("RCP"),
        remainingQuantity: issuedLine.remainingQuantity,
        unitCost: issuedLine.unitCost,
        totalCost: issuedLine.totalCost,
        costingMethod: issuedLine.costingMethod,
      });

      await sendLowStockAlert(product, org_id);

      return res.status(201).json({ success: true, data: { sale, product } });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to record sale",
      });
    }
  }

  static async getSales(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const query: any = { org_id };
      if (!isAdminRole(req.user?.role)) {
        query.soldBy = req.user?.userId;
      }

      const saleSearch = listSearchRegex(req.query.q)
      if (saleSearch) {
        const matchingProducts = await StockProduct.find({
          org_id,
          name: saleSearch,
        })
          .select("_id")
          .limit(50)
          .lean()
        applySearchOr(query, [
          { buyerName: saleSearch },
          { buyerNumber: saleSearch },
          { buyerLocation: saleSearch },
          { receiptNumber: saleSearch },
          {
            productId: {
              $in: matchingProducts.map((product) => String(product._id)),
            },
          },
        ])
      }

      const { page, limit } = parseListPagination(req.query, {
        defaultLimit: 10,
      })
      const [sales, total] = await Promise.all([
        StockSale.find(query)
          .sort({ createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
        StockSale.countDocuments(query),
      ])

      const productIds = [
        ...new Set(sales.map((sale) => sale.productId).filter(Boolean)),
      ];
      const userIds = toValidObjectIds(
        sales.flatMap((sale) => [sale.soldBy, sale.salesEmployeeId]),
      );

      const [products, users] = await Promise.all([
        StockProduct.find({ _id: { $in: productIds }, org_id }).lean(),
        userIds.length
          ? User.find({ _id: { $in: userIds }, org_id })
              .select("firstName lastName email")
              .lean()
          : Promise.resolve([]),
      ]);

      const productMap = new Map(
        products.map((product) => [String(product._id), product]),
      );
      const userMap = new Map(users.map((user) => [String(user._id), user]));

      const data = sales.map((sale) => {
        const soldByKey = String(sale.soldBy || "");
        const soldByUser =
          userMap.get(soldByKey) ||
          (soldByKey === "website"
            ? { firstName: "Website", lastName: "", email: "" }
            : null);
        return {
          ...sale,
          product: productMap.get(String(sale.productId)) || null,
          soldByUser,
          salesEmployee: sale.salesEmployeeId
            ? userMap.get(String(sale.salesEmployeeId)) || null
            : null,
        };
      });

      return res.status(200).json({
        success: true,
        data,
        meta: paginationMeta(page, limit, total),
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch sales",
      });
    }
  }

  static async getStockEntries(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const query: any = { org_id };
      if (!isAdminRole(req.user?.role)) {
        query.addedBy = req.user?.userId;
      }

      const entrySearch = listSearchRegex(req.query.q)
      if (entrySearch) {
        const matchingProducts = await StockProduct.find({
          org_id,
          name: entrySearch,
        })
          .select("_id")
          .limit(50)
          .lean()
        applySearchOr(query, [
          { note: entrySearch },
          { outsourcedCompany: entrySearch },
          {
            productId: {
              $in: matchingProducts.map((product) => String(product._id)),
            },
          },
        ])
      }

      const { page, limit } = parseListPagination(req.query, {
        defaultLimit: 10,
      })
      const [entries, total] = await Promise.all([
        StockEntry.find(query)
          .sort({ createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
        StockEntry.countDocuments(query),
      ])
      return res.status(200).json({
        success: true,
        data: entries,
        meta: paginationMeta(page, limit, total),
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch stock entries",
      });
    }
  }

  static async createStockCheck(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const createdBy = req.user?.userId;
      if (!org_id || !createdBy)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const {
        warehouseId,
        checkType = "full",
        supervisor,
        assignedCounters,
        categories,
        notes,
      } = req.body;

      if (!warehouseId) {
        return res.status(400).json({
          success: false,
          message: "warehouseId is required",
        });
      }

      const warehouse = await Warehouse.findOne({ _id: warehouseId, org_id }).lean();
      if (!warehouse) {
        return res.status(404).json({
          success: false,
          message: "Warehouse not found",
        });
      }

      const productQuery: any = {
        org_id,
        isActive: { $ne: false },
      };
      const selectedCategories = Array.isArray(categories)
        ? categories.map(String).filter(Boolean)
        : categories
        ? [String(categories).trim()]
        : [];

      if (selectedCategories.length) {
        productQuery.category = { $in: selectedCategories };
      }

      const itemsTotal = await StockProduct.countDocuments(productQuery);

      const supervisorId = supervisor ? String(supervisor) : undefined;
      const counterIds = Array.isArray(assignedCounters)
        ? assignedCounters.map(String)
        : assignedCounters
        ? [String(assignedCounters)]
        : [];
      const team = Array.isArray(req.body.team)
        ? normalizeStockCheckTeam(req.body.team)
        : effectiveStockCheckTeam({
            supervisor: supervisorId,
            assignedCounters: counterIds,
          });

      const stockCheck = await StockCheck.create({
        org_id,
        stockCheckNumber: generateDocumentNumber("SC"),
        warehouseId,
        warehouse: { _id: warehouseId, name: warehouse.name || "" },
        checkType,
        status: "draft",
        createdBy,
        team,
        ...legacyFieldsFromTeam(team),
        categories: selectedCategories,
        itemsTotal,
        itemsCounted: 0,
        varianceCount: 0,
        totalVarianceValue: 0,
        notes: notes ? String(notes).trim() : undefined,
      });

      return res.status(201).json({ success: true, data: stockCheck });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to create stock check",
      });
    }
  }

  static async getStockCheckById(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const stockCheckId = req.params.stockCheckId;
      const stockCheck = await StockCheck.findOne({
        _id: stockCheckId,
        org_id,
      }).lean();

      if (!stockCheck) {
        return res.status(404).json({
          success: false,
          message: "Stock check not found",
        });
      }

      const warehouseIds = [
        String(stockCheck.warehouseId || stockCheck.warehouse?._id || ""),
      ].filter(Boolean);
      const team = effectiveStockCheckTeam(stockCheck);
      const userIds = toValidObjectIds([
        stockCheck.createdBy,
        stockCheck.supervisor,
        ...(Array.isArray(stockCheck.assignedCounters)
          ? stockCheck.assignedCounters
          : []),
        ...team.map((member) => member.userId),
      ]);

      const [warehouses, users] = await Promise.all([
        Warehouse.find({ org_id, _id: { $in: warehouseIds } })
          .select("name")
          .lean(),
        userIds.length
          ? User.find({ org_id, _id: { $in: userIds } })
              .select(STOCK_CHECK_USER_FIELDS)
              .lean()
          : Promise.resolve([]),
      ]);

      const warehouseMap = new Map(
        warehouses.map((warehouse) => [String(warehouse._id), warehouse]),
      );
      const userMap = new Map(users.map((user) => [String(user._id), user]));

      const warehouseId = String(stockCheck.warehouseId || stockCheck.warehouse?._id || "");
      const warehouse =
        stockCheck.warehouse?.name && stockCheck.warehouse?._id
          ? stockCheck.warehouse
          : warehouseMap.has(warehouseId)
          ? { _id: warehouseId, name: warehouseMap.get(warehouseId)?.name || "" }
          : stockCheck.warehouse;

      return res.status(200).json({
        success: true,
        data: {
          ...stockCheck,
          warehouse,
          createdBy:
            userMap.get(String(stockCheck.createdBy)) || stockCheck.createdBy,
          supervisor: stockCheck.supervisor
            ? userMap.get(String(stockCheck.supervisor)) || stockCheck.supervisor
            : undefined,
          assignedCounters: Array.isArray(stockCheck.assignedCounters)
            ? stockCheck.assignedCounters.map(
                (counter) => userMap.get(String(counter)) || counter,
              )
            : [],
          team: team.map((member) => ({
            userId: member.userId,
            role: member.role,
            user: userMap.get(member.userId) || null,
          })),
          selectedProductIds: Array.isArray(stockCheck.selectedProductIds)
            ? stockCheck.selectedProductIds
            : [],
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch stock check",
      });
    }
  }

  static async updateStockCheck(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const stockCheckId = String(req.params.stockCheckId || "").trim();
      if (!stockCheckId)
        return res
          .status(400)
          .json({ success: false, message: "stockCheckId is required" });

      const { countedItems, status, notes, supervisor, assignedCounters } = req.body;
      const update: any = {};

      if (Array.isArray(countedItems)) {
        const normalizedItems = countedItems.map((item: any) => {
          const countedQuantity =
            item.countedQuantity != null ? Number(item.countedQuantity) : null;
          const expectedQuantity = Number(item.expectedQuantity || 0);
          return {
            productId: String(item.productId || "").trim(),
            productName: item.productName ? String(item.productName) : undefined,
            categoryId: item.categoryId ? String(item.categoryId) : undefined,
            batchNumber: item.batchNumber ? String(item.batchNumber) : undefined,
            expiryDate: item.expiryDate ? new Date(item.expiryDate) : undefined,
            warehouseQuantity: Number(item.warehouseQuantity || 0),
            expectedQuantity,
            countedQuantity,
            variance:
              countedQuantity != null ? countedQuantity - expectedQuantity : 0,
          };
        });

        const itemsCounted = normalizedItems.filter(
          (item) => item.countedQuantity != null,
        ).length;
        const varianceCount = normalizedItems.reduce(
          (sum, item) => sum + Number(item.variance || 0),
          0,
        );
        const totalVarianceValue = normalizedItems.reduce(
          (sum, item) => sum + Number(item.variance || 0) * Number(item.warehouseQuantity || 0),
          0,
        );

        update.countedItems = normalizedItems;
        update.itemsCounted = itemsCounted;
        update.varianceCount = varianceCount;
        update.totalVarianceValue = totalVarianceValue;
      }

      if (typeof status === "string" && status.trim()) {
        update.status = status.trim();
      }
      if (typeof notes === "string") {
        update.notes = notes.trim();
      }
      if (typeof supervisor === "string") {
        update.supervisor = supervisor.trim() || undefined;
      }
      if (Array.isArray(assignedCounters)) {
        update.assignedCounters = assignedCounters.map(String);
      }

      // Team with roles. The legacy supervisor / assignedCounters fields follow it.
      if (Array.isArray(req.body.team)) {
        const team = normalizeStockCheckTeam(req.body.team);
        update.team = team;
        const legacy = legacyFieldsFromTeam(team);
        update.assignedCounters = legacy.assignedCounters;
        update.supervisor = legacy.supervisor || "";
      }

      // Products picked for this check. An empty list means "everything in scope".
      if (Array.isArray(req.body.selectedProductIds)) {
        const selectedProductIds = toValidObjectIds(
          req.body.selectedProductIds.map(String),
        );
        update.selectedProductIds = selectedProductIds;

        if (selectedProductIds.length) {
          update.itemsTotal = selectedProductIds.length;
        } else {
          const existing = await StockCheck.findOne({
            _id: stockCheckId,
            org_id,
          })
            .select("categories")
            .lean();
          const scope: any = { org_id, isActive: { $ne: false } };
          if (existing?.categories?.length) {
            scope.category = { $in: existing.categories };
          }
          update.itemsTotal = await StockProduct.countDocuments(scope);
        }
      }

      const stockCheck = await StockCheck.findOneAndUpdate(
        { _id: stockCheckId, org_id },
        { $set: update },
        { new: true },
      ).lean();

      if (!stockCheck)
        return res
          .status(404)
          .json({ success: false, message: "Stock check not found" });

      return res.status(200).json({ success: true, data: stockCheck });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to update stock check",
      });
    }
  }

  static async getStockCheckAuditTrail(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const stockCheckId = req.params.stockCheckId;
      const stockCheck = await StockCheck.findOne({
        _id: stockCheckId,
        org_id,
      }).lean();

      if (!stockCheck) {
        return res.status(404).json({
          success: false,
          message: "Stock check not found",
        });
      }

      const userIds = toValidObjectIds([
        stockCheck.createdBy,
        stockCheck.supervisor,
        stockCheck.closedBy,
      ]);
      const users = userIds.length
        ? await User.find({ org_id, _id: { $in: userIds } })
            .select("firstName lastName email")
            .lean()
        : [];
      const userMap = new Map(users.map((user) => [String(user._id), user]));

      const buildActor = (actorId?: string) => {
        if (!actorId) return "System";
        const found = userMap.get(String(actorId));
        if (!found) return actorId;
        return [found.firstName, found.lastName].filter(Boolean).join(" ") ||
          found.email ||
          String(actorId);
      };

      const events: Array<{ type: string; when?: Date; actor: string }> = [
        {
          type: "Created",
          when: stockCheck.createdAt,
          actor: buildActor(stockCheck.createdBy),
        },
      ];

      if (stockCheck.startTime) {
        events.push({
          type: "Started",
          when: new Date(stockCheck.startTime),
          actor: buildActor(stockCheck.createdBy),
        });
      }

      if (stockCheck.status && stockCheck.status !== "draft") {
        events.push({
          type: `Status changed to ${stockCheck.status}`,
          when: stockCheck.updatedAt || stockCheck.createdAt,
          actor: buildActor(stockCheck.createdBy),
        });
      }

      if (stockCheck.closedAt) {
        events.push({
          type: "Closed",
          when: stockCheck.closedAt,
          actor: buildActor(stockCheck.closedBy),
        });
      }

      return res.status(200).json({ success: true, data: events });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch audit trail",
      });
    }
  }

  static async getStockChecks(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const stockChecks = await StockCheck.find({ org_id })
        .sort({ createdAt: -1 })
        .lean();

      const warehouseIds = Array.from(
        new Set(
          stockChecks
            .map((check) => String(check.warehouseId || check.warehouse?._id || ""))
            .filter(Boolean),
        ),
      );

      const userIds = toValidObjectIds(
        stockChecks.flatMap((check) => [
          check.createdBy,
          check.supervisor,
          ...(Array.isArray(check.assignedCounters) ? check.assignedCounters : []),
        ]),
      );

      const [warehouses, users] = await Promise.all([
        Warehouse.find({ org_id, _id: { $in: warehouseIds } })
          .select("name")
          .lean(),
        userIds.length
          ? User.find({ org_id, _id: { $in: userIds } })
              .select("firstName lastName email")
              .lean()
          : Promise.resolve([]),
      ]);

      const warehouseMap = new Map(
        warehouses.map((warehouse) => [String(warehouse._id), warehouse]),
      );
      const userMap = new Map(users.map((user) => [String(user._id), user]));

      const enriched = stockChecks.map((check) => {
        const warehouseId = String(check.warehouseId || check.warehouse?._id || "");
        const warehouse =
          check.warehouse?.name && check.warehouse?._id
            ? check.warehouse
            : warehouseMap.has(warehouseId)
            ? { _id: warehouseId, name: warehouseMap.get(warehouseId)?.name || "" }
            : check.warehouse;

        return {
          ...check,
          warehouse,
          createdBy: userMap.get(String(check.createdBy)) || check.createdBy,
          supervisor: check.supervisor
            ? userMap.get(String(check.supervisor)) || check.supervisor
            : undefined,
          assignedCounters: Array.isArray(check.assignedCounters)
            ? check.assignedCounters.map(
                (counter) => userMap.get(String(counter)) || counter,
              )
            : [],
        };
      });

      return res.status(200).json({ success: true, data: enriched });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch stock checks",
      });
    }
  }

  static async closeStockCheck(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const userId = req.user?.userId;
      const stockCheckId = req.params.stockCheckId;

      if (!org_id || !userId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const stockCheck = await StockCheck.findOne({ _id: stockCheckId, org_id });
      if (!stockCheck) {
        return res
          .status(404)
          .json({ success: false, message: "Stock check not found" });
      }

      if (stockCheck.status === "closed") {
        return res.status(400).json({
          success: false,
          message: "Stock check is already closed",
        });
      }

      const countedItems = Array.isArray(stockCheck.countedItems)
        ? stockCheck.countedItems
        : [];
      const warehouseId = String(
        stockCheck.warehouseId || stockCheck.warehouse?._id || "",
      );

      for (const item of countedItems) {
        if (item.countedQuantity == null) continue;
        const productId = String(item.productId || "");
        if (!productId) continue;

        const expected = Number(
          item.expectedQuantity ?? item.warehouseQuantity ?? 0,
        );
        const counted = Number(item.countedQuantity);
        if (!Number.isFinite(counted)) continue;

        const variance =
          item.variance != null && Number.isFinite(Number(item.variance))
            ? Number(item.variance)
            : counted - expected;
        if (!Number.isFinite(variance) || variance === 0) continue;

        const product = await StockProduct.findOne({ _id: productId, org_id });
        if (!product) continue;
        if (variance > 0) {
          await receiveStock({
            orgId: org_id,
            productId,
            quantity: variance,
            unitCost: unitCostOf(product),
            actorId: String(userId),
            source: "adjustment",
            sourceId: String(stockCheckId),
          });
        } else {
          await issueStock({
            orgId: org_id,
            productId,
            quantity: Math.abs(variance),
          });
        }

        // Align warehouse branch quantities when this check is warehouse-scoped
        if (warehouseId) {
          const locations = await StockProductLocation.find({
            org_id,
            productId,
            branchId: warehouseId,
          });
          if (locations.length === 1) {
            locations[0].quantity = Math.max(
              0,
              Number(locations[0].quantity || 0) + variance,
            );
            await locations[0].save();
          } else if (locations.length > 1 && variance < 0) {
            let remaining = Math.abs(variance);
            for (const loc of locations) {
              if (remaining <= 0) break;
              const available = Number(loc.quantity || 0);
              const take = Math.min(available, remaining);
              loc.quantity = available - take;
              remaining -= take;
              await loc.save();
            }
          } else if (locations.length > 1 && variance > 0) {
            locations[0].quantity =
              Number(locations[0].quantity || 0) + variance;
            await locations[0].save();
          }
        }
      }

      stockCheck.status = "closed";
      stockCheck.closedAt = new Date();
      stockCheck.closedBy = userId;
      if (!stockCheck.endTime) {
        stockCheck.endTime = new Date();
      }

      await stockCheck.save();
      return res.status(200).json({ success: true, data: stockCheck });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to close stock check",
      });
    }
  }

  // ==================== NEW: PRISMA-BASED CATEGORY MANAGEMENT ====================

  static async getCategoryById(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { id } = req.params;
      const category = await StockCategory.findOne({ _id: id, org_id }).lean();

      if (!category) {
        return res
          .status(404)
          .json({ success: false, message: "Category not found" });
      }

      const products = await StockProduct.find({ category: id, org_id })
        .select(
          "_id name sku startingPrice sellingPrice minAlertQuantity currentQuantity",
        )
        .lean();

      return res.status(200).json({
        success: true,
        data: {
          ...category,
          productCount: products.length,
          products,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch category",
      });
    }
  }

  static async getCategorySales(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { id } = req.params;

      const products = await StockProduct.find({ category: id, org_id })
        .select("_id name")
        .lean();
      const productIds = products.map((p) => String(p._id));

      const sales = await StockSale.find({
        org_id,
        productId: { $in: productIds },
      })
        .sort({ createdAt: -1 })
        .lean();

      const totalRevenue = sales.reduce(
        (sum: number, s: any) =>
          sum + Number(s.quantitySold || 0) * Number(s.soldPrice || 0),
        0,
      );
      const totalUnits = sales.reduce(
        (sum: number, s: any) => sum + Number(s.quantitySold || 0),
        0,
      );

      // Monthly trend
      const monthMap = new Map<string, { units: number; revenue: number }>();
      sales.forEach((s: any) => {
        const m = new Date(s.createdAt).toLocaleDateString("en-US", {
          year: "numeric",
          month: "short",
        });
        const cur = monthMap.get(m) || { units: 0, revenue: 0 };
        cur.units += Number(s.quantitySold || 0);
        cur.revenue += Number(s.quantitySold || 0) * Number(s.soldPrice || 0);
        monthMap.set(m, cur);
      });

      const monthlyTrend = Array.from(monthMap.entries()).map(
        ([month, data]) => ({ month, ...data }),
      );

      return res.status(200).json({
        success: true,
        data: { products, sales, totalRevenue, totalUnits, monthlyTrend },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch category sales",
      });
    }
  }

  static async getAllCategorySales(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const [categories, products, sales] = await Promise.all([
        StockCategory.find({ org_id }).lean(),
        StockProduct.find({ org_id }).select("_id category name").lean(),
        StockSale.find({ org_id }).lean(),
      ]);

      const productMap = new Map(products.map((p: any) => [String(p._id), p]));

      const categoryMap = new Map<
        string,
        { id: string; name: string; units: number; revenue: number }
      >();
      categories.forEach((c: any) =>
        categoryMap.set(String(c._id), {
          id: String(c._id),
          name: c.name,
          units: 0,
          revenue: 0,
        }),
      );

      sales.forEach((s: any) => {
        const prod = productMap.get(String(s.productId));
        if (!prod) return;
        const catId = String(prod.category || "");
        if (!categoryMap.has(catId)) return;
        const entry = categoryMap.get(catId)!;
        entry.units += Number(s.quantitySold || 0);
        entry.revenue += Number(s.quantitySold || 0) * Number(s.soldPrice || 0);
      });

      const result = Array.from(categoryMap.values()).sort(
        (a, b) => b.revenue - a.revenue,
      );

      return res.status(200).json({ success: true, data: result });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch categories sales",
      });
    }
  }

  static async updateCategory(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({
          success: false,
          message: "Only admin/HR can update categories",
        });
      }

      const { id } = req.params;
      const { name, description } = req.body;

      if (!name) {
        return res
          .status(400)
          .json({ success: false, message: "Category name is required" });
      }

      const existing = await StockCategory.findOne({
        _id: { $ne: id },
        org_id,
        name: String(name).trim(),
      });

      if (existing) {
        return res.status(409).json({
          success: false,
          message: "Category with this name already exists",
        });
      }

      const category = await StockCategory.findOneAndUpdate(
        { _id: id, org_id },
        {
          $set: {
            name: String(name).trim(),
            ...(description !== undefined && {
              description: description ? String(description).trim() : null,
            }),
          },
        },
        { new: true },
      );

      if (!category) {
        return res
          .status(404)
          .json({ success: false, message: "Category not found" });
      }

      return res.status(200).json({ success: true, data: category });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to update category",
      });
    }
  }

  static async deleteCategory(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({
          success: false,
          message: "Only admin/HR can delete categories",
        });
      }

      const { id } = req.params;
      const categoryId = String(id || "").trim();
      if (!categoryId || !Types.ObjectId.isValid(categoryId)) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid category id" });
      }

      const productsInCategory = await StockProduct.find({
        org_id,
        category: categoryId,
        isActive: { $ne: false },
      })
        .select("_id")
        .lean();
      const productIds = productsInCategory.map((p) => String(p._id));

      if (productIds.length > 0) {
        await StockProduct.updateMany(
          { org_id, _id: { $in: productIds } },
          { $set: { isActive: false, currentQuantity: 0 } },
        );
        await StockProductLocation.deleteMany({
          org_id,
          productId: { $in: productIds },
        });
      }

      const category = await StockCategory.findOneAndDelete({
        _id: categoryId,
        org_id,
      });

      if (!category) {
        return res
          .status(404)
          .json({ success: false, message: "Category not found" });
      }

      return res.status(200).json({
        success: true,
        message:
          productIds.length > 0
            ? `Category deleted and ${productIds.length} product(s) removed`
            : "Category deleted successfully",
        data: { productsRemoved: productIds.length },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to delete category",
      });
    }
  }

  /**
   * Maintenance: delete every category and soft-delete products in them.
   * Requires typed confirmation.
   */
  static async deleteAllCategories(req: AuthenticatedRequest, res: Response) {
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
          message: "Only admin/HR can delete all categories",
        });
      }

      const confirm = String(req.body?.confirm || "").trim();
      if (confirm !== "DELETE ALL CATEGORIES") {
        return res.status(400).json({
          success: false,
          message: "Type DELETE ALL CATEGORIES to confirm",
        });
      }

      const productResult = await StockProduct.updateMany(
        { org_id, isActive: { $ne: false } },
        {
          $set: {
            isActive: false,
            currentQuantity: 0,
          },
        },
      );

      const locationResult = await StockProductLocation.deleteMany({ org_id });
      const categoryResult = await StockCategory.deleteMany({ org_id });

      return res.status(200).json({
        success: true,
        message: `Deleted ${categoryResult.deletedCount || 0} categories and removed ${productResult.modifiedCount || 0} products`,
        data: {
          categoriesDeleted: Number(categoryResult.deletedCount || 0),
          productsRemoved: Number(productResult.modifiedCount || 0),
          locationsCleared: Number(locationResult.deletedCount || 0),
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to delete all categories",
      });
    }
  }

  /**
   * Maintenance: soft-delete all inventory products for this org and clear
   * warehouse location quantities. Requires typed confirmation.
   */
  static async deleteAllInventory(req: AuthenticatedRequest, res: Response) {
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
          message: "Only admin/HR can delete all inventory",
        });
      }

      const confirm = String(req.body?.confirm || "").trim();
      if (confirm !== "DELETE ALL INVENTORY") {
        return res.status(400).json({
          success: false,
          message: 'Type DELETE ALL INVENTORY to confirm',
        });
      }

      const productResult = await StockProduct.updateMany(
        { org_id, isActive: { $ne: false } },
        {
          $set: {
            isActive: false,
            currentQuantity: 0,
          },
        },
      );

      const locationResult = await StockProductLocation.deleteMany({ org_id });

      return res.status(200).json({
        success: true,
        message: `Removed ${productResult.modifiedCount || 0} products and cleared location stock`,
        data: {
          productsRemoved: Number(productResult.modifiedCount || 0),
          locationsCleared: Number(locationResult.deletedCount || 0),
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to delete all inventory",
      });
    }
  }

  // SERVICES & JOBS
  static async getServiceJobs(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { status, clientId } = req.query;
      const query: any = { org_id };
      if (status) query.status = status;
      if (clientId) query.clientId = clientId;

      const jobs = await StockServiceJob.find(query)
        .sort({ scheduledDate: 1 })
        .lean();
      return res.json({ success: true, data: jobs });
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message });
    }
  }

  static async createServiceJob(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const createdBy = req.user?.userId;
      if (!org_id || !createdBy)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { serviceId, clientId, scheduledDate, notes } = req.body;
      if (!serviceId || !scheduledDate)
        return res
          .status(400)
          .json({ success: false, message: "Service and date required" });

      const service = await StockProduct.findOne({ _id: serviceId, org_id });
      if (!service)
        return res
          .status(404)
          .json({ success: false, message: "Service not found" });

      let clientName = "";
      if (clientId) {
        const client = await StockClient.findOne({ _id: clientId, org_id });
        clientName = client?.name || "";
      }

      const job = await StockServiceJob.create({
        org_id,
        serviceId,
        serviceName: service.name,
        clientId,
        clientName,
        scheduledDate: new Date(scheduledDate),
        status: "pending",
        notes,
        isRecurring: !!service.isRecurring,
        intervalDays: service.intervalDays || 0,
        createdBy,
      });

      return res.status(201).json({ success: true, data: job });
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message });
    }
  }

  static async updateServiceJobStatus(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      const userId = req.user?.userId;
      if (!org_id || !userId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { jobId } = req.params;
      const { status, notes } = req.body;

      const job = await StockServiceJob.findOne({ _id: jobId, org_id });
      if (!job)
        return res
          .status(404)
          .json({ success: false, message: "Job not found" });

      job.status = status;
      if (status === "done") {
        job.completedDate = new Date();

        // If recurring, create next job
        if (job.isRecurring && job.intervalDays > 0) {
          const nextDate = new Date();
          nextDate.setDate(nextDate.getDate() + job.intervalDays);

          await StockServiceJob.create({
            org_id,
            serviceId: job.serviceId,
            serviceName: job.serviceName,
            clientId: job.clientId,
            clientName: job.clientName,
            scheduledDate: nextDate,
            status: "pending",
            notes: `Auto-recurring from completed job on ${new Date().toLocaleDateString()}`,
            isRecurring: true,
            intervalDays: job.intervalDays,
            createdBy: userId,
          });
        }
      }
      if (notes) job.notes = notes;

      await job.save();
      return res.json({ success: true, message: "Status updated" });
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message });
    }
  }

  // SERVICES MANAGEMENT
  static async createService(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const createdBy = req.user?.userId;
      if (!org_id || !createdBy)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({
          success: false,
          message: "Only admin/HR can create services",
        });
      }

      const {
        name,
        description,
        category,
        price,
        duration,
        isRecurring,
        intervalDays,
      } = req.body;
      if (!name || !price) {
        return res
          .status(400)
          .json({ success: false, message: "Name and price are required" });
      }

      const service = await StockProduct.create({
        org_id,
        name: String(name).trim(),
        description: description ? String(description).trim() : undefined,
        category: category ? String(category).trim() : undefined,
        startingPrice: Number(price),
        sellingPrice: Number(price),
        minAlertQuantity: 0,
        currentQuantity: 0,
        productType: "service",
        isRecurring: Boolean(isRecurring),
        intervalDays: Number(intervalDays || 0),
        createdBy,
      });

      return res.status(201).json({ success: true, data: service });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to create service",
      });
    }
  }

  static async getServices(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const services = await StockProduct.find({
        org_id,
        productType: "service",
        isActive: { $ne: false },
      })
        .sort({ createdAt: -1 })
        .lean();

      return res.status(200).json({ success: true, data: services });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch services",
      });
    }
  }

  static async getServiceById(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { serviceId } = req.params;
      const service = await StockProduct.findOne({
        _id: serviceId,
        org_id,
        productType: "service",
      }).lean();

      if (!service)
        return res
          .status(404)
          .json({ success: false, message: "Service not found" });
      return res.status(200).json({ success: true, data: service });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch service",
      });
    }
  }

  static async updateService(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({
          success: false,
          message: "Only admin/HR can update services",
        });
      }

      const { serviceId } = req.params;
      const {
        name,
        description,
        price,
        duration,
        isRecurring,
        intervalDays,
        status,
      } = req.body;

      const payload: any = {};
      if (name) payload.name = String(name).trim();
      if (price) payload.sellingPrice = Number(price);
      if (description) payload.description = String(description).trim();
      if (isRecurring !== undefined) payload.isRecurring = Boolean(isRecurring);
      if (intervalDays !== undefined)
        payload.intervalDays = Number(intervalDays);
      if (status) payload.isActive = status === "active";

      const service = await StockProduct.findOneAndUpdate(
        { _id: serviceId, org_id, productType: "service" },
        { $set: payload },
        { new: true },
      );

      if (!service)
        return res
          .status(404)
          .json({ success: false, message: "Service not found" });
      return res.status(200).json({ success: true, data: service });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to update service",
      });
    }
  }

  static async deleteService(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      if (!isAdminRole(req.user?.role)) {
        return res.status(403).json({
          success: false,
          message: "Only admin/HR can delete services",
        });
      }

      const { serviceId } = req.params;
      const service = await StockProduct.findOneAndUpdate(
        { _id: serviceId, org_id, productType: "service" },
        { $set: { isActive: false } },
        { new: true },
      );

      if (!service)
        return res
          .status(404)
          .json({ success: false, message: "Service not found" });
      return res
        .status(200)
        .json({ success: true, message: "Service deleted successfully" });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to delete service",
      });
    }
  }

  static async getServiceJobsByStatus(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { status } = req.params;
      const jobs = await StockServiceJob.find({ org_id, status })
        .sort({ scheduledDate: 1 })
        .lean();

      return res.status(200).json({ success: true, data: jobs });
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message });
    }
  }

  static async getServiceJobById(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const { jobId } = req.params;
      const job = await StockServiceJob.findOne({ _id: jobId, org_id }).lean();

      if (!job)
        return res
          .status(404)
          .json({ success: false, message: "Job not found" });
      return res.status(200).json({ success: true, data: job });
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message });
    }
  }

  static async deleteServiceJob(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      if (!isAdminRole(req.user?.role)) {
        return res
          .status(403)
          .json({ success: false, message: "Only admin/HR can delete jobs" });
      }

      const { jobId } = req.params;
      const result = await StockServiceJob.deleteOne({ _id: jobId, org_id });

      if (result.deletedCount === 0)
        return res
          .status(404)
          .json({ success: false, message: "Job not found" });
      return res
        .status(200)
        .json({ success: true, message: "Job deleted successfully" });
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message });
    }
  }

  // Helper to process product image to webp
  private static async processProductImage(
    file: Express.Multer.File,
  ): Promise<string> {
    const filename = `product-${Date.now()}-${Math.round(Math.random() * 1e9)}.webp`;
    const uploadDir = path.join(process.cwd(), "uploads/products");
    await fs.mkdir(uploadDir, { recursive: true });
    const uploadPath = path.join(uploadDir, filename);

    await sharp(file.buffer).webp({ quality: 80 }).toFile(uploadPath);

    return `/uploads/products/${filename}`;
  }

  // Manufacturers (Importation)
  static async createManufacturer(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      const createdBy = req.user?.userId;
      if (!org_id || !createdBy)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const {
        type,
        companyName,
        countryOrLocation,
        contactPerson,
        contactPhone,
        comments,
      } = req.body;
      if (!type || !companyName)
        return res.status(400).json({
          success: false,
          message: "Type and company name are required",
        });

      const manufacturer = await StockManufacturer.create({
        org_id,
        type,
        companyName: String(companyName).trim(),
        countryOrLocation: countryOrLocation
          ? String(countryOrLocation).trim()
          : undefined,
        contactPerson: contactPerson ? String(contactPerson).trim() : undefined,
        contactPhone: contactPhone ? String(contactPhone).trim() : undefined,
        comments: comments ? String(comments).trim() : undefined,
        createdBy,
      });

      return res.status(201).json({ success: true, data: manufacturer });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to create manufacturer",
      });
    }
  }

  static async getManufacturers(req: AuthenticatedRequest, res: Response) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const manufacturers = await StockManufacturer.find({ org_id })
        .sort({ createdAt: -1 })
        .lean();
      return res.status(200).json({ success: true, data: manufacturers });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch manufacturers",
      });
    }
  }

  static async getServicesAnalyticsSummary(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const jobs = await StockServiceJob.find({ org_id }).lean();

      const summary = {
        totalJobs: jobs.length,
        pending: jobs.filter((j) => j.status === "pending").length,
        inProgress: jobs.filter((j) => j.status === "in-progress").length,
        completed: jobs.filter((j) => j.status === "done").length,
        cancelled: jobs.filter((j) => j.status === "cancelled").length,
        overdue: jobs.filter(
          (j) =>
            j.status !== "done" &&
            j.status !== "cancelled" &&
            new Date(j.scheduledDate) < new Date(),
        ).length,
      };

      const byStatus = {
        pending: jobs.filter((j) => j.status === "pending"),
        inProgress: jobs.filter((j) => j.status === "in-progress"),
        completed: jobs.filter((j) => j.status === "done"),
      };

      return res
        .status(200)
        .json({ success: true, data: { summary, byStatus } });
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message });
    }
  }

  static async getServicesAnalyticsByCategory(
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const org_id = req.user?.org_id;
      if (!org_id)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });

      const services = await StockProduct.find({
        org_id,
        productType: "service",
      }).lean();
      const jobs = await StockServiceJob.find({ org_id }).lean();

      const byCategory = new Map();
      services.forEach((s) => {
        byCategory.set(String(s.category), {
          category: s.category,
          totalServices: 0,
          totalJobs: 0,
          completedJobs: 0,
          pendingJobs: 0,
        });
      });

      services.forEach((s) => {
        const cat = byCategory.get(String(s.category));
        if (cat) cat.totalServices += 1;
      });

      jobs.forEach((j) => {
        const service = services.find((s) => s._id.toString() === j.serviceId);
        if (service && byCategory.has(String(service.category))) {
          const cat = byCategory.get(String(service.category));
          cat.totalJobs += 1;
          if (j.status === "done") cat.completedJobs += 1;
          if (j.status === "pending") cat.pendingJobs += 1;
        }
      });

      const data = Array.from(byCategory.values()).sort(
        (a, b) => b.totalJobs - a.totalJobs,
      );
      return res.status(200).json({ success: true, data });
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error.message });
    }
  }
}
