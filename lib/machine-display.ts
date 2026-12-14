import API_URL from "@/lib/apiBase"

/** Import leftovers that should not show as machine notes. */
const LEGACY_NOTE_PATTERNS = [
  /^original name:\s*/i,
  /^other locations:\s*/i,
  /^emails:\s*/i,
  /^legacy names:\s*/i,
  /^manufacturer was inferred$/i,
]

export function stripLegacyNotes(notes?: string | null) {
  const raw = String(notes || "").trim()
  if (!raw) return ""
  const cleaned = raw
    .split(/\s*\|\s*/)
    .map((part) => part.trim())
    .filter(Boolean)
    .filter((part) => !LEGACY_NOTE_PATTERNS.some((pattern) => pattern.test(part)))
    .join(" | ")
  return cleaned
}

export function resolveUploadUrl(url?: string | null) {
  const raw = String(url || "").trim()
  if (!raw) return ""
  if (/^https?:\/\//i.test(raw) || raw.startsWith("blob:") || raw.startsWith("data:")) {
    return raw
  }
  return `${API_URL}${raw.startsWith("/") ? raw : `/${raw}`}`
}

export type MachineDisplayFields = {
  productName?: string
  serialNumber?: string
  manufacturer?: string
  model?: string
  ownershipPlan?: "sold" | "placement" | "piloting" | string
  warrantyUntil?: string | Date | null
  nextServiceDate?: string | Date | null
  installationDate?: string | Date | null
  installationLocation?: string
  installedBy?: string
  status?: string
  serviceContractUrl?: string
  serviceContractName?: string
  serviceContractStartDate?: string | Date | null
  serviceContractEndDate?: string | Date | null
  client?: {
    name?: string
    number?: string
    location?: string
    contactPerson?: string
  }
}

export function isCompanyOwnedPlan(plan?: string | null) {
  return plan === "placement" || plan === "piloting"
}

export function ownershipPlanLabel(plan?: string | null) {
  if (plan === "placement") return "Placement"
  if (plan === "piloting") return "Piloting"
  return "Sold"
}

export function companyOwnedSurfaceClass(plan?: string | null) {
  if (!isCompanyOwnedPlan(plan)) return ""
  return "bg-gradient-to-r from-emerald-50 via-teal-50 to-emerald-100/80 border-emerald-200"
}

export function serviceContractPeriodLine(machine?: MachineDisplayFields | null) {
  if (!machine) return ""
  const start = formatDate(machine.serviceContractStartDate)
  const end = formatDate(machine.serviceContractEndDate)
  if (start && end) return `Contract ${start} – ${end}`
  if (start) return `Contract from ${start}`
  if (end) return `Contract until ${end}`
  return ""
}

function formatDate(value?: string | Date | null) {
  if (!value) return ""
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ""
  return date.toLocaleDateString()
}

/** Compact “Manufacturer · Model · SN …” line for cards and headers. */
export function machineMetaLine(machine?: MachineDisplayFields | null) {
  if (!machine) return ""
  return [
    machine.manufacturer,
    machine.model ? `Model ${machine.model}` : "",
    machine.serialNumber ? `SN ${machine.serialNumber}` : "",
    machine.installationLocation || machine.client?.location || "",
  ]
    .filter(Boolean)
    .join(" · ")
}

export function machineCoverageLine(machine?: MachineDisplayFields | null) {
  if (!machine) return ""
  const warranty = formatDate(machine.warrantyUntil)
  const nextService = formatDate(machine.nextServiceDate)
  return [
    warranty ? `Warranty until ${warranty}` : "",
    nextService ? `Next service ${nextService}` : "",
    machine.installationDate
      ? `Installed ${formatDate(machine.installationDate)}`
      : "",
  ]
    .filter(Boolean)
    .join(" · ")
}
