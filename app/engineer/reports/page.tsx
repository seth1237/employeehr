"use client"

import { useEffect, useMemo, useState } from "react"
import { ClipboardList, Download, ListTodo, Wrench } from "lucide-react"
import { engineeringApi } from "@/lib/api"
import { PageLoadingSkeleton } from "@/components/admin/ui/page-states"
import { EngineerHeader, EngineerKpi, EngineerPage, EngineerStatusBadge, formatWhen } from "@/components/engineer/engineer-ui"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useToast } from "@/hooks/use-toast"
import { downloadEngineerActivityPdf, loadReportBranding } from "@/lib/engineer-reports-pdf"
import { cleanActivityLabel, LOGGED_ACTIVITY_TYPES } from "@/lib/engineer-activity"
import { getUser } from "@/lib/auth"
import { isTechnicalServiceLead } from "@/lib/engineer-roles"

function monthValue(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`
}

function monthBounds(value: string) {
  const [year, month] = value.split("-").map(Number)
  const from = new Date(year, month - 1, 1)
  const to = new Date(year, month, 0, 23, 59, 59, 999)
  return { from, to }
}

function monthLabel(value: string) {
  const [year, month] = value.split("-").map(Number)
  return new Date(year, month - 1, 1).toLocaleDateString("en-GB", { month: "long", year: "numeric" })
}

const REPORT_STATUSES = [
  { id: "all", label: "All" },
  { id: "completed", label: "Completed" },
  { id: "pending", label: "Pending" },
] as const

type ReportStatus = (typeof REPORT_STATUSES)[number]["id"]

function activityStatus(row: any) {
  return String(row?.status || "").toLowerCase()
}

function isCompletedActivity(row: any) {
  return ["completed", "closed", "resolved"].includes(activityStatus(row))
}

function isPendingActivity(row: any) {
  const status = activityStatus(row)
  return Boolean(status) && !["completed", "cancelled", "closed", "resolved", "dismissed"].includes(status)
}

function matchesReportStatus(row: any, filter: ReportStatus) {
  if (filter === "completed") return isCompletedActivity(row)
  if (filter === "pending") return isPendingActivity(row)
  return true
}

export default function EngineerReportsPage() {
  const { toast } = useToast()
  const user = getUser()
  const lead = isTechnicalServiceLead(user?.role)
  const [month, setMonth] = useState(monthValue)
  const [engineerId, setEngineerId] = useState(lead ? "all" : "")
  const [statusFilter, setStatusFilter] = useState<ReportStatus>("all")
  const [loading, setLoading] = useState(true)
  const [downloading, setDownloading] = useState(false)
  const [payload, setPayload] = useState<any>(null)

  const { from, to } = useMemo(() => monthBounds(month), [month])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    engineeringApi
      .getMyActivity({
        from: from.toISOString(),
        to: to.toISOString(),
        engineerId: lead ? engineerId || "all" : undefined,
      })
      .then((res) => {
        if (!cancelled) setPayload(res.data || res)
      })
      .catch((error) => {
        console.error(error)
        if (!cancelled) setPayload(null)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [from, to, engineerId, lead])

  const activities = payload?.activities || []
  const loggedTypes = new Set(LOGGED_ACTIVITY_TYPES.map((item) => item.id))
  const isLogged = (row: any) =>
    String(row.kind || "") === "logged" || loggedTypes.has(String(row.type || ""))
  const visibleActivities = activities.filter((row: any) => matchesReportStatus(row, statusFilter))
  const fieldWork = visibleActivities.filter((row: any) => !isLogged(row))
  const otherWork = visibleActivities.filter((row: any) => isLogged(row))
  const allFieldWork = activities.filter((row: any) => !isLogged(row))
  const allOtherWork = activities.filter((row: any) => isLogged(row))
  const fieldCompleted = allFieldWork.filter((row: any) => isCompletedActivity(row)).length
  const fieldOpen = allFieldWork.filter((row: any) => isPendingActivity(row)).length
  const engineerName = payload?.engineer?.name || "Engineer"
  const statusLabel = REPORT_STATUSES.find((item) => item.id === statusFilter)?.label || "All"

  const download = async () => {
    setDownloading(true)
    try {
      const branding = await loadReportBranding()
      await downloadEngineerActivityPdf({
        engineerName,
        periodLabel: `${monthLabel(month)} · ${statusLabel}`,
        activities: visibleActivities,
        branding,
      })
    } catch (error: any) {
      toast({
        title: "Could not download report",
        description: error?.message || "Try again.",
        variant: "destructive",
      })
    } finally {
      setDownloading(false)
    }
  }

  if (loading && !payload) return <PageLoadingSkeleton title="Reports" />

  return (
    <EngineerPage>
      <EngineerHeader
        title="Reports"
        description={
          lead
            ? "Choose completed, pending, or all, then download the month’s field jobs and other activities."
            : "Choose completed, pending, or all before downloading your month."
        }
        actions={
          <Button onClick={() => void download()} disabled={downloading} className="h-10">
            <Download className="mr-1.5 h-4 w-4" />
            {downloading ? "Preparing…" : `Download ${statusLabel.toLowerCase()}`}
          </Button>
        }
      />

      <div className="flex flex-wrap items-end gap-3">
        <label className="space-y-1 text-sm">
          <span className="text-xs font-medium uppercase tracking-wide text-slate-500">Month</span>
          <Input
            type="month"
            value={month}
            onChange={(event) => setMonth(event.target.value)}
            className="h-11 w-[11.5rem] bg-white"
          />
        </label>
        {lead ? (
          <label className="space-y-1 text-sm">
            <span className="text-xs font-medium uppercase tracking-wide text-slate-500">Engineer</span>
            <select
              value={engineerId}
              onChange={(event) => setEngineerId(event.target.value)}
              className="h-11 rounded-md border bg-white px-3 text-sm"
            >
              <option value="all">All engineers</option>
              <option value={user?._id || ""}>Me</option>
              {(payload?.engineers || [])
                .filter((person: any) => person._id !== user?._id)
                .map((person: any) => (
                  <option key={person._id} value={person._id}>
                    {person.name}
                  </option>
                ))}
            </select>
          </label>
        ) : null}
        <label className="space-y-1 text-sm">
          <span className="text-xs font-medium uppercase tracking-wide text-slate-500">Status</span>
          <select
            value={statusFilter}
            onChange={(event) => setStatusFilter(event.target.value as ReportStatus)}
            className="h-11 rounded-md border bg-white px-3 text-sm"
          >
            {REPORT_STATUSES.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        <p className="pb-2 text-sm text-muted-foreground">
          {monthLabel(month)} · {statusLabel}
        </p>
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <EngineerKpi label="Field jobs" value={allFieldWork.length} icon={ClipboardList} />
        <EngineerKpi label="Completed" value={fieldCompleted} icon={ClipboardList} />
        <EngineerKpi label="Open" value={fieldOpen} icon={Wrench} />
        <EngineerKpi label="Other activities" value={allOtherWork.length} icon={ListTodo} />
      </div>

      <section className="overflow-hidden rounded-xl border bg-white">
        <div className="border-b px-4 py-3">
          <h2 className="text-sm font-semibold text-slate-900">Field jobs</h2>
        </div>
        {fieldWork.length === 0 ? (
          <p className="px-4 py-10 text-center text-sm text-muted-foreground">
            No {statusFilter === "all" ? "" : `${statusLabel.toLowerCase()} `}field jobs in {monthLabel(month)}.
          </p>
        ) : (
          <ul className="divide-y">
            {fieldWork.map((row: any) => (
              <li key={row.id} className="px-4 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate font-medium text-slate-900">
                      {cleanActivityLabel(row)}
                    </p>
                    <p className="mt-0.5 truncate text-xs text-slate-500">
                      {[
                        row.engineerName,
                        row.machine,
                        row.manufacturer,
                        row.model ? `Model ${row.model}` : "",
                        row.serialNumber ? `SN ${row.serialNumber}` : "",
                        row.facility,
                        row.location,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                    {(row.warrantyUntil || row.nextServiceDate) ? (
                      <p className="mt-0.5 truncate text-[11px] text-amber-800">
                        {[
                          row.warrantyUntil
                            ? `Warranty ${new Date(row.warrantyUntil).toLocaleDateString()}`
                            : "",
                          row.nextServiceDate
                            ? `Next service ${new Date(row.nextServiceDate).toLocaleDateString()}`
                            : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                    ) : null}
                    {row.notes ? <p className="mt-1 line-clamp-2 text-xs text-slate-600">{row.notes}</p> : null}
                  </div>
                  <div className="shrink-0 text-right">
                    <EngineerStatusBadge status={row.status} />
                    <p className="mt-1 text-[11px] text-slate-500">{formatWhen(row.date)}</p>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="overflow-hidden rounded-xl border bg-white">
        <div className="border-b px-4 py-3">
          <h2 className="text-sm font-semibold text-slate-900">Other activities</h2>
          <p className="mt-0.5 text-xs text-slate-500">Office days, CME, SME sessions, in-office repair, and other work.</p>
        </div>
        {otherWork.length === 0 ? (
          <p className="px-4 py-10 text-center text-sm text-muted-foreground">
            {statusFilter === "pending"
              ? "Office, CME, and other logged work is completed, so it is hidden on Pending."
              : `No other activities logged in ${monthLabel(month)}.`}
          </p>
        ) : (
          <ul className="divide-y">
            {otherWork.map((row: any) => (
              <li key={row.id} className="px-4 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate font-medium text-slate-900">
                      {cleanActivityLabel(row)}
                    </p>
                    {row.engineerName ? (
                      <p className="mt-0.5 truncate text-xs text-slate-500">{row.engineerName}</p>
                    ) : null}
                    {row.notes ? <p className="mt-1 line-clamp-2 text-xs text-slate-600">{row.notes}</p> : null}
                  </div>
                  <div className="shrink-0 text-right">
                    <EngineerStatusBadge status={row.status} />
                    <p className="mt-1 text-[11px] text-slate-500">{formatWhen(row.date)}</p>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </EngineerPage>
  )
}
