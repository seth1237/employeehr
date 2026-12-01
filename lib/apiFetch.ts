import { rewriteApiUrl } from "@/lib/apiBase"

export function withNoStoreHeaders(headers?: HeadersInit): Record<string, string> {
  return {
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
    ...(headers as Record<string, string>),
  }
}

function withCacheBust(input: RequestInfo) {
  if (typeof input !== "string") return input
  const joiner = input.includes("?") ? "&" : "?"
  return `${input}${joiner}_=${Date.now()}`
}

function splitUrl(url: string): { path: string; query: string } {
  try {
    const parsed = url.startsWith("http")
      ? new URL(url)
      : new URL(url, "http://local.invalid")
    return {
      path: parsed.pathname.replace(/\/$/, "") || "/",
      query: parsed.search.replace(/^\?/, ""),
    }
  } catch {
    const cut = url.indexOf("?")
    const rawPath = cut >= 0 ? url.slice(0, cut) : url
    return {
      path: rawPath.replace(/[?#].*$/, "").replace(/\/$/, "") || "/",
      query: cut >= 0 ? url.slice(cut + 1) : "",
    }
  }
}

/** Stable catalogue GETs that can reuse HTTP + memory cache for 30–60s. */
export function isCatalogueGet(input: RequestInfo, method?: string): boolean {
  if (String(method || "GET").toUpperCase() !== "GET") return false
  if (typeof input !== "string") return false
  const { path, query } = splitUrl(input)
  if (path.endsWith("/api/company/branding")) return true
  if (path.endsWith("/api/branches")) return true
  if (path.endsWith("/api/stock/categories")) return true
  if (path.endsWith("/api/stock/manufacturers")) return true
  if (path.endsWith("/api/stock/products")) {
    const params = new URLSearchParams(query)
    return (
      params.get("lite") === "1" ||
      Boolean(params.get("q") || params.get("search"))
    )
  }
  return false
}

const reloadPaths = new Set<string>()

export function invalidateCatalogueHttpCache(
  kind: "branding" | "branches" | "products" | "categories" | "manufacturers",
) {
  if (kind === "branding") reloadPaths.add("/api/company/branding")
  if (kind === "branches") reloadPaths.add("/api/branches")
  if (kind === "products") reloadPaths.add("/api/stock/products")
  if (kind === "categories") reloadPaths.add("/api/stock/categories")
  if (kind === "manufacturers") reloadPaths.add("/api/stock/manufacturers")
}

function consumeCatalogueReload(url: string): boolean {
  const { path } = splitUrl(url)
  for (const marker of [...reloadPaths]) {
    if (path.endsWith(marker)) {
      reloadPaths.delete(marker)
      return true
    }
  }
  return false
}

export async function fetchCached(
  input: RequestInfo,
  init?: RequestInit,
): Promise<Response> {
  const url = typeof input === "string" ? rewriteApiUrl(input) : input
  const cache: RequestCache =
    init?.cache === "reload" ||
    (typeof url === "string" && consumeCatalogueReload(url))
      ? "reload"
      : "default"

  let response = await fetch(url, {
    ...init,
    cache,
    headers: init?.headers,
  })

  // CORS 304 can arrive with an empty body. Reload the stored response
  // without a `_=` bust so the catalogue URL stays cacheable.
  if (response.status === 304) {
    response = await fetch(url, {
      ...init,
      cache: "reload",
      headers: init?.headers,
    })
  }

  return response
}

export async function fetchNoStore(
  input: RequestInfo,
  init?: RequestInit,
): Promise<Response> {
  const method = String(init?.method || "GET").toUpperCase()
  let url = typeof input === "string" ? rewriteApiUrl(input) : input
  if (method === "GET" && typeof url === "string") {
    url = withCacheBust(url)
  }
  const headers = withNoStoreHeaders(init?.headers)

  let response = await fetch(url, {
    ...init,
    cache: "no-store",
    headers,
  })

  if (response.status === 304) {
    response = await fetch(withCacheBust(url), {
      ...init,
      cache: "reload",
      headers,
    })
  }

  return response
}

export async function fetchMaybeCached(
  input: RequestInfo,
  init?: RequestInit,
): Promise<Response> {
  const method = String(init?.method || "GET").toUpperCase()
  if (isCatalogueGet(input, method)) {
    return fetchCached(input, init)
  }
  return fetchNoStore(input, init)
}

export async function readResponseText(response: Response) {
  try {
    return await response.text()
  } catch {
    return ""
  }
}
