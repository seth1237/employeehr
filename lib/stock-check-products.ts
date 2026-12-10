import { fetchJson } from "@/lib/fetchUtils"

export interface StockCheckProduct {
  _id: string
  name: string
  sku?: string
  batchNumber?: string
  currentQuantity: number
  warehouseQuantity: number
  expiryEnabled?: boolean
  expiryDate?: string | null
  categoryDetails?: { _id?: string; name?: string } | null
}

const PAGE_SIZE = 100
const MAX_PAGES = 100

/**
 * Loads every product in a stock check's scope. The products endpoint caps a page
 * at 100 rows, so this walks the pages instead of silently dropping the rest.
 */
export async function fetchStockCheckProducts(opts: {
  warehouseId: string
  categoryIds?: string[]
  productIds?: string[]
}): Promise<{ products: StockCheckProduct[]; error: string | null }> {
  const products: StockCheckProduct[] = []
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const params = new URLSearchParams({
      page: String(page),
      limit: String(PAGE_SIZE),
      warehouseId: opts.warehouseId,
    })
    if (opts.categoryIds?.length) params.set("categoryIds", opts.categoryIds.join(","))
    if (opts.productIds?.length) params.set("productIds", opts.productIds.join(","))

    const result = await fetchJson(`/api/stock/products?${params.toString()}`)
    if (!result.response.ok || !result.data) {
      return { products, error: result.errorMessage || "Unable to load products" }
    }

    const rows: any[] = result.data.data || []
    rows.forEach((row) => {
      products.push({
        _id: String(row._id),
        name: String(row.name || ""),
        sku: row.sku || "",
        batchNumber: row.batchNumber || "",
        currentQuantity: Number(row.currentQuantity || 0),
        warehouseQuantity: Number(row.warehouseQuantity ?? row.currentQuantity ?? 0),
        expiryEnabled: Boolean(row.expiryEnabled),
        expiryDate: row.expiryDate ? String(row.expiryDate) : null,
        categoryDetails: row.categoryDetails || null,
      })
    })

    const totalPages = Number(result.data.meta?.totalPages || 1)
    if (page >= totalPages || rows.length === 0) break
  }
  return { products, error: null }
}
