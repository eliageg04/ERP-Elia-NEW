import { db } from "../db";
import { getPoLineStatsBulk } from "./purchasing";
import type { OpenOrderLine } from "@/lib/booking-list";

const OPEN_PO_STATUSES = ["ORDERED", "CONFIRMED", "PARTIALLY_SHIPPED", "SHIPPED", "PARTIALLY_RECEIVED"];

/** Offene Vorbestellungs-Positionen (für „angekommen“-Zeilen der Buchungsliste). */
export async function openOrderLines(): Promise<OpenOrderLine[]> {
  const pos = await db.purchaseOrder.findMany({
    where: { status: { in: OPEN_PO_STATUSES } },
    select: { id: true, supplierId: true, supplierOrderNumber: true, orderedAt: true, createdAt: true, lines: { select: { id: true, productId: true } } },
  });
  const stats = await getPoLineStatsBulk(pos.map((p) => p.id));
  const out: OpenOrderLine[] = [];
  for (const po of pos) {
    for (const s of stats.get(po.id) ?? []) {
      const open = s.ordered - s.arrived;
      if (open <= 0) continue;
      out.push({
        lineId: s.poLineId,
        purchaseOrderId: po.id,
        supplierId: po.supplierId,
        ref: po.supplierOrderNumber?.trim().toUpperCase() ?? null,
        productId: s.productId,
        open,
        orderedAt: (po.orderedAt ?? po.createdAt).toISOString(),
      });
    }
  }
  return out;
}

