"use client"

import { useEffect, useMemo, useState } from "react"
import { engineeringApi } from "@/lib/api"
import { getUser } from "@/lib/auth"
import { PageLoadingSkeleton } from "@/components/admin/ui/page-states"
import { EngineerHeader, EngineerPage } from "@/components/engineer/engineer-ui"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { Badge } from "@/components/ui/badge"
import { DesktopTableShell } from "@/components/admin/ui/mobile-list"

type CostLine = { purpose: string; amount: number }

function asList(payload: any): any[] {
  if (Array.isArray(payload)) return payload
  if (Array.isArray(payload?.data)) return payload.data
  if (Array.isArray(payload?.data?.data)) return payload.data.data
  return []
}

function jobId(job?: any) {
  if (!job) return ""
  const raw = job._id ?? job.id
  if (raw == null || raw === "") return String(job.woNumber || "")
  if (typeof raw === "string" || typeof raw === "number") return String(raw)
  if (typeof raw === "object" && raw.$oid) return String(raw.$oid)
  const text = String(raw)
  return text === "[object Object]" ? String(job.woNumber || "") : text
}

function parseMoney(value: unknown): number {
  if (value == null || value === "") return 0
  if (typeof value === "number") return Number.isFinite(value) ? value : 0
  if (typeof value === "object") {
    const record = value as Record<string, unknown>
    if (record.$numberDecimal != null) return parseMoney(record.$numberDecimal)
    if (record.amount != null) return parseMoney(record.amount)
    if (record.price != null) return parseMoney(record.price)
    if (record.cost != null) return parseMoney(record.cost)
    if (record.value != null) return parseMoney(record.value)
  }
  const text = String(value).replace(/,/g, "").replace(/[^\d.-]/g, "")
  const amount = Number(text)
  return Number.isFinite(amount) ? amount : 0
}

function facilityName(job?: any) {
  return String(
    job?.machine?.client?.name ||
      job?.machine?.installationLocation ||
      job?.machine?.client?.location ||
      job?.client?.name ||
      "",
  ).trim()
}

function isInstallationJob(job?: any) {
  const type = String(job?.type || "").toLowerCase()
  const title = String(job?.serviceType || "").toLowerCase()
  return type === "installation" || title.includes("install")
}

function purposeFromJob(job?: any) {
  if (!job) return ""
  const kind = isInstallationJob(job) ? "Installation" : "Service"
  const facility = facilityName(job)
  return facility ? `${kind} (${facility})` : kind
}

function costLinesFromJob(job?: any): CostLine[] {
  const rawLines = Array.isArray(job?.costLines)
    ? job.costLines
    : Array.isArray(job?.costs)
      ? job.costs
      : []
  const fromLines = rawLines
    .map((line: any) => ({
      purpose: String(line?.purpose || line?.name || line?.description || "").trim(),
      amount: parseMoney(line?.amount ?? line?.price ?? line?.cost ?? line?.value),
    }))
    .filter((line: CostLine) => line.purpose || line.amount > 0)
  if (fromLines.length) return fromLines
  const cost = parseMoney(job?.cost ?? job?.price ?? job?.amount ?? job?.total)
  if (cost > 0) {
    return [{ purpose: "Job cost", amount: cost }]
  }
  return []
}

function jobAmount(job?: any) {
  const lines = costLinesFromJob(job)
  if (lines.length) return lines.reduce((sum, line) => sum + line.amount, 0)
  return parseMoney(job?.cost ?? job?.price ?? job?.amount ?? job?.total)
}

function reasonFromJob(job?: any, line?: CostLine | null) {
  if (!job) return ""
  const linePurpose = String(line?.purpose || "").trim()
  if (linePurpose && linePurpose.toLowerCase() !== "job cost") return linePurpose
  const notes = String(job.notes || "").trim()
  if (notes) return notes
  const kind = isInstallationJob(job) ? "Installation" : "Service"
  const machine = String(job.machine?.productName || "").trim()
  const facility = facilityName(job)
  const service = String(job.serviceType || "").trim()
  return [
    kind,
    machine ? `for ${machine}` : "",
    facility ? `at ${facility}` : "",
    service && service.toLowerCase() !== kind.toLowerCase() ? `· ${service}` : "",
  ]
    .filter(Boolean)
    .join(" ")
    .replace(/\s+·/g, " · ")
    .trim()
}

function amountText(value?: number | string | null) {
  const amount = parseMoney(value)
  if (amount <= 0) return ""
  return String(amount)
}

function findJob(jobs: any[], woId: string) {
  const id = String(woId || "").trim()
  if (!id) return null
  return (
    jobs.find((row) => jobId(row) === id) ||
    jobs.find((row) => String(row.woNumber || "") === id) ||
    null
  )
}

function claimFields(job?: any | null, lineKey = "0") {
  if (!job) return { purpose: "", description: "", amount: "" }
  const lines = costLinesFromJob(job)
  const selectedLine =
    lineKey === "all"
      ? {
          purpose: lines.map((line) => line.purpose).filter(Boolean).join(", "),
          amount: lines.reduce((sum, line) => sum + line.amount, 0),
        }
      : lines[Number(lineKey)] || lines[0] || null
  const amount = selectedLine?.amount || jobAmount(job)
  return {
    purpose: purposeFromJob(job),
    description: reasonFromJob(job, selectedLine),
    amount: amountText(amount),
  }
}

function jobLabel(job: any) {
  const kind = isInstallationJob(job) ? "Installation" : "Service"
  const facility = facilityName(job)
  const amount = jobAmount(job)
  return [
    job.woNumber || job.serviceType || "Work order",
    kind,
    facility || job.machine?.productName,
    amount > 0 ? amount.toLocaleString() : "",
  ]
    .filter(Boolean)
    .join(" · ")
}

function claimStatusLabel(status?: string) {
  const value = String(status || "").toLowerCase()
  if (value === "reimbursed" || value === "paid") return "paid"
  return value || "submitted"
}

function unwrapWorkOrder(payload: any) {
  const row = payload?.data || payload
  if (!row || typeof row !== "object") return null
  if (row.woNumber || row.costLines || row.machineId || row._id) return row
  return row.data || row
}

export default function EngineerExpensesPage() {
  const user = getUser()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [loadingAmount, setLoadingAmount] = useState(false)
  const [claims, setClaims] = useState<any[]>([])
  const [jobs, setJobs] = useState<any[]>([])
  const [form, setForm] = useState({
    woId: "",
    lineKey: "0",
    purpose: "",
    description: "",
    amount: "",
  })

  const selectedJob = useMemo(() => findJob(jobs, form.woId), [jobs, form.woId])
  const expenseLines = useMemo(() => costLinesFromJob(selectedJob), [selectedJob])
  const sortedJobs = useMemo(() => {
    return [...jobs].sort((a, b) => jobAmount(b) - jobAmount(a))
  }, [jobs])

  const load = (silent = false) => {
    if (!silent) setLoading(true)
    Promise.all([
      engineeringApi.getExpenses().catch(() => ({ data: [] })),
      engineeringApi.getWorkOrders({ filter: "mine", compact: true }).catch(() => ({ data: [] })),
    ])
      .then(([claimRes, jobRes]) => {
        setClaims(asList(claimRes))
        setJobs(asList(jobRes))
      })
      .finally(() => {
        if (!silent) setLoading(false)
      })
  }

  useEffect(() => {
    load()
    const timer = window.setInterval(() => load(true), 15000)
    return () => window.clearInterval(timer)
  }, [])

  const mergeJob = (detail: any) => {
    const id = jobId(detail)
    if (!id) return
    setJobs((prev) => {
      const exists = prev.some((row) => jobId(row) === id)
      if (exists) {
        return prev.map((row) => (jobId(row) === id ? { ...row, ...detail } : row))
      }
      return [detail, ...prev]
    })
  }

  const applyJob = async (woId: string, lineKey?: string, jobOverride?: any) => {
    if (!woId) {
      setForm({ woId: "", lineKey: "0", purpose: "", description: "", amount: "" })
      return
    }
    const listed = jobOverride || findJob(jobs, woId)
    const listedLines = costLinesFromJob(listed)
    const nextLine = lineKey ?? (listedLines.length > 1 ? "all" : "0")
    setForm({
      woId,
      lineKey: nextLine,
      ...claimFields(listed, nextLine),
    })
    if (jobOverride) return

    setLoadingAmount(true)
    try {
      const res = await engineeringApi.getWorkOrder(woId)
      const detail = unwrapWorkOrder(res)
      if (!detail) return
      mergeJob(detail)
      const detailLines = costLinesFromJob(detail)
      const detailLine = lineKey ?? (detailLines.length > 1 ? "all" : "0")
      setForm({
        woId,
        lineKey: detailLine,
        ...claimFields(detail, detailLine),
      })
    } catch {
      // Keep anything already filled from the list payload.
    } finally {
      setLoadingAmount(false)
    }
  }

  const submit = async () => {
    const job = findJob(jobs, form.woId)
    if (!form.woId || !job) {
      window.alert("Select the work order first")
      return
    }
    const filled = claimFields(job, form.lineKey)
    const purpose = form.purpose.trim() || filled.purpose
    const description = form.description.trim() || filled.description
    const amount = form.amount || filled.amount
    if (!purpose || !description) {
      window.alert("Purpose and reason are required")
      return
    }
    if (!amount || parseMoney(amount) <= 0) {
      window.alert("This job has no amount yet. Enter the price, or add it on the work order first.")
      return
    }
    if (!user?._id && !user?.userId) {
      window.alert("Could not identify your account. Sign in again.")
      return
    }
    setSaving(true)
    try {
      await engineeringApi.createExpense({
        purpose,
        items: [{ description, amount: parseMoney(amount) }],
        woId: form.woId,
      })
      setForm({ woId: "", lineKey: "0", purpose: "", description: "", amount: "" })
      load()
    } catch (error: any) {
      window.alert(error?.message || "Could not submit claim")
    } finally {
      setSaving(false)
    }
  }

  if (loading) return <PageLoadingSkeleton title="Expenses" />

  return (
    <EngineerPage>
      <EngineerHeader
        title="Expenses"
        description="Pick one of your work orders. Purpose, reason, and amount fill from that job. Admin can mark it paid, and this list updates."
      />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">New claim</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <Label htmlFor="claim-wo">Work order</Label>
            <select
              id="claim-wo"
              className="mt-1 h-11 w-full rounded-md border bg-white px-3 text-sm"
              value={form.woId}
              onChange={(e) => void applyJob(e.target.value)}
            >
              <option value="">Select your work order</option>
              {sortedJobs.map((job) => {
                const id = jobId(job)
                return (
                  <option key={id || jobLabel(job)} value={id}>
                    {jobLabel(job)}
                  </option>
                )
              })}
            </select>
            {sortedJobs.length === 0 ? (
              <p className="mt-1 text-xs text-muted-foreground">
                Only your assigned work orders appear here.
              </p>
            ) : null}
          </div>
          {selectedJob && expenseLines.length > 0 ? (
            <div className="sm:col-span-2">
              <Label htmlFor="claim-expense">Expense</Label>
              <select
                id="claim-expense"
                className="mt-1 h-11 w-full rounded-md border bg-white px-3 text-sm"
                value={form.lineKey}
                onChange={(e) => void applyJob(form.woId, e.target.value, selectedJob)}
              >
                {expenseLines.length > 1 ? (
                  <option value="all">
                    All job costs · {expenseLines.reduce((sum, line) => sum + line.amount, 0).toLocaleString()}
                  </option>
                ) : null}
                {expenseLines.map((line, index) => (
                  <option key={`${line.purpose}-${index}`} value={String(index)}>
                    {(line.purpose || `Expense ${index + 1}`) +
                      (line.amount ? ` · ${line.amount.toLocaleString()}` : "")}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          <div className="sm:col-span-2">
            <Label htmlFor="claim-purpose">Purpose</Label>
            <Input
              id="claim-purpose"
              value={form.purpose}
              readOnly
              placeholder="Installation (facility) or Service (facility)"
              className="bg-slate-50"
            />
            <p className="mt-1 text-xs text-muted-foreground">
              Fills as Installation or Service with the facility from the selected job.
            </p>
          </div>
          <div className="sm:col-span-2">
            <Label htmlFor="claim-reason">Description / reason</Label>
            <Textarea
              id="claim-reason"
              value={form.description}
              onChange={(e) => setForm((prev) => ({ ...prev, description: e.target.value }))}
              placeholder="Fills from the job notes or the selected expense"
              rows={4}
            />
          </div>
          <div>
            <Label htmlFor="claim-amount">Amount</Label>
            <Input
              id="claim-amount"
              type="text"
              inputMode="decimal"
              value={form.amount}
              onChange={(e) => setForm((prev) => ({ ...prev, amount: e.target.value.replace(/[^\d.]/g, "") }))}
              placeholder={loadingAmount ? "Loading amount…" : "0.00"}
              className="tabular-nums"
            />
            {loadingAmount ? (
              <p className="mt-1 text-xs text-muted-foreground">Loading the job price…</p>
            ) : selectedJob && !form.amount ? (
              <p className="mt-1 text-xs text-muted-foreground">
                This job has no cost saved yet. Enter the amount, or add it on the work order.
              </p>
            ) : null}
          </div>
          <Button className="sm:col-span-2 h-11" disabled={saving || loadingAmount} onClick={() => void submit()}>
            {saving ? "Submitting…" : "Submit claim"}
          </Button>
        </CardContent>
      </Card>

      <Card className="overflow-hidden">
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Expense history</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <DesktopTableShell>
            <table className="w-full text-left text-sm">
              <thead className="bg-muted/50 text-[11px] uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="px-4 py-3">Claim</th>
                  <th className="px-4 py-3">Date</th>
                  <th className="px-4 py-3">Amount</th>
                  <th className="px-4 py-3">Status</th>
                </tr>
              </thead>
              <tbody>
                {claims.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-4 py-10 text-center text-muted-foreground">
                      No expense history yet.
                    </td>
                  </tr>
                ) : (
                  claims.map((claim) => (
                    <tr key={claim._id} className="border-t">
                      <td className="px-4 py-3">
                        <p className="font-medium">{claim.purpose || claim.claimNumber}</p>
                        {Array.isArray(claim.items) && claim.items[0]?.description ? (
                          <p className="text-xs text-muted-foreground">{claim.items[0].description}</p>
                        ) : null}
                      </td>
                      <td className="px-4 py-3 text-xs text-muted-foreground">
                        {claim.createdAt || claim.submittedAt
                          ? new Date(claim.createdAt || claim.submittedAt).toLocaleDateString()
                          : "—"}
                      </td>
                      <td className="px-4 py-3">{Number(claim.totalAmount || 0).toLocaleString()}</td>
                      <td className="px-4 py-3">
                        <Badge variant="outline" className="capitalize">
                          {claimStatusLabel(claim.status)}
                        </Badge>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </DesktopTableShell>
        </CardContent>
      </Card>
    </EngineerPage>
  )
}
