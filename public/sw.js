const CACHE = "field-app-v4"

self.addEventListener("install", (event) => {
  self.skipWaiting()
  event.waitUntil(
    caches.open(CACHE).then((cache) =>
      cache
        .addAll([
          "/pwa-icon-192.png",
          "/pwa-icon-512.png",
          "/pwa-icon-maskable-512.png",
          "/apple-touch-icon.png",
        ])
        .catch(() => undefined),
    ),
  )
})

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)))),
  )
  self.clients.claim()
})

self.addEventListener("fetch", (event) => {
  const request = event.request
  if (request.method !== "GET") return

  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (request.mode === "navigate") return
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/auth/")) return
  if (url.pathname === "/sw.js" || url.pathname.endsWith(".webmanifest")) return

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone()
          caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {})
        }
        return response
      })
      .catch(() => caches.match(request)),
  )
})

self.addEventListener("push", (event) => {
  let payload = { title: "Elevate", body: "You have a new update", url: "/engineer", tag: "elevate" }
  try {
    if (event.data) payload = { ...payload, ...event.data.json() }
  } catch {
    const text = event.data ? event.data.text() : ""
    if (text) payload.body = text
  }
  event.waitUntil(
    self.registration.showNotification(payload.title || "Elevate", {
      body: payload.body || "",
      icon: "/pwa-icon-192.png",
      badge: "/pwa-icon-192.png",
      data: { url: payload.url || "/engineer" },
      tag: payload.tag || "elevate",
      renotify: true,
    }),
  )
})

self.addEventListener("notificationclick", (event) => {
  event.notification.close()
  const target = event.notification.data?.url || "/engineer"
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      const existing = windows.find((client) => "focus" in client)
      if (existing) {
        existing.focus()
        if ("navigate" in existing && target) return existing.navigate(target)
        return existing
      }
      return self.clients.openWindow(target)
    }),
  )
})
