"use client"

import { memo, useCallback, useEffect, useMemo, useState } from "react"
import { FileDown, Loader2, Plus, Search, Trash2, Users } from "lucide-react"
import { fetchJson } from "@/lib/fetchUtils"
import { fetchStockCheckProducts, type StockCheckProduct } from "@/lib/stock-check-products"
import { downloadStockCheckSheetPdf } from "@/lib/stock-check-pdf"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"

interface PersonRef {
  _id: string
  firstName?: string
  lastName?: string
  email?: string
  phone?: string
  position?: string
  department?: string
  employee_id?: string
  status?: string
}

export interface StockCheckSheetSource {
  _id: string
  stockCheckNumber: string
  warehouse: { _id: string; name: string }
  checkType: string
  status: string
  createdAt: string
  notes?: string
  categories?: string[]
  team?: Array<{ userId: string; role: string; user?: PersonRef | null }>
  selectedProductIds?: string[]
}

interface TeamMember {
  userId: string
  role: string
}

const ROLES: Array<{ value: string; label: string; hint: string }> = [
  { value: "supervisor", label: "Supervisor", hint: "Oversees the count and signs off" },
  { value: "counter", label: "Counter", hint: "Physically counts the stock" },
  { value: "checker", label: "Checker", hint: "Re-checks the counter's figures" },
  { value: "recorder", label: "Recorder", hint: "Writes the figures on the sheet" },
  { value: "witness", label: "Witness", hint: "Observes the count" },
]

const ROLE_LABEL = Object.fromEntries(ROLES.map((role) => [role.value, role.label])) as Record<string, string>

function personName(person?: PersonRef | null) {
  if (!person) return "Unknown user"
  return [person.firstName, person.lastName].filter(Boolean).join(" ") || person.email || "Unknown user"
}

function SheetPanel({
  stockCheck,
  onChanged,
}: {
  stockCheck: StockCheckSheetSource
  onChanged: () => void
}) {
  const locked = stockCheck.status === "closed"
  const [users, setUsers] = useState<PersonRef[]>([])
  const [products, setProducts] = useState<StockCheckProduct[]>([])
  const [loadingPeople, setLoadingPeople] = useState(true)
  const [loadingProducts, setLoadingProducts] = useState(true)
  const [productError, setProductError] = useState<string | null>(null)

  const [team, setTeam] = useState<TeamMember[]>(() =>
    (stockCheck.team || []).map((member) => ({ userId: String(member.userId), role: member.role || "counter" })),
  )
  const [selected, setSelected] = useState<Set<string>>(() => new Set(stockCheck.selectedProductIds || []))
  const [newUserId, setNewUserId] = useState("")
  const [newRole, setNewRole] = useState("counter")
  const [search, setSearch] = useState("")
  const [includeRecordedCounts, setIncludeRecordedCounts] = useState(false)
  const [saving, setSaving] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null)

  const categoryKey = (stockCheck.categories || []).join(",")

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      setLoadingPeople(true)
      const result = await fetchJson("/api/users")
      if (cancelled) return
      const list: PersonRef[] = result.response.ok ? result.data?.data || [] : []
      setUsers(list.filter((user) => !user.status || user.status === "active" || user.status === "probation"))
      setLoadingPeople(false)
    })()
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      setLoadingProducts(true)
      setProductError(null)
      const { products: rows, error } = await fetchStockCheckProducts({
        warehouseId: stockCheck.warehouse._id,
        categoryIds: categoryKey ? categoryKey.split(",") : undefined,
      })
      if (cancelled) return
      setProducts(rows)
      setProductError(error)
      setLoadingProducts(false)
    })()
    return () => {
      cancelled = true
    }
  }, [stockCheck.warehouse._id, categoryKey])

  // Names for the people on the team: prefer what the server already resolved.
  const peopleById = useMemo(() => {
    const map = new Map<string, PersonRef>()
    users.forEach((user) => map.set(String(user._id), user))
    ;(stockCheck.team || []).forEach((member) => {
      if (member.user) map.set(String(member.userId), member.user)
    })
    return map
  }, [users, stockCheck.team])

  const availableUsers = useMemo(() => {
    const onTeam = new Set(team.map((member) => member.userId))
    return users.filter((user) => !onTeam.has(String(user._id)))
  }, [users, team])

  const filteredProducts = useMemo(() => {
    const query = search.trim().toLowerCase()
    if (!query) return products
    return products.filter(
      (product) =>
        product.name.toLowerCase().includes(query) ||
        (product.sku || "").toLowerCase().includes(query) ||
        (product.batchNumber || "").toLowerCase().includes(query) ||
        (product.categoryDetails?.name || "").toLowerCase().includes(query),
    )
  }, [products, search])

  const VISIBLE_LIMIT = 150
  const visibleProducts = filteredProducts.slice(0, VISIBLE_LIMIT)

  const addMember = useCallback(() => {
    if (!newUserId) return
    setTeam((prev) => (prev.some((m) => m.userId === newUserId) ? prev : [...prev, { userId: newUserId, role: newRole }]))
    setNewUserId("")
  }, [newUserId, newRole])

  const setMemberRole = useCallback((userId: string, role: string) => {
    setTeam((prev) => prev.map((member) => (member.userId === userId ? { ...member, role } : member)))
  }, [])

  const removeMember = useCallback((userId: string) => {
    setTeam((prev) => prev.filter((member) => member.userId !== userId))
  }, [])

  const toggleProduct = useCallback((productId: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(productId)) next.delete(productId)
      else next.add(productId)
      return next
    })
  }, [])

  const selectFiltered = () => {
    setSelected((prev) => {
      const next = new Set(prev)
      filteredProducts.forEach((product) => next.add(product._id))
      return next
    })
  }

  const clearSelection = () => setSelected(new Set())

  const persist = async (): Promise<boolean> => {
    const result = await fetchJson(`/api/stock/stock-checks/${stockCheck._id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ team, selectedProductIds: Array.from(selected) }),
    })
    if (!result.response.ok) {
      setMessage({ tone: "error", text: result.errorMessage || "Could not save changes" })
      return false
    }
    return true
  }

  const save = async () => {
    setSaving(true)
    setMessage(null)
    try {
      if (await persist()) {
        setMessage({ tone: "ok", text: "Team and products saved" })
        onChanged()
      }
    } finally {
      setSaving(false)
    }
  }

  const generate = async () => {
    setMessage(null)
    const sheetProducts = selected.size ? products.filter((product) => selected.has(product._id)) : products
    if (sheetProducts.length === 0) {
      setMessage({ tone: "error", text: "There are no products to put on the sheet." })
      return
    }

    setGenerating(true)
    try {
      if (!locked) {
        const saved = await persist()
        if (!saved) return
        onChanged()
      }

      const counts = new Map<string, number | null>()
      if (includeRecordedCounts) {
        const fresh = await fetchJson(`/api/stock/stock-checks/${stockCheck._id}`)
        const items: any[] = fresh.response.ok ? fresh.data?.data?.countedItems || [] : []
        items.forEach((item) => {
          counts.set(String(item.productId), item.countedQuantity != null ? Number(item.countedQuantity) : null)
        })
      }

      await downloadStockCheckSheetPdf({
        stockCheckNumber: stockCheck.stockCheckNumber,
        warehouse: stockCheck.warehouse?.name || "",
        checkType: stockCheck.checkType,
        status: stockCheck.status,
        createdAt: stockCheck.createdAt,
        notes: stockCheck.notes,
        includeRecordedCounts,
        team: team.map((member) => {
          const person = peopleById.get(member.userId)
          return {
            name: personName(person),
            role: member.role,
            position: person?.position,
            department: person?.department,
            employeeId: person?.employee_id,
            phone: person?.phone,
            email: person?.email,
          }
        }),
        products: sheetProducts.map((product) => ({
          name: product.name,
          sku: product.sku,
          category: product.categoryDetails?.name,
          batchNumber: product.batchNumber,
          expiryDate: product.expiryEnabled ? product.expiryDate : null,
          quantity: product.warehouseQuantity,
          counted: counts.get(product._id) ?? null,
        })),
      })
    } catch (error: any) {
      setMessage({ tone: "error", text: error?.message || "Could not generate the PDF" })
    } finally {
      setGenerating(false)
    }
  }

  const sheetCount = selected.size || products.length

  return (
    <div className="grid gap-5">
      <Card className="shadow-sm">
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <Users className="size-4" />
            Team and roles
          </CardTitle>
          <CardDescription>
            Choose who is conducting this stock check and what each person does. They are listed at the top of the
            count sheet and sign at the bottom.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          {team.length === 0 ? (
            <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
              No one assigned yet. Add people below.
            </p>
          ) : (
            <ul className="grid gap-2">
              {team.map((member) => {
                const person = peopleById.get(member.userId)
                const sub = [person?.position, person?.employee_id].filter(Boolean).join(" · ")
                return (
                  <li
                    key={member.userId}
                    className="grid gap-2 rounded-lg border p-3 sm:grid-cols-[minmax(0,1fr)_180px_auto] sm:items-center"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">{loadingPeople && !person ? "Loading…" : personName(person)}</p>
                      {sub ? <p className="truncate text-xs text-muted-foreground">{sub}</p> : null}
                    </div>
                    <Select
                      value={member.role}
                      onValueChange={(value) => setMemberRole(member.userId, value)}
                      disabled={locked}
                    >
                      <SelectTrigger className="w-full" aria-label="Role">
                        <SelectValue placeholder="Role" />
                      </SelectTrigger>
                      <SelectContent>
                        {ROLES.map((role) => (
                          <SelectItem key={role.value} value={role.value}>
                            {role.label}
                          </SelectItem>
                        ))}
                        {!ROLE_LABEL[member.role] ? (
                          <SelectItem value={member.role}>{member.role}</SelectItem>
                        ) : null}
                      </SelectContent>
                    </Select>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      onClick={() => removeMember(member.userId)}
                      disabled={locked}
                      aria-label="Remove from team"
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </li>
                )
              })}
            </ul>
          )}

          {!locked && (
            <div className="grid gap-2 rounded-lg bg-muted/40 p-3 sm:grid-cols-[minmax(0,1fr)_180px_auto] sm:items-end">
              <div className="grid gap-1.5">
                <Label>Person</Label>
                <Select value={newUserId} onValueChange={setNewUserId}>
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder={loadingPeople ? "Loading people…" : "Select an employee"} />
                  </SelectTrigger>
                  <SelectContent>
                    {availableUsers.map((user) => (
                      <SelectItem key={user._id} value={String(user._id)}>
                        {personName(user)}
                        {user.position ? ` · ${user.position}` : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid gap-1.5">
                <Label>Role</Label>
                <Select value={newRole} onValueChange={setNewRole}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {ROLES.map((role) => (
                      <SelectItem key={role.value} value={role.value}>
                        {role.label} — {role.hint}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <Button type="button" variant="secondary" onClick={addMember} disabled={!newUserId}>
                <Plus className="mr-1.5 size-4" />
                Add
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      <Card className="shadow-sm">
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Products to count</CardTitle>
          <CardDescription>
            Tick the products for this count. If you tick none, every product in this check&apos;s scope is used.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search by name, SKU, batch or category"
                className="pl-9"
              />
            </div>
            <div className="flex gap-2">
              <Button type="button" variant="outline" size="sm" onClick={selectFiltered} disabled={locked || !filteredProducts.length}>
                Select {search.trim() ? "results" : "all"}
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={clearSelection} disabled={locked || selected.size === 0}>
                Clear
              </Button>
            </div>
          </div>

          <p className="text-xs text-muted-foreground">
            {loadingProducts
              ? "Loading products…"
              : `${selected.size} selected · ${products.length} product${products.length === 1 ? "" : "s"} in scope`}
          </p>

          {productError ? <p className="text-sm text-rose-600">{productError}</p> : null}

          <div className="max-h-[380px] overflow-y-auto rounded-lg border">
            {loadingProducts ? (
              <p className="p-4 text-sm text-muted-foreground">Loading products…</p>
            ) : visibleProducts.length === 0 ? (
              <p className="p-4 text-sm text-muted-foreground">No products match.</p>
            ) : (
              <ul className="divide-y">
                {visibleProducts.map((product) => (
                  <ProductRow
                    key={product._id}
                    product={product}
                    checked={selected.has(product._id)}
                    disabled={locked}
                    onToggle={toggleProduct}
                  />
                ))}
              </ul>
            )}
          </div>
          {filteredProducts.length > VISIBLE_LIMIT ? (
            <p className="text-xs text-muted-foreground">
              Showing the first {VISIBLE_LIMIT} of {filteredProducts.length}. Use search or &quot;Select all&quot; to reach the rest.
            </p>
          ) : null}
        </CardContent>
      </Card>

      <Card className="shadow-sm">
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Count sheet</CardTitle>
          <CardDescription>
            A PDF with the team at the top, then each product&apos;s name, batch number, expiry, quantity and a count
            column, and a sign-off for every team member at the bottom.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3">
          <div className="flex items-center gap-2">
            <Checkbox
              id="include-recorded-counts"
              checked={includeRecordedCounts}
              onCheckedChange={(value) => setIncludeRecordedCounts(value === true)}
            />
            <Label htmlFor="include-recorded-counts" className="cursor-pointer font-normal">
              Print counts already recorded (leave the Count column blank otherwise)
            </Label>
          </div>

          {message ? (
            <p className={`text-sm ${message.tone === "ok" ? "text-emerald-600" : "text-rose-600"}`}>{message.text}</p>
          ) : null}

          <div className="flex flex-col gap-2 sm:flex-row">
            {!locked && (
              <Button type="button" variant="outline" onClick={save} disabled={saving || generating}>
                {saving ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
                Save team and products
              </Button>
            )}
            <Button type="button" onClick={generate} disabled={generating || saving || loadingProducts}>
              {generating ? <Loader2 className="mr-2 size-4 animate-spin" /> : <FileDown className="mr-2 size-4" />}
              Generate count sheet PDF ({sheetCount} product{sheetCount === 1 ? "" : "s"})
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}

const ProductRow = memo(function ProductRow({
  product,
  checked,
  disabled,
  onToggle,
}: {
  product: StockCheckProduct
  checked: boolean
  disabled: boolean
  onToggle: (id: string) => void
}) {
  return (
    <li>
      <label className="flex cursor-pointer items-center gap-3 px-3 py-2 hover:bg-muted/40">
        <Checkbox checked={checked} disabled={disabled} onCheckedChange={() => onToggle(product._id)} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{product.name}</span>
          <span className="block truncate text-xs text-muted-foreground">
            {[
              product.sku,
              product.batchNumber ? `Batch ${product.batchNumber}` : "",
              product.expiryEnabled && product.expiryDate
                ? `Exp ${new Date(product.expiryDate).toLocaleDateString("en-GB")}`
                : "",
              product.categoryDetails?.name,
            ]
              .filter(Boolean)
              .join(" · ") || "—"}
          </span>
        </span>
        <span className="shrink-0 text-sm tabular-nums text-muted-foreground">Qty {product.warehouseQuantity}</span>
      </label>
    </li>
  )
})

export const StockCheckSheetPanel = memo(SheetPanel)
