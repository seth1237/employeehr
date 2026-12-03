// Resolves the API host at request time (local vs deployed).
// Usage: import { API_URL, getApiUrl } from '@/lib/apiBase'

const DEFAULT_LOCAL = "http://localhost:5010"
const DEFAULT_PROD = "https://backend.codewithseth.co.ke"
const KNOWN_FRONTEND_HOSTS = new Set([
  "elevatehub.co.ke",
  "www.elevatehub.co.ke",
  "hr.codewithseth.co.ke",
  "employeehr-zeta.vercel.app",
])

function normalizeUrl(value?: string) {
  return String(value || "").trim().replace(/\/$/, "")
}

function isKnownFrontendHost(host?: string) {
  const value = String(host || "").toLowerCase()
  if (!value) return false
  return KNOWN_FRONTEND_HOSTS.has(value) || value.endsWith(".elevatehub.co.ke")
}

function isLocalHost(host?: string) {
  return host === "localhost" || host === "127.0.0.1"
}

function isUsableApiUrl(value: string, appHost?: string) {
  if (!value) return false
  try {
    const url = new URL(value)
    const host = url.hostname
    if (isKnownFrontendHost(host)) return false
    if (isLocalHost(host) && !isLocalHost(appHost)) return false
    if (appHost && host === appHost && !isLocalHost(host)) {
      return url.protocol === "http:" || url.protocol === "https:"
    }
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}

export function getApiUrl() {
  const envUrl = normalizeUrl(process.env.NEXT_PUBLIC_API_URL)

  if (typeof window !== "undefined") {
    const appHost = window.location.hostname
    if (isLocalHost(appHost)) {
      return isUsableApiUrl(envUrl, appHost) ? envUrl : DEFAULT_LOCAL
    }
    // Any hosted frontend (ElevateHub or a client domain) talks to the shared API
    // unless NEXT_PUBLIC_API_URL points at a real API host.
    if (isUsableApiUrl(envUrl, appHost)) return envUrl
    return DEFAULT_PROD
  }

  const onVercel = Boolean(process.env.VERCEL)
  if (onVercel || process.env.NODE_ENV === "production") {
    if (isUsableApiUrl(envUrl)) return envUrl
    return DEFAULT_PROD
  }

  if (isUsableApiUrl(envUrl)) return envUrl
  return DEFAULT_LOCAL
}

export function rewriteApiUrl(input: string) {
  if (!input) return getApiUrl()
  if (input.startsWith("/api")) return `${getApiUrl()}${input}`
  try {
    const url = new URL(input)
    const appHost = typeof window !== "undefined" ? window.location.hostname : ""
    const shouldRewrite =
      isKnownFrontendHost(url.hostname) ||
      (Boolean(appHost) && url.hostname === appHost && !isLocalHost(appHost)) ||
      (isLocalHost(url.hostname) && !isLocalHost(appHost))
    if (shouldRewrite) {
      return `${getApiUrl()}${url.pathname}${url.search}`
    }
  } catch {
    return input
  }
  return input
}

// String-like handle so `${API_URL}/api/...` resolves at call time, not import time.
export const API_URL = {
  toString: getApiUrl,
  valueOf: getApiUrl,
  [Symbol.toPrimitive]: getApiUrl,
} as unknown as string

export default API_URL
