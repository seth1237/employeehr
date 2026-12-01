"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import {
  LayoutGrid,
  Plus,
  Printer,
  Search,
  Warehouse as WarehouseIcon,
} from "lucide-react";
import { PageLoadingSkeleton, EmptyState } from "@/components/admin/ui/page-states";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { stockApi } from "@/lib/api";
import { BarcodeScanField } from "@/components/stock/barcode-scan-field";
import { printBinLabels } from "@/components/stock/barcode-print";

const WarehouseCanvas = dynamic(
  () =>
    import("./warehouse-management").then((mod) => ({
      default: mod.WarehouseCanvas,
    })),
  {
    ssr: false,
    loading: () => (
      <div className="h-[620px] animate-pulse rounded-xl bg-muted" />
    ),
  },
);

type Warehouse = {
  _id: string;
  name: string;
  rows: number;
  cols: number;
  cellPrefix?: string;
  description?: string;
  layoutObjects?: any[];
};

type WarehouseBin = {
  _id: string;
  name: string;
  code: string;
  locationType?: string;
  branchId?: string;
  occupancyQty?: number;
  occupancyProducts?: number;
};

const BIN_PAGE_SIZE = 10;

export function WmsPage() {
  const { toast } = useToast();
  const [loading, setLoading] = useState(true);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [selectedWarehouseId, setSelectedWarehouseId] = useState("");
  const [bins, setBins] = useState<WarehouseBin[]>([]);
  const [binsLoading, setBinsLoading] = useState(false);
  const [tab, setTab] = useState("operations");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [showCreate, setShowCreate] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newRows, setNewRows] = useState("10");
  const [newCols, setNewCols] = useState("10");
  const [putawayProduct, setPutawayProduct] = useState<any>(null);
  const [putawayMessage, setPutawayMessage] = useState("");

  const selectedWarehouse = warehouses.find(
    (warehouse) => warehouse._id === selectedWarehouseId,
  );

  const loadWarehouses = useCallback(async () => {
    try {
      const result = await stockApi.getWarehouses();
      const list = result.data || [];
      setWarehouses(list);
      setSelectedWarehouseId((current) => current || list[0]?._id || "");
    } catch (error: any) {
      toast({
        title: "Could not load warehouses",
        description: error?.message || "Try again",
        variant: "destructive",
      });
    } finally {
      setLoading(false);
    }
  }, [toast]);

  const loadBins = useCallback(
    async (warehouseId: string) => {
      if (!warehouseId) {
        setBins([]);
        return;
      }
      setBinsLoading(true);
      try {
        const result = await stockApi.getWarehouseBins(warehouseId);
        setBins(result.data || []);
      } catch (error: any) {
        setBins([]);
        toast({
          title: "Could not load bins",
          description: error?.message || "Try again",
          variant: "destructive",
        });
      } finally {
        setBinsLoading(false);
      }
    },
    [toast],
  );

  useEffect(() => {
    void loadWarehouses();
  }, [loadWarehouses]);

  useEffect(() => {
    if (!selectedWarehouseId) {
      setBins([]);
      return;
    }
    void loadBins(selectedWarehouseId);
  }, [loadBins, selectedWarehouseId]);

  useEffect(() => {
    setPage(1);
  }, [search, selectedWarehouseId]);

  const filteredBins = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return bins;
    return bins.filter((bin) => {
      return (
        bin.code.toLowerCase().includes(q) ||
        bin.name.toLowerCase().includes(q) ||
        String(bin.locationType || "").toLowerCase().includes(q)
      );
    });
  }, [bins, search]);

  const totalPages = Math.max(1, Math.ceil(filteredBins.length / BIN_PAGE_SIZE));
  const pageRows = filteredBins.slice(
    (page - 1) * BIN_PAGE_SIZE,
    page * BIN_PAGE_SIZE,
  );
  const occupiedCount = bins.filter((bin) => Number(bin.occupancyQty || 0) > 0)
    .length;
  const unitCount = bins.reduce(
    (sum, bin) => sum + Number(bin.occupancyQty || 0),
    0,
  );

  const handleCreateWarehouse = async () => {
    if (!newName.trim()) {
      toast({ title: "Warehouse name is required", variant: "destructive" });
      return;
    }
    const rows = Number(newRows) || 10;
    const cols = Number(newCols) || 10;
    setCreating(true);
    try {
      const result = await stockApi.createWarehouse({
        name: newName.trim(),
        rows,
        cols,
        layoutObjects: [],
      });
      const created = result.data;
      setWarehouses((prev) => [...prev, created]);
      setSelectedWarehouseId(created._id);
      setShowCreate(false);
      setNewName("");
      setNewRows("10");
      setNewCols("10");
      toast({ title: "Warehouse created" });
    } catch (error: any) {
      toast({
        title: "Could not create warehouse",
        description: error?.message || "Try again",
        variant: "destructive",
      });
    } finally {
      setCreating(false);
    }
  };

  if (loading) {
    return <PageLoadingSkeleton title="Loading warehouse" rows={6} />;
  }

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Inventory
        </p>
        <h1 className="text-2xl font-bold">Warehouse management</h1>
        <p className="text-sm text-muted-foreground">
          Scan products onto bins. Open Design only when the floor layout
          changes.
        </p>
      </div>

      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <CardTitle className="flex items-center gap-2 text-base">
            <WarehouseIcon className="h-4 w-4" />
            Warehouse
          </CardTitle>
          <div className="flex flex-wrap items-center gap-2">
            {warehouses.length ? (
              <Select
                value={selectedWarehouseId}
                onValueChange={setSelectedWarehouseId}
              >
                <SelectTrigger className="w-[220px]">
                  <SelectValue placeholder="Select a warehouse" />
                </SelectTrigger>
                <SelectContent>
                  {warehouses.map((warehouse) => (
                    <SelectItem key={warehouse._id} value={warehouse._id}>
                      {warehouse.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}
            <Button
              type="button"
              variant="outline"
              onClick={() => setShowCreate((open) => !open)}
            >
              <Plus className="h-4 w-4" />
              New warehouse
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={!bins.length}
              onClick={() => {
                const printable = bins.filter((bin) => bin.code);
                void printBinLabels(printable);
              }}
            >
              <Printer className="h-4 w-4" />
              Print bin labels
            </Button>
          </div>
        </CardHeader>
        {showCreate ? (
          <CardContent className="grid gap-3 sm:grid-cols-[1fr_100px_100px_auto] border-t pt-4">
            <div className="space-y-1">
              <Label htmlFor="wms-name">Name</Label>
              <Input
                id="wms-name"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Main warehouse"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="wms-rows">Rows</Label>
              <Input
                id="wms-rows"
                type="number"
                min={1}
                max={100}
                value={newRows}
                onChange={(e) => setNewRows(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="wms-cols">Columns</Label>
              <Input
                id="wms-cols"
                type="number"
                min={1}
                max={100}
                value={newCols}
                onChange={(e) => setNewCols(e.target.value)}
              />
            </div>
            <div className="flex items-end gap-2">
              <Button
                type="button"
                onClick={handleCreateWarehouse}
                disabled={creating}
              >
                {creating ? "Creating…" : "Create"}
              </Button>
              <Button
                type="button"
                variant="ghost"
                onClick={() => setShowCreate(false)}
              >
                Cancel
              </Button>
            </div>
          </CardContent>
        ) : null}
      </Card>

      {!selectedWarehouse ? (
        <EmptyState
          icon={WarehouseIcon}
          title="No warehouse selected"
          description="Create a warehouse to start putaway and bin labels."
          actionLabel="New warehouse"
          onAction={() => setShowCreate(true)}
        />
      ) : (
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList>
            <TabsTrigger value="operations">Operations</TabsTrigger>
            <TabsTrigger value="design">Design</TabsTrigger>
          </TabsList>

          <TabsContent value="operations" className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-3">
              <Card>
                <CardContent className="pt-6">
                  <p className="text-xs text-muted-foreground">Bins</p>
                  <p className="text-2xl font-semibold">{bins.length}</p>
                </CardContent>
              </Card>
              <Card>
                <CardContent className="pt-6">
                  <p className="text-xs text-muted-foreground">Occupied</p>
                  <p className="text-2xl font-semibold">{occupiedCount}</p>
                </CardContent>
              </Card>
              <Card>
                <CardContent className="pt-6">
                  <p className="text-xs text-muted-foreground">Units on floor</p>
                  <p className="text-2xl font-semibold">{unitCount}</p>
                </CardContent>
              </Card>
            </div>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">Put away</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-4 md:grid-cols-2">
                <BarcodeScanField
                  label="Scan product"
                  onCode={async (code) => {
                    try {
                      const result = await stockApi.lookupProductByCode(
                        code,
                        "wms-putaway",
                      );
                      setPutawayProduct({ ...result.data, scannedCode: code });
                      setPutawayMessage(
                        `${result.data.name} ready — scan a bin`,
                      );
                    } catch (error: any) {
                      setPutawayProduct(null);
                      setPutawayMessage("");
                      toast({
                        title: "Unknown barcode",
                        description: error?.message || "Try another code",
                        variant: "destructive",
                      });
                    }
                  }}
                />
                <BarcodeScanField
                  label="Scan bin"
                  disabled={!putawayProduct}
                  onCode={async (code) => {
                    if (!putawayProduct) return;
                    try {
                      const result = await stockApi.scanPutaway({
                        productCode:
                          putawayProduct.sku ||
                          putawayProduct.barcode ||
                          putawayProduct.scannedCode,
                        locationCode: code,
                        warehouseId: selectedWarehouseId || undefined,
                        quantity: 1,
                      });
                      setPutawayMessage(result.message || "Put away");
                      await loadBins(selectedWarehouseId);
                    } catch (error: any) {
                      toast({
                        title: "Putaway failed",
                        description: error?.message || "Scan the bin again",
                        variant: "destructive",
                      });
                    }
                  }}
                />
                {putawayMessage ? (
                  <p className="md:col-span-2 text-sm text-muted-foreground">
                    {putawayMessage}
                  </p>
                ) : null}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <CardTitle className="flex items-center gap-2 text-base">
                  <LayoutGrid className="h-4 w-4" />
                  Bins
                </CardTitle>
                <div className="relative w-full sm:w-64">
                  <Search className="absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search code or name"
                    className="pl-8"
                  />
                </div>
              </CardHeader>
              <CardContent className="p-0">
                {binsLoading ? (
                  <p className="px-6 py-8 text-sm text-muted-foreground">
                    Loading bins…
                  </p>
                ) : pageRows.length === 0 ? (
                  <p className="px-6 py-8 text-sm text-muted-foreground">
                    No bins for this warehouse.
                  </p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead className="border-b bg-muted/40 text-left text-muted-foreground">
                        <tr>
                          <th className="px-4 py-3 font-medium">Code</th>
                          <th className="px-4 py-3 font-medium">Name</th>
                          <th className="px-4 py-3 font-medium">Type</th>
                          <th className="px-4 py-3 font-medium text-right">
                            Products
                          </th>
                          <th className="px-4 py-3 font-medium text-right">
                            Qty
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {pageRows.map((bin) => (
                          <tr key={bin._id} className="border-b last:border-0">
                            <td className="px-4 py-3 font-medium">{bin.code}</td>
                            <td className="px-4 py-3">{bin.name}</td>
                            <td className="px-4 py-3 capitalize text-muted-foreground">
                              {String(bin.locationType || "bin").replace(
                                /-/g,
                                " ",
                              )}
                            </td>
                            <td className="px-4 py-3 text-right">
                              {Number(bin.occupancyProducts || 0)}
                            </td>
                            <td className="px-4 py-3 text-right">
                              {Number(bin.occupancyQty || 0)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <div className="flex items-center justify-between border-t px-4 py-3 text-sm text-muted-foreground">
                  <span>
                    {filteredBins.length} of {bins.length} bins
                  </span>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={page <= 1}
                      onClick={() => setPage((current) => current - 1)}
                    >
                      Previous
                    </Button>
                    <span>
                      {page} / {totalPages}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={page >= totalPages}
                      onClick={() => setPage((current) => current + 1)}
                    >
                      Next
                    </Button>
                  </div>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="design">
            <Card>
              <CardHeader className="space-y-1">
                <CardTitle className="text-base">Floor layout</CardTitle>
                <p className="text-sm text-muted-foreground">
                  Hover a tool on the left to see what it does. Click and drag
                  on the floor to place it. The layout saves as you work.
                </p>
              </CardHeader>
              <CardContent className="p-0">
                <WarehouseCanvas
                  key={selectedWarehouse._id}
                  warehouse={selectedWarehouse}
                  initialObjects={selectedWarehouse.layoutObjects || []}
                  onSave={(objects) => {
                    setWarehouses((prev) =>
                      prev.map((warehouse) =>
                        warehouse._id === selectedWarehouse._id
                          ? { ...warehouse, layoutObjects: objects }
                          : warehouse,
                      ),
                    );
                  }}
                />
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}
