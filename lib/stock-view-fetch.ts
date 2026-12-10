export type StockView =
  | "add-inventory"
  | "sales"
  | "wms"
  | "status"
  | "analytics"
  | "history"
  | "outsourced"
  | "services"

/** Which API resources each stock view actually needs on first paint */
export const STOCK_VIEW_FETCHES: Record<
  StockView,
  { keys: string[]; productsLite?: boolean }
> = {
  "add-inventory": {
    keys: ["categories", "products", "branches", "manufacturers", "branding"],
    productsLite: false,
  },
  sales: {
    keys: [
      "categories",
      "products",
      "branches",
      "users",
      "sales",
      "invoices",
      "quotations",
      "clients",
      "branding",
    ],
    productsLite: true,
  },
  wms: {
    keys: ["warehouses"],
  },
  status: {
    keys: [
      "categories",
      "products",
      "branches",
      "sales",
      "invoices",
      "entries",
      "manufacturers",
      "warehouseLocations",
    ],
    productsLite: false,
  },
  analytics: {
    keys: ["categories", "products", "sales", "entries", "invoices", "quotations"],
    productsLite: true,
  },
  history: {
    keys: [
      "categories",
      "products",
      "branches",
      "sales",
      "entries",
      "quotations",
      "clients",
      "invoices",
    ],
    productsLite: true,
  },
  outsourced: {
    keys: [
      "categories",
      "products",
      "entries",
      "quotations",
      "clients",
      "sales",
      "invoices",
      "branding",
    ],
    productsLite: true,
  },
  services: {
    keys: ["categories", "products", "quotations", "clients", "branding"],
    productsLite: true,
  },
}
