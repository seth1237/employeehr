import type { Request } from "express"
import { Company } from "../models/Company"

const PLATFORM_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "elevatehub.co.ke",
  "www.elevatehub.co.ke",
  "hr.codewithseth.co.ke",
  "backend.codewithseth.co.ke",
  "employeehr-zeta.vercel.app",
  "tarumed.vercel.app",
  "www.tarumed.vercel.app",
  "tarumed.co.ke",
  "www.tarumed.co.ke",
])

const STATIC_ORIGINS = [
  "http://localhost:3000",
  "http://localhost:3001",
  "http://localhost:3002",
  "https://www.elevatehub.co.ke",
  "https://elevatehub.co.ke",
  "https://hr.codewithseth.co.ke",
  "https://tarumed.vercel.app",
  "https://www.tarumed.vercel.app",
  "https://tarumed.co.ke",
  "https://www.tarumed.co.ke",
  "https://employeehr-zeta.vercel.app",
]

const API_HOSTS = new Set(["backend.codewithseth.co.ke"])
const COMPANY_ORIGIN_CACHE_MS = 60_000

let companyOrigins = new Set<string>()
let companyOriginsAt = 0

export function hostnameOf(value?: string | null): string {
  const raw = String(value || "").trim().toLowerCase()
  if (!raw) return ""
  try {
    const withProto = raw.includes("://") ? raw : `https://${raw}`
    return new URL(withProto).hostname.replace(/\.$/, "")
  } catch {
    return raw.replace(/^https?:\/\//, "").split("/")[0].split(":")[0]
  }
}

export function originOfHost(hostname: string, proto = "https"): string {
  const host = hostnameOf(hostname)
  if (!host) return ""
  if (host === "localhost" || host === "127.0.0.1") {
    return `http://${host}:3000`
  }
  return `${proto}://${host}`
}

export function isPlatformHost(host?: string | null): boolean {
  const value = hostnameOf(host)
  if (!value) return false
  if (PLATFORM_HOSTS.has(value)) return true
  if (value.endsWith(".elevatehub.co.ke")) return true
  if (value.endsWith(".vercel.app")) return true
  return false
}

function isApiHost(host?: string | null): boolean {
  const value = hostnameOf(host)
  if (!value) return false
  if (API_HOSTS.has(value)) return true
  return value.startsWith("backend.") && value.endsWith(".codewithseth.co.ke")
}

export function normalizeCustomDomain(value?: string | null): string {
  const host = hostnameOf(value)
  if (!host || isPlatformHost(host) || isApiHost(host)) return ""
  return host
}

export function fallbackAppOrigin(): string {
  const env = String(process.env.FRONTEND_URL || "")
    .trim()
    .replace(/\/$/, "")
  if (env) return env
  return "https://www.elevatehub.co.ke"
}

export function corsOriginsFromEnv(): string[] {
  return String(process.env.CORS_ORIGINS || "")
    .split(",")
    .map((value) => value.trim().replace(/\/$/, ""))
    .filter(Boolean)
}

function hostVariants(host: string): string[] {
  const hostname = hostnameOf(host)
  if (!hostname) return []
  if (hostname.startsWith("www.")) {
    return [hostname, hostname.slice(4)]
  }
  return [hostname, `www.${hostname}`]
}

export function refreshCompanyOriginCache() {
  companyOriginsAt = 0
}

async function loadCompanyOrigins(): Promise<Set<string>> {
  if (Date.now() - companyOriginsAt < COMPANY_ORIGIN_CACHE_MS) {
    return companyOrigins
  }
  try {
    const rows = await Company.find({
      customDomain: { $exists: true, $nin: [null, ""] },
    })
      .select("customDomain")
      .lean()
    const next = new Set<string>()
    for (const row of rows) {
      for (const host of hostVariants(String((row as { customDomain?: string }).customDomain || ""))) {
        next.add(`https://${host}`)
        next.add(`http://${host}`)
      }
    }
    companyOrigins = next
    companyOriginsAt = Date.now()
  } catch {
    // Database may not be ready during boot.
  }
  return companyOrigins
}

function originMatchesList(origin: string, list: Iterable<string>): boolean {
  const trimmed = origin.replace(/\/$/, "")
  const host = hostnameOf(trimmed)
  for (const item of list) {
    const allowed = String(item || "").replace(/\/$/, "")
    if (!allowed) continue
    if (allowed === trimmed) return true
    if (hostnameOf(allowed) === host) return true
  }
  return false
}

export async function isAllowedOrigin(origin?: string | null): Promise<boolean> {
  if (!origin) return true
  if (process.env.NODE_ENV !== "production") return true
  const trimmed = origin.replace(/\/$/, "")
  if (STATIC_ORIGINS.includes(trimmed)) return true
  try {
    const host = new URL(trimmed).hostname.toLowerCase()
    if (host.endsWith(".vercel.app")) return true
    if (isPlatformHost(host)) return true
  } catch {
    return false
  }
  if (originMatchesList(trimmed, corsOriginsFromEnv())) return true
  const company = await loadCompanyOrigins()
  return originMatchesList(trimmed, company)
}

export function requestFrontendHost(req?: Pick<Request, "get" | "headers" | "protocol"> | null): string {
  if (!req) return ""
  const origin = hostnameOf(req.get?.("origin") || "")
  if (origin && !isApiHost(origin)) return origin
  const referer = hostnameOf(req.get?.("referer") || "")
  if (referer && !isApiHost(referer)) return referer
  const forwarded = hostnameOf(String(req.headers?.["x-forwarded-host"] || "").split(",")[0])
  if (forwarded && !isApiHost(forwarded)) return forwarded
  const host = hostnameOf(req.get?.("host") || "")
  if (host && !isApiHost(host)) return host
  return ""
}

function requestProto(req?: Pick<Request, "get" | "headers" | "protocol"> | null): string {
  const forwarded = String(req?.headers?.["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim()
    .toLowerCase()
  if (forwarded === "http" || forwarded === "https") return forwarded
  const origin = String(req?.get?.("origin") || "")
  if (origin.startsWith("http://")) return "http"
  return "https"
}

export function publicAppOrigin(req?: Pick<Request, "get" | "headers" | "protocol"> | null): string {
  const originHeader = String(req?.get?.("origin") || "").trim().replace(/\/$/, "")
  if (/^https?:\/\//i.test(originHeader) && !isApiHost(originHeader)) {
    return originHeader
  }
  const referer = String(req?.get?.("referer") || "").trim()
  if (referer) {
    try {
      const url = new URL(referer)
      if (!isApiHost(url.hostname)) {
        return `${url.protocol}//${url.host}`.replace(/\/$/, "")
      }
    } catch {
      // ignore invalid referer
    }
  }
  const host = requestFrontendHost(req)
  if (host) return originOfHost(host, requestProto(req))
  return fallbackAppOrigin()
}

export function companyAppOrigin(
  req?: Pick<Request, "get" | "headers" | "protocol"> | null,
  company?: { customDomain?: string | null } | null,
): string {
  const fromRequest = req ? publicAppOrigin(req) : ""
  const requestHost = hostnameOf(fromRequest)
  if (requestHost && !isPlatformHost(requestHost) && !isApiHost(requestHost)) {
    return fromRequest
  }
  const custom = hostnameOf(company?.customDomain)
  if (custom) return originOfHost(custom)
  if (fromRequest) return fromRequest
  return fallbackAppOrigin()
}

export function companyIconUrl(
  company?: { logo?: string | null; customDomain?: string | null } | null,
  req?: Pick<Request, "get" | "headers" | "protocol"> | null,
): string {
  const logo = String(company?.logo || "")
  if (/^https?:\/\//i.test(logo)) return logo
  const origin = companyAppOrigin(req, company)
  if (logo) {
    if (logo.startsWith("/uploads/")) return `${origin}${logo}`
    if (logo.startsWith("/")) return `${origin}${logo}`
    return `${origin}/uploads/logos/${logo}`
  }
  return `${origin}/icon.svg`
}

export async function findCompanyByHost(host: string) {
  const hostname = hostnameOf(host)
  if (!hostname || isPlatformHost(hostname) || isApiHost(hostname)) return null
  return Company.findOne({ customDomain: { $in: hostVariants(hostname) } })
    .select("_id name slug logo primaryColor customDomain")
    .lean()
}

export async function findCompanyByRequestHost(
  req?: Pick<Request, "get" | "headers" | "protocol"> | null,
) {
  return findCompanyByHost(requestFrontendHost(req))
}
