import { db } from "../db";
import { getStockMap } from "./inventory";
import { getPoLineStatsBulk } from "./purchasing";
import { toEurCents } from "@/lib/money";

// ============================================================
// Zahlen für die Produktliste – alles aus dem, was ohnehin gebucht wird:
// Ø EK aus allen Zugängen, Verkauft aus den Abgängen, Ø VK + Marge
// aus Verkäufen mit Preis (Buchungsliste, Lexware, Verkauf-Dialog).
// ============================================================

const OPEN_PO_STATUSES = ["ORDERED", "CONFIRMED", "PARTIALLY_SHIPPED", "SHIPPED", "PARTIALLY_RECEIVED"];
const SALE_TYPES = ["ADJUSTMENT", "CUSTOMER_SHIPMENT"];

export type ProductListStats = {
  onHand: number;
  incoming: number;
  avgCostCents: number | null; // Ø EK netto aller Zugänge
  soldQty: number;
  avgPriceCents: number | null; // Ø VK netto der Verkäufe mit Preis
  profitCents: number | null; // Gewinn der Verkäufe mit Preis (VK − EK der verkauften Stücke)
  marginPct: number | null; // Gewinn / Umsatz
};

export async function getProductListStats(): Promise<Map<string, ProductListStats>> {
  const [stock, lots, sales, openPos, poLines] = await Promise.all([
    getStockMap(),
    db.purchaseLot.findMany({ select: { productId: true, qtyReceived: true, landedUnitCostEurCents: true } }),
    db.inventoryTransaction.findMany({
      where: { qty: { lt: 0 }, type: { in: SALE_TYPES } },
      select: { id: true, productId: true, qty: true, unitPriceCents: true },
    }),
    db.purchaseOrder.findMany({ where: { status: { in: OPEN_PO_STATUSES } }, select: { id: true } }),
    db.purchaseOrderLine.findMany({
      where: { purchaseOrder: { status: { not: "CANCELLED" } }, qtyOrdered: { gt: 0 } },
      select: { productId: true, qtyOrdered: true, lineTotalCents: true, purchaseOrder: { select: { fxRate: true } } },
    }),
  ]);
  const pricedIds = sales.filter((s) => s.unitPriceCents != null).map((s) => s.id);
  const [consumptions, poStats] = await Promise.all([
    pricedIds.length
      ? db.lotConsumption.findMany({
          where: { inventoryTransactionId: { in: pricedIds } },
          select: { inventoryTransactionId: true, qty: true, unitCostEurCents: true },
        })
      : Promise.resolve([]),
    getPoLineStatsBulk(openPos.map((p) => p.id)),
  ]);

  const map = new Map<string, ProductListStats>();
  const get = (id: string) => {
    let e = map.get(id);
    if (!e) {
      e = {
        onHand: stock.get(id)?.onHand ?? 0,
        incoming: 0,
        avgCostCents: null,
        soldQty: 0,
        avgPriceCents: null,
        profitCents: null,
        marginPct: null,
      };
      map.set(id, e);
    }
    return e;
  };

  const cost = new Map<string, { qty: number; value: number }>();
  for (const l of lots) {
    const c = cost.get(l.productId) ?? { qty: 0, value: 0 };
    c.qty += l.qtyReceived;
    c.value += l.qtyReceived * l.landedUnitCostEurCents;
    cost.set(l.productId, c);
  }
  for (const [id, c] of cost) if (c.qty > 0) get(id).avgCostCents = Math.round(c.value / c.qty);
  // Noch nichts im Lager gewesen (nur vorbestellt): Ø EK aus den Vorbestellungen
  const poCost = new Map<string, { qty: number; value: number }>();
  for (const l of poLines) {
    if (cost.has(l.productId)) continue;
    const c = poCost.get(l.productId) ?? { qty: 0, value: 0 };
    c.qty += l.qtyOrdered;
    c.value += toEurCents(l.lineTotalCents, l.purchaseOrder.fxRate);
    poCost.set(l.productId, c);
  }
  for (const [id, c] of poCost) get(id).avgCostCents = Math.round(c.value / c.qty);

  const cogsByTxn = new Map<string, number>();
  for (const c of consumptions) {
    if (!c.inventoryTransactionId) continue;
    cogsByTxn.set(c.inventoryTransactionId, (cogsByTxn.get(c.inventoryTransactionId) ?? 0) + c.qty * c.unitCostEurCents);
  }
  const revenue = new Map<string, { qty: number; revenue: number; cogs: number }>();
  for (const s of sales) {
    const e = get(s.productId);
    e.soldQty += -s.qty;
    if (s.unitPriceCents == null) continue;
    const r = revenue.get(s.productId) ?? { qty: 0, revenue: 0, cogs: 0 };
    r.qty += -s.qty;
    r.revenue += -s.qty * s.unitPriceCents;
    r.cogs += cogsByTxn.get(s.id) ?? 0;
    revenue.set(s.productId, r);
  }
  for (const [id, r] of revenue) {
    if (r.qty <= 0) continue;
    const e = get(id);
    e.avgPriceCents = Math.round(r.revenue / r.qty);
    e.profitCents = r.revenue - r.cogs;
    e.marginPct = r.revenue > 0 ? (r.revenue - r.cogs) / r.revenue : null;
  }

  for (const list of poStats.values()) {
    for (const s of list) {
      const open = Math.max(0, s.ordered - s.arrived);
      if (open > 0) get(s.productId).incoming += open;
    }
  }
  return map;
}
