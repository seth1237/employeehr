"use client";

import { memo, useRef, useState } from "react";
import { Barcode, ChevronDown, PackagePlus, Upload, X } from "lucide-react";
import API_URL from "@/lib/apiBase";
import { getToken } from "@/lib/auth";
import { parseResponse } from "@/lib/fetchUtils";
import { stockApi } from "@/lib/api";
import { useToast } from "@/hooks/use-toast";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { BarcodeScanField } from "@/components/stock/barcode-scan-field";
import { printProductLabels } from "@/components/stock/barcode-print";

type Panel = "barcodes" | "create" | "bulk";

export interface ScannedStockProduct {
  _id: string;
  name: string;
  sku?: string;
  batchNumber?: string;
  currentQuantity?: number;
  sellingPrice?: number;
}

interface Option {
  id: string;
  label: string;
}

interface Branch {
  _id: string;
  name: string;
  code?: string;
}

interface Manufacturer {
  _id: string;
  companyName: string;
  type?: string;
}

const emptyProductForm = () => ({
  name: "",
  category: "",
  startingPrice: "",
  sellingPrice: "",
  minAlertQuantity: "",
  currentQuantity: "0",
  isOutsourced: false,
  taxable: false,
  taxRate: "16",
  expiryEnabled: false,
  expiryDate: "",
  expiryReminderDays: "7",
  productType: "physical" as "physical" | "service",
  isRecurring: false,
  intervalDays: "",
  manufacturer: "none",
  description: "",
  sku: "",
  manufacturerBarcode: "",
  batchNumber: "",
});

function PanelShell({
  title,
  description,
  onClose,
  children,
}: {
  title: string;
  description: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <Card className="shadow-sm">
      <CardHeader className="flex flex-row items-start justify-between gap-3 space-y-0 border-b bg-muted/30 pb-3">
        <div className="min-w-0">
          <CardTitle className="text-base">{title}</CardTitle>
          <p className="mt-1 text-sm text-muted-foreground">{description}</p>
        </div>
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          <X className="h-4 w-4" />
          <span className="hidden sm:inline">Close</span>
        </Button>
      </CardHeader>
      {children}
    </Card>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
      {children}
    </p>
  );
}

function BarcodesPanel({
  onClose,
  onProductScanned,
  onChanged,
}: {
  onClose: () => void;
  onProductScanned: (product: ScannedStockProduct) => void;
  onChanged: () => void;
}) {
  const { toast } = useToast();
  const [scanned, setScanned] = useState<ScannedStockProduct | null>(null);
  const [generating, setGenerating] = useState(false);

  return (
    <PanelShell
      title="Barcodes"
      description="Scan to confirm a product, print a label, or generate missing SKUs."
      onClose={onClose}
    >
      <CardContent className="grid gap-4 pt-4 lg:grid-cols-[1.4fr_1fr]">
        <div className="space-y-3">
          <BarcodeScanField
            label="Scan to confirm a product"
            onCode={async (code) => {
              try {
                const result = await stockApi.lookupProductByCode(code, "confirm");
                const product = result.data as ScannedStockProduct;
                setScanned(product);
                onProductScanned(product);
                toast({
                  title: product.name,
                  description: `${product.sku || code} · ${product.currentQuantity ?? 0} on hand`,
                });
              } catch (error: any) {
                setScanned(null);
                toast({
                  title: "Unknown barcode",
                  description: error.message || "No product for this code",
                  variant: "destructive",
                });
                throw error;
              }
            }}
          />
          {scanned ? (
            <div className="rounded-lg border p-3 text-sm">
              <p className="font-medium">{scanned.name}</p>
              <p className="text-muted-foreground">
                SKU {scanned.sku || "—"}
                {scanned.batchNumber ? ` · Batch ${scanned.batchNumber}` : ""} ·{" "}
                {scanned.currentQuantity ?? 0} in stock
              </p>
              {scanned.sku ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-2"
                  onClick={() =>
                    void printProductLabels(scanned as any, 1).catch((error) =>
                      toast({
                        title: "Could not print",
                        description: error.message,
                        variant: "destructive",
                      }),
                    )
                  }
                >
                  Print 1 label
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="space-y-2 rounded-lg border border-dashed p-3">
          <p className="text-sm text-muted-foreground">
            Physical products get a Code 128 SKU automatically. Generate any that
            were added before barcodes.
          </p>
          <Button
            type="button"
            variant="outline"
            className="w-full sm:w-auto"
            disabled={generating}
            onClick={async () => {
              setGenerating(true);
              try {
                const result = await stockApi.generateMissingBarcodes();
                toast({ title: "Barcodes", description: result.message || "Done" });
                onChanged();
              } catch (error: any) {
                toast({
                  title: "Could not generate barcodes",
                  description: error.message,
                  variant: "destructive",
                });
              } finally {
                setGenerating(false);
              }
            }}
          >
            {generating ? "Generating…" : "Generate missing barcodes"}
          </Button>
        </div>
      </CardContent>
    </PanelShell>
  );
}

function CreateProductPanel({
  onClose,
  onChanged,
  categoryOptions,
  branches,
  manufacturers,
}: {
  onClose: () => void;
  onChanged: () => void;
  categoryOptions: Option[];
  branches: Branch[];
  manufacturers: Manufacturer[];
}) {
  const { toast } = useToast();
  const [form, setForm] = useState(emptyProductForm);
  const [branchId, setBranchId] = useState("");
  const [image, setImage] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  const isPhysical = form.productType === "physical";
  const set = <K extends keyof ReturnType<typeof emptyProductForm>>(
    key: K,
    value: ReturnType<typeof emptyProductForm>[K],
  ) => setForm((prev) => ({ ...prev, [key]: value }));

  const submit = async () => {
    if (!form.name.trim() || !form.category) {
      toast({
        title: "Missing details",
        description: "Enter a product name and choose a category.",
        variant: "destructive",
      });
      return;
    }
    if (
      branches.length > 0 &&
      Number(form.currentQuantity || 0) > 0 &&
      !branchId
    ) {
      toast({
        title: "Branch required",
        description: "Select the branch for initial stock.",
        variant: "destructive",
      });
      return;
    }

    const body = new FormData();
    body.append("name", form.name);
    body.append("category", form.category);
    body.append("buyingPrice", String(form.startingPrice));
    body.append("sellingPrice", String(form.sellingPrice));
    body.append("minAlertQuantity", String(form.minAlertQuantity));
    body.append("currentQuantity", String(form.currentQuantity || 0));
    body.append("isOutsourced", String(form.isOutsourced));
    body.append("taxable", String(form.taxable));
    body.append("taxRate", String(form.taxRate || 16));
    body.append("expiryEnabled", String(form.expiryEnabled));
    body.append("expiryDate", form.expiryDate || "");
    body.append("expiryReminderDays", String(form.expiryReminderDays || 0));
    body.append("productType", form.productType);
    body.append("isRecurring", String(form.isRecurring));
    body.append("intervalDays", String(form.intervalDays || 0));
    body.append("manufacturer", form.manufacturer === "none" ? "" : form.manufacturer);
    body.append("branchId", branchId || "");
    body.append("description", form.description || "");
    body.append("sku", isPhysical ? form.sku : "");
    body.append("manufacturerBarcode", isPhysical ? form.manufacturerBarcode : "");
    body.append("batchNumber", isPhysical ? form.batchNumber : "");
    if (image) body.append("image", image);

    setSaving(true);
    try {
      const response = await fetch(`${API_URL}/api/stock/products`, {
        method: "POST",
        headers: { Authorization: `Bearer ${getToken()}` },
        body,
      });
      const result = await parseResponse<{ success: boolean; message?: string }>(
        response,
      );
      if (!result.response.ok) {
        toast({
          title: "Product Error",
          description: result.errorMessage || "Failed to create product",
          variant: "destructive",
        });
        return;
      }
      setForm(emptyProductForm());
      setImage(null);
      setBranchId("");
      toast({ title: "Success", description: "Product created" });
      onChanged();
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <PanelShell
      title="Create Product"
      description="Add a physical product or a service. Batch numbers stay in inventory, not on quotes or invoices."
      onClose={onClose}
    >
      <CardContent className="space-y-5 pt-4">
        <div className="grid grid-cols-2 gap-2 sm:inline-grid sm:w-auto">
          {(["physical", "service"] as const).map((type) => (
            <button
              key={type}
              type="button"
              onClick={() => set("productType", type)}
              className={`rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${
                form.productType === type
                  ? "border-primary bg-primary/10 text-foreground"
                  : "text-muted-foreground hover:bg-muted"
              }`}
            >
              {type === "physical" ? "Physical Product" : "Professional Service"}
            </button>
          ))}
        </div>

        <div className="space-y-3">
          <SectionTitle>Details</SectionTitle>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <div className="sm:col-span-2 lg:col-span-1">
              <Label>Name *</Label>
              <Input
                value={form.name}
                onChange={(event) => set("name", event.target.value)}
                autoFocus
              />
            </div>
            <div>
              <Label>Category *</Label>
              <Select
                value={form.category}
                onValueChange={(value) => set("category", value)}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Select category" />
                </SelectTrigger>
                <SelectContent>
                  {categoryOptions.map((category) => (
                    <SelectItem key={category.id} value={category.id}>
                      {category.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label>Manufacturer / Source</Label>
              <Select
                value={form.manufacturer || "none"}
                onValueChange={(value) => set("manufacturer", value)}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Select source" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">None</SelectItem>
                  {manufacturers.map((m) => (
                    <SelectItem key={m._id} value={m._id}>
                      {m.companyName}
                      {m.type ? ` (${m.type})` : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        </div>

        {isPhysical ? (
          <div className="space-y-3">
            <SectionTitle>Identification</SectionTitle>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <div>
                <Label>SKU (optional)</Label>
                <Input
                  value={form.sku}
                  onChange={(event) => set("sku", event.target.value)}
                  placeholder="Auto-generated on save"
                />
              </div>
              <div>
                <Label>Batch Number</Label>
                <Input
                  value={form.batchNumber}
                  onChange={(event) => set("batchNumber", event.target.value)}
                  placeholder="Lot / batch identifier"
                />
              </div>
              <div>
                <Label>Manufacturer barcode (optional)</Label>
                <Input
                  value={form.manufacturerBarcode}
                  onChange={(event) =>
                    set("manufacturerBarcode", event.target.value)
                  }
                  placeholder="Supplier EAN / UPC"
                />
              </div>
            </div>
          </div>
        ) : null}

        <div className="space-y-3">
          <SectionTitle>Pricing & stock</SectionTitle>
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            <div>
              <Label>Buying Price</Label>
              <Input
                type="number"
                inputMode="decimal"
                min="0"
                value={form.startingPrice}
                onChange={(event) => set("startingPrice", event.target.value)}
              />
            </div>
            <div>
              <Label>Selling Price</Label>
              <Input
                type="number"
                inputMode="decimal"
                min="0"
                value={form.sellingPrice}
                onChange={(event) => set("sellingPrice", event.target.value)}
              />
            </div>
            <div>
              <Label>Min. Alert Qty</Label>
              <Input
                type="number"
                inputMode="numeric"
                min="0"
                value={form.minAlertQuantity}
                onChange={(event) => set("minAlertQuantity", event.target.value)}
              />
            </div>
            <div>
              <Label>Initial Stock</Label>
              <Input
                type="number"
                inputMode="numeric"
                min="0"
                value={form.currentQuantity}
                onChange={(event) => set("currentQuantity", event.target.value)}
              />
            </div>
            {branches.length > 0 && Number(form.currentQuantity || 0) > 0 ? (
              <div className="col-span-2">
                <Label>Branch for initial stock</Label>
                <Select
                  value={branchId || "none"}
                  onValueChange={(value) =>
                    setBranchId(value === "none" ? "" : value)
                  }
                >
                  <SelectTrigger>
                    <SelectValue placeholder="Select branch" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">Select branch</SelectItem>
                    {branches.map((branch) => (
                      <SelectItem key={branch._id} value={branch._id}>
                        {branch.name}
                        {branch.code ? ` (${branch.code})` : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}
          </div>
        </div>

        <div className="space-y-3">
          <SectionTitle>Description & image</SectionTitle>
          <div className="grid gap-4 lg:grid-cols-[2fr_1fr]">
            <Textarea
              placeholder="Description or scope of work (optional)"
              value={form.description}
              onChange={(event) => set("description", event.target.value)}
              rows={3}
            />
            <div>
              <Label>Product Image (optional)</Label>
              <Input
                type="file"
                accept="image/*"
                onChange={(event) => setImage(event.target.files?.[0] || null)}
              />
            </div>
          </div>
        </div>

        {form.productType === "service" ? (
          <div className="flex flex-col gap-3 rounded-lg border bg-muted/30 p-3 sm:flex-row sm:items-center sm:gap-6">
            <label className="flex cursor-pointer items-center gap-2">
              <Checkbox
                checked={form.isRecurring}
                onCheckedChange={(value) => set("isRecurring", Boolean(value))}
              />
              <span className="text-sm font-medium">
                Recurring service (maintenance / renewing)
              </span>
            </label>
            {form.isRecurring ? (
              <div className="flex items-center gap-2">
                <Label className="mt-0">Renew every</Label>
                <Input
                  type="number"
                  className="w-20"
                  value={form.intervalDays}
                  onChange={(event) => set("intervalDays", event.target.value)}
                />
                <span className="text-xs text-muted-foreground">days</span>
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="space-y-3 rounded-lg border p-3">
          <SectionTitle>Options</SectionTitle>
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={form.isOutsourced}
                onCheckedChange={(value) => set("isOutsourced", Boolean(value))}
              />
              <span>Outsourced product</span>
            </label>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={form.taxable}
                onCheckedChange={(value) => set("taxable", Boolean(value))}
              />
              <span>Taxable (VAT)</span>
            </label>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={form.expiryEnabled}
                onCheckedChange={(value) =>
                  setForm((prev) => ({
                    ...prev,
                    expiryEnabled: Boolean(value),
                    expiryDate: value ? prev.expiryDate : "",
                  }))
                }
              />
              <span>Expiry checker</span>
            </label>
          </div>
          {form.taxable || form.expiryEnabled ? (
            <div className="grid gap-4 sm:grid-cols-3">
              {form.taxable ? (
                <div>
                  <Label>Tax rate (%)</Label>
                  <Input
                    type="number"
                    min={0}
                    max={100}
                    value={form.taxRate}
                    onChange={(event) => set("taxRate", event.target.value)}
                  />
                </div>
              ) : null}
              {form.expiryEnabled ? (
                <>
                  <div>
                    <Label>Expiry Date</Label>
                    <Input
                      type="date"
                      value={form.expiryDate}
                      onChange={(event) => set("expiryDate", event.target.value)}
                    />
                  </div>
                  <div>
                    <Label>Remind days before</Label>
                    <Input
                      type="number"
                      min="0"
                      value={form.expiryReminderDays}
                      onChange={(event) =>
                        set("expiryReminderDays", event.target.value)
                      }
                    />
                  </div>
                </>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="flex flex-col-reverse gap-2 border-t pt-4 sm:flex-row sm:justify-end">
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="button" onClick={() => void submit()} disabled={saving}>
            {saving ? "Creating…" : "Create Product"}
          </Button>
        </div>
      </CardContent>
    </PanelShell>
  );
}

function BulkUploadPanel({
  onClose,
  onChanged,
  branches,
}: {
  onClose: () => void;
  onChanged: () => void;
  branches: Branch[];
}) {
  const { toast } = useToast();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  const [branchId, setBranchId] = useState("");

  const upload = async (file: File) => {
    try {
      setUploading(true);
      const body = new FormData();
      body.append("file", file);
      if (branchId) body.append("branchId", branchId);
      const response = await fetch(`${API_URL}/api/stock/products/bulk`, {
        method: "POST",
        headers: { Authorization: `Bearer ${getToken()}` },
        body,
      });
      const rawText = await response.text();
      let payload: {
        message?: string;
        data?: { errorCount?: number; errors?: string[] };
      } | null = null;
      if (rawText.trim()) {
        try {
          payload = JSON.parse(rawText);
        } catch {
          throw new Error(
            response.ok
              ? "Server returned an invalid response"
              : rawText.slice(0, 180) || `Upload failed (HTTP ${response.status})`,
          );
        }
      } else {
        throw new Error(
          response.ok
            ? "Server returned an empty response"
            : `Upload failed (HTTP ${response.status})`,
        );
      }
      if (!response.ok) {
        throw new Error(payload?.message || `Upload failed (HTTP ${response.status})`);
      }
      const errorCount = Number(payload?.data?.errorCount || 0);
      const errors = payload?.data?.errors || [];
      toast({
        title: payload?.message || "Upload complete",
        description:
          errorCount > 0
            ? errors.slice(0, 3).join(" · ") || `${errorCount} row(s) had errors`
            : undefined,
        variant: errorCount > 0 ? "destructive" : undefined,
      });
      onChanged();
    } catch (err: any) {
      toast({
        title: "Upload failed",
        description: err?.message || String(err),
        variant: "destructive",
      });
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  return (
    <PanelShell
      title="Bulk Upload Products"
      description="Import many products from a CSV file."
      onClose={onClose}
    >
      <CardContent className="space-y-4 pt-4">
        <p className="text-sm text-muted-foreground">
          Required columns:{" "}
          <strong className="text-foreground">
            Product Name, Category, Buying Price, Selling Price, Current Quantity
          </strong>
          . Optional: Batch Number.
          {branches.length > 0
            ? " Choose a branch only when rows include stock quantities."
            : ""}
        </p>
        {branches.length > 0 ? (
          <div className="max-w-sm">
            <Label>Branch for uploaded stock</Label>
            <Select
              value={branchId || "none"}
              onValueChange={(value) => setBranchId(value === "none" ? "" : value)}
            >
              <SelectTrigger>
                <SelectValue placeholder="Select branch" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Select branch</SelectItem>
                {branches.map((branch) => (
                  <SelectItem key={branch._id} value={branch._id}>
                    {branch.name}
                    {branch.code ? ` (${branch.code})` : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          <input
            ref={fileRef}
            type="file"
            accept=".csv"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void upload(file);
            }}
          />
          <Button
            type="button"
            onClick={() => fileRef.current?.click()}
            disabled={uploading}
          >
            <Upload className="h-4 w-4" />
            {uploading ? "Uploading…" : "Upload CSV"}
          </Button>
          <a
            className="text-sm text-primary underline"
            href="/static/sample-products.csv"
            download
          >
            Download sample CSV
          </a>
        </div>
      </CardContent>
    </PanelShell>
  );
}

const PANELS: Array<{ id: Panel; label: string; icon: typeof Barcode }> = [
  { id: "create", label: "Create Product", icon: PackagePlus },
  { id: "barcodes", label: "Barcodes", icon: Barcode },
  { id: "bulk", label: "Bulk Upload", icon: Upload },
];

export const AddInventoryTools = memo(function AddInventoryTools({
  primaryColor,
  categoryOptions,
  branches,
  manufacturers,
  onProductScanned,
  onChanged,
}: {
  primaryColor: string;
  categoryOptions: Option[];
  branches: Branch[];
  manufacturers: Manufacturer[];
  onProductScanned: (product: ScannedStockProduct) => void;
  onChanged: () => void;
}) {
  const [panel, setPanel] = useState<Panel | null>(null);
  const close = () => setPanel(null);

  return (
    <>
      <div
        className="rounded-2xl border px-4 py-3 shadow-sm"
        style={{
          borderColor: "var(--brand-header-border)",
          background: "var(--brand-header-bg)",
        }}
      >
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="space-y-0.5">
            <p
              className="text-sm font-medium tracking-wide"
              style={{ color: primaryColor }}
            >
              Inventory
            </p>
            <h1 className="text-xl font-semibold tracking-tight text-foreground">
              Add Inventory
            </h1>
            <p className="text-sm text-muted-foreground">
              Receive stock below. Open product, barcode, or upload tools only when
              you need them.
            </p>
          </div>
          <div className="grid grid-cols-3 gap-2 sm:flex sm:flex-wrap">
            {PANELS.map(({ id, label, icon: Icon }) => {
              const active = panel === id;
              return (
                <Button
                  key={id}
                  type="button"
                  variant={active ? "default" : "outline"}
                  aria-expanded={active}
                  onClick={() => setPanel((current) => (current === id ? null : id))}
                  style={
                    active
                      ? { backgroundColor: primaryColor, borderColor: primaryColor }
                      : undefined
                  }
                  className={`h-auto min-h-10 flex-col gap-1 px-2 py-2 text-xs sm:h-10 sm:flex-row sm:px-4 sm:text-sm ${
                    active ? "text-white hover:opacity-90" : ""
                  }`}
                >
                  <Icon className="h-4 w-4" />
                  <span className="leading-tight">{label}</span>
                  <ChevronDown
                    className={`hidden h-4 w-4 transition-transform sm:block ${active ? "rotate-180" : ""}`}
                  />
                </Button>
              );
            })}
          </div>
        </div>
      </div>

      {panel === "create" ? (
        <CreateProductPanel
          onClose={close}
          onChanged={onChanged}
          categoryOptions={categoryOptions}
          branches={branches}
          manufacturers={manufacturers}
        />
      ) : null}
      {panel === "barcodes" ? (
        <BarcodesPanel
          onClose={close}
          onProductScanned={onProductScanned}
          onChanged={onChanged}
        />
      ) : null}
      {panel === "bulk" ? (
        <BulkUploadPanel onClose={close} onChanged={onChanged} branches={branches} />
      ) : null}
    </>
  );
});
