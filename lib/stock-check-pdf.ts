import { jsPDF } from "jspdf"
import { loadReportBranding, type ReportBranding } from "@/lib/engineer-reports-pdf"

/**
 * Printable stock count sheet:
 *   header -> stock check details -> team (who is counting) -> products table -> sign-off.
 * Batch numbers are intentionally printed here: this is an internal count document,
 * not a customer-facing quote or invoice.
 */

export interface StockCheckSheetMember {
  name: string
  role: string
  position?: string
  department?: string
  employeeId?: string
  phone?: string
  email?: string
}

export interface StockCheckSheetProduct {
  name: string
  sku?: string
  category?: string
  batchNumber?: string
  expiryDate?: string | null
  quantity: number
  /** Already-recorded count. Only printed when `includeRecordedCounts` is set. */
  counted?: number | null
}

export interface StockCheckSheetInput {
  stockCheckNumber: string
  warehouse: string
  checkType: string
  status: string
  createdAt?: string
  notes?: string
  team: StockCheckSheetMember[]
  products: StockCheckSheetProduct[]
  includeRecordedCounts?: boolean
}

const DEFAULT_PRIMARY = "#0f766e"
const TEXT = "#1f2937"
const GRAY = "#6b7280"
const LINE = "#cbd5e1"
const PAGE_W = 210
const PAGE_H = 297
const MARGIN = 12
const CONTENT_W = PAGE_W - MARGIN * 2
const BOTTOM = PAGE_H - 18

function rgb(hex: string) {
  const normalized = hex.replace("#", "")
  if (normalized.length !== 6) return { r: 15, g: 118, b: 110 }
  return {
    r: Number.parseInt(normalized.slice(0, 2), 16),
    g: Number.parseInt(normalized.slice(2, 4), 16),
    b: Number.parseInt(normalized.slice(4, 6), 16),
  }
}

function color(doc: jsPDF, hex: string, kind: "fill" | "text" | "draw") {
  const { r, g, b } = rgb(hex)
  if (kind === "fill") doc.setFillColor(r, g, b)
  if (kind === "text") doc.setTextColor(r, g, b)
  if (kind === "draw") doc.setDrawColor(r, g, b)
}

function brandHex(value?: string) {
  return value?.startsWith("#") && value.length === 7 ? value : DEFAULT_PRIMARY
}

function formatDate(value?: string | null) {
  if (!value) return "—"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return "—"
  return date.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" })
}

function titleCase(value: string) {
  return String(value || "")
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase())
    .trim()
}

function imageFormat(dataUrl: string) {
  if (dataUrl.startsWith("data:image/jpeg") || dataUrl.startsWith("data:image/jpg")) return "JPEG"
  if (dataUrl.startsWith("data:image/webp")) return "WEBP"
  return "PNG"
}

function drawHeader(doc: jsPDF, input: StockCheckSheetInput, branding: ReportBranding) {
  const primary = brandHex(branding.primaryColor)
  let drewLogo = false
  if (branding.logo) {
    try {
      const props = doc.getImageProperties(branding.logo)
      const ratio = Number(props.width || 1) / Number(props.height || 1)
      let w = 40
      let h = w / ratio
      if (h > 16) {
        h = 16
        w = h * ratio
      }
      doc.addImage(branding.logo, imageFormat(branding.logo), MARGIN, 10, w, h)
      drewLogo = true
    } catch {
      drewLogo = false
    }
  }
  if (!drewLogo) {
    doc.setFont("helvetica", "bold")
    doc.setFontSize(14)
    color(doc, TEXT, "text")
    doc.text(branding.name || "Stock check", MARGIN, 18)
  }

  doc.setFont("helvetica", "bold")
  doc.setFontSize(18)
  color(doc, primary, "text")
  doc.text("STOCK COUNT SHEET", PAGE_W - MARGIN, 17, { align: "right" })
  doc.setFont("helvetica", "normal")
  doc.setFontSize(9)
  color(doc, GRAY, "text")
  doc.text(input.stockCheckNumber, PAGE_W - MARGIN, 23, { align: "right" })

  color(doc, LINE, "draw")
  doc.setLineWidth(0.4)
  doc.line(MARGIN, 29, PAGE_W - MARGIN, 29)
  return 35
}

function drawDetails(doc: jsPDF, y: number, input: StockCheckSheetInput, primary: string) {
  const cells = [
    { label: "Warehouse", value: input.warehouse || "—" },
    { label: "Check type", value: titleCase(input.checkType) || "—" },
    { label: "Status", value: titleCase(input.status) || "—" },
    { label: "Date", value: formatDate(input.createdAt || new Date().toISOString()) },
    { label: "Products", value: String(input.products.length) },
  ]
  const gap = 2
  const cellW = (CONTENT_W - gap * (cells.length - 1)) / cells.length
  cells.forEach((cell, index) => {
    const x = MARGIN + index * (cellW + gap)
    color(doc, "#f8fafc", "fill")
    doc.rect(x, y, cellW, 14, "F")
    color(doc, primary, "draw")
    doc.setLineWidth(0.3)
    doc.rect(x, y, cellW, 14)
    doc.setFont("helvetica", "bold")
    doc.setFontSize(6.5)
    color(doc, GRAY, "text")
    doc.text(cell.label.toUpperCase(), x + 2.5, y + 5)
    doc.setFontSize(8.5)
    color(doc, TEXT, "text")
    const line = (doc.splitTextToSize(cell.value, cellW - 5) as string[])[0] || "—"
    doc.text(line, x + 2.5, y + 10.5)
  })
  return y + 20
}

function sectionTitle(doc: jsPDF, y: number, text: string, primary: string) {
  doc.setFont("helvetica", "bold")
  doc.setFontSize(10)
  color(doc, primary, "text")
  doc.text(text.toUpperCase(), MARGIN, y)
  color(doc, primary, "draw")
  doc.setLineWidth(0.5)
  doc.line(MARGIN, y + 1.8, MARGIN + 24, y + 1.8)
  return y + 6
}

type Column = { header: string; width: number; align?: "left" | "center" | "right" }

function tableHeader(doc: jsPDF, y: number, columns: Column[], primary: string) {
  color(doc, primary, "fill")
  doc.rect(MARGIN, y, CONTENT_W, 8, "F")
  doc.setFont("helvetica", "bold")
  doc.setFontSize(7.5)
  doc.setTextColor(255, 255, 255)
  let x = MARGIN
  columns.forEach((column) => {
    const tx = column.align === "center" ? x + column.width / 2 : column.align === "right" ? x + column.width - 2 : x + 2
    doc.text(column.header.toUpperCase(), tx, y + 5.3, { align: column.align || "left" })
    x += column.width
  })
  return y + 8
}

function gridRow(
  doc: jsPDF,
  y: number,
  height: number,
  columns: Column[],
  zebra: boolean,
) {
  if (zebra) {
    color(doc, "#f8fafc", "fill")
    doc.rect(MARGIN, y, CONTENT_W, height, "F")
  }
  color(doc, LINE, "draw")
  doc.setLineWidth(0.2)
  doc.rect(MARGIN, y, CONTENT_W, height)
  let x = MARGIN
  columns.slice(0, -1).forEach((column) => {
    x += column.width
    doc.line(x, y, x, y + height)
  })
}

function drawTeam(doc: jsPDF, y: number, input: StockCheckSheetInput, primary: string) {
  y = sectionTitle(doc, y, "Stock check team", primary)
  const columns: Column[] = [
    { header: "Name", width: 52 },
    { header: "Role", width: 30 },
    { header: "Position / Department", width: 44 },
    { header: "Employee ID", width: 28 },
    { header: "Phone", width: 32 },
  ]
  if (!input.team.length) {
    doc.setFont("helvetica", "italic")
    doc.setFontSize(8.5)
    color(doc, GRAY, "text")
    doc.text("No team assigned yet. Fill in the names below by hand.", MARGIN, y + 3)
    return y + 12
  }
  y = tableHeader(doc, y, columns, primary)
  input.team.forEach((member, index) => {
    const position = [member.position, member.department].filter(Boolean).join(" / ") || "—"
    const cells = [member.name || "—", titleCase(member.role) || "—", position, member.employeeId || "—", member.phone || "—"]
    doc.setFont("helvetica", "normal")
    doc.setFontSize(8)
    const wrapped = cells.map((cell, i) => (doc.splitTextToSize(cell, columns[i].width - 4) as string[]).slice(0, 2))
    const height = Math.max(8, ...wrapped.map((lines) => lines.length * 3.8 + 3.5))
    if (y + height > BOTTOM) {
      doc.addPage()
      y = tableHeader(doc, 20, columns, primary)
    }
    gridRow(doc, y, height, columns, index % 2 === 1)
    color(doc, TEXT, "text")
    let x = MARGIN
    wrapped.forEach((lines, i) => {
      doc.setFont("helvetica", i === 0 ? "bold" : "normal")
      doc.text(lines, x + 2, y + 5)
      x += columns[i].width
    })
    y += height
  })
  return y + 8
}

function drawProducts(doc: jsPDF, y: number, input: StockCheckSheetInput, primary: string) {
  y = sectionTitle(doc, y, "Products to count", primary)
  const columns: Column[] = [
    { header: "#", width: 9, align: "center" },
    { header: "Product", width: 66 },
    { header: "Batch no.", width: 32 },
    { header: "Expiry", width: 25 },
    { header: "Quantity", width: 24, align: "center" },
    { header: "Count", width: 30, align: "center" },
  ]
  y = tableHeader(doc, y, columns, primary)

  if (!input.products.length) {
    doc.setFont("helvetica", "italic")
    doc.setFontSize(8.5)
    color(doc, GRAY, "text")
    doc.text("No products selected.", MARGIN, y + 6)
    return y + 12
  }

  input.products.forEach((product, index) => {
    doc.setFont("helvetica", "bold")
    doc.setFontSize(8)
    const nameLines = (doc.splitTextToSize(product.name || "—", columns[1].width - 4) as string[]).slice(0, 3)
    const subtitle = [product.sku, product.category].filter(Boolean).join(" · ")
    const batchLines = (doc.splitTextToSize(product.batchNumber || "—", columns[2].width - 4) as string[]).slice(0, 2)
    const height = Math.max(10, nameLines.length * 3.8 + (subtitle ? 3.6 : 0) + 4, batchLines.length * 3.8 + 4)

    if (y + height > BOTTOM) {
      doc.addPage()
      y = tableHeader(doc, 20, columns, primary)
    }

    gridRow(doc, y, height, columns, index % 2 === 1)
    color(doc, TEXT, "text")
    let x = MARGIN
    doc.setFont("helvetica", "normal")
    doc.setFontSize(8)
    doc.text(String(index + 1), x + columns[0].width / 2, y + 6, { align: "center" })
    x += columns[0].width

    doc.setFont("helvetica", "bold")
    doc.text(nameLines, x + 2, y + 5)
    if (subtitle) {
      doc.setFont("helvetica", "normal")
      doc.setFontSize(6.5)
      color(doc, GRAY, "text")
      const sub = (doc.splitTextToSize(subtitle, columns[1].width - 4) as string[])[0]
      doc.text(sub, x + 2, y + 5 + nameLines.length * 3.8)
      color(doc, TEXT, "text")
      doc.setFontSize(8)
    }
    x += columns[1].width

    doc.setFont("helvetica", "normal")
    doc.text(batchLines, x + 2, y + 5)
    x += columns[2].width

    doc.text(formatDate(product.expiryDate), x + 2, y + 5)
    x += columns[3].width

    doc.setFont("helvetica", "bold")
    doc.text(String(product.quantity ?? 0), x + columns[4].width / 2, y + 6, { align: "center" })
    x += columns[4].width

    if (input.includeRecordedCounts && product.counted != null) {
      doc.text(String(product.counted), x + columns[5].width / 2, y + 6, { align: "center" })
    }
    y += height
  })
  return y + 8
}

function drawSignOff(doc: jsPDF, y: number, input: StockCheckSheetInput, primary: string) {
  const people: Array<{ name: string; role: string }> = input.team.length
    ? input.team.map((member) => ({ name: member.name, role: titleCase(member.role) }))
    : [
        { name: "", role: "Counter" },
        { name: "", role: "Supervisor" },
      ]

  const rowH = 15
  // Keep the whole sign-off block together; move it to a fresh page if needed.
  const blockH = 6 + 6 + people.length * rowH + (input.notes ? 18 : 0) + 4
  if (y + blockH > BOTTOM) {
    doc.addPage()
    y = 22
  }

  y = sectionTitle(doc, y, "Sign-off", primary)
  doc.setFont("helvetica", "normal")
  doc.setFontSize(7.5)
  color(doc, GRAY, "text")
  doc.text(
    "I confirm that the counts recorded on this sheet were carried out by me and are accurate.",
    MARGIN,
    y + 1,
  )
  y += 6

  if (input.notes) {
    doc.setFont("helvetica", "bold")
    doc.setFontSize(7.5)
    color(doc, GRAY, "text")
    doc.text("NOTES", MARGIN, y + 1)
    doc.setFont("helvetica", "normal")
    doc.setFontSize(8)
    color(doc, TEXT, "text")
    const lines = (doc.splitTextToSize(input.notes, CONTENT_W) as string[]).slice(0, 3)
    doc.text(lines, MARGIN, y + 5.5)
    y += 6 + lines.length * 3.8
  }

  const nameW = 70
  const dateW = 38
  const sigW = CONTENT_W - nameW - dateW
  people.forEach((person) => {
    if (y + rowH > BOTTOM) {
      doc.addPage()
      y = 22
    }
    const baseline = y + rowH - 3
    doc.setFont("helvetica", "bold")
    doc.setFontSize(8.5)
    color(doc, TEXT, "text")
    doc.text(person.name || "Name: ______________________", MARGIN, baseline - 3.5)
    doc.setFont("helvetica", "normal")
    doc.setFontSize(7.5)
    color(doc, GRAY, "text")
    doc.text(person.role, MARGIN, baseline + 0.5)

    color(doc, TEXT, "draw")
    doc.setLineWidth(0.3)
    doc.line(MARGIN + nameW, baseline, MARGIN + nameW + sigW - 6, baseline)
    doc.line(MARGIN + nameW + sigW, baseline, MARGIN + CONTENT_W, baseline)
    doc.setFontSize(6.5)
    color(doc, GRAY, "text")
    doc.text("Signature", MARGIN + nameW, baseline + 3)
    doc.text("Date", MARGIN + nameW + sigW, baseline + 3)
    y += rowH
  })
  return y
}

function drawFooters(doc: jsPDF, input: StockCheckSheetInput, branding: ReportBranding) {
  const pages = doc.getNumberOfPages()
  const company = [branding.name, branding.phone, branding.email].filter(Boolean).join("  ·  ")
  for (let page = 1; page <= pages; page += 1) {
    doc.setPage(page)
    color(doc, LINE, "draw")
    doc.setLineWidth(0.3)
    doc.line(MARGIN, PAGE_H - 13, PAGE_W - MARGIN, PAGE_H - 13)
    doc.setFont("helvetica", "normal")
    doc.setFontSize(7.5)
    color(doc, GRAY, "text")
    doc.text(company || input.stockCheckNumber, MARGIN, PAGE_H - 8)
    doc.text(`${input.stockCheckNumber}  ·  Page ${page} of ${pages}`, PAGE_W - MARGIN, PAGE_H - 8, {
      align: "right",
    })
  }
}

export async function downloadStockCheckSheetPdf(input: StockCheckSheetInput) {
  const branding = await loadReportBranding()
  const primary = brandHex(branding.primaryColor)
  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" })

  let y = drawHeader(doc, input, branding)
  y = drawDetails(doc, y, input, primary)
  y = drawTeam(doc, y, input, primary)
  y = drawProducts(doc, y, input, primary)
  drawSignOff(doc, y, input, primary)
  drawFooters(doc, input, branding)

  const safe = input.stockCheckNumber.replace(/[^\w.-]+/g, "-") || "stock-check"
  doc.save(`${safe}-count-sheet.pdf`)
}
