"use server";

import { db } from "../db";
import type { Prisma } from "@prisma/client";
import { requireRole } from "../auth";
import { AppError } from "../errors";
import { writeAudit } from "../audit";
import { getStockMap, postInbound, postOutbound } from "../services/inventory";
import { findOrCreateProduct } from "../services/matching";
import { orderRefKeys, refTokens, resolveBookings, type ParsedBooking } from "@/lib/booking-list";
import { postGoodsReceipt, recomputePoStatus } from "../services/purchasing";
import { openOrderLines } from "../services/open-order-lines";
import { nextNumber } from "../numbering";
import { bookedRefs } from "../services/booked-refs";
import { speechToBookings } from "../services/speech-bookings";
import { toUserMessage } from "../errors";
import { runAction, str, optStr, num } from "./helpers";
import type { ActionState } from "@/components/form";

type Tx = Parameters<Parameters<typeof db.$transaction>[0]>[0];

/** Eine Buchung ausführen: Abgang (Verkauf, teuerste zuerst; Preis = VK) oder Zugang (Preis = EK). */
async function book(
  tx: Tx,
  params: { productId: string; qty: number; unitCostCents: number | null; note: string; userId: string }
) {
  const product = await tx.product.findUniqueOrThrow({ where: { id: params.productId } });
  const note = params.note.trim() || (params.qty < 0 ? "Verkauf" : "Zugang");
  if (params.qty < 0) {
    await postOutbound(tx, {
      productId: product.id,
      qty: -params.qty,
      type: "ADJUSTMENT",
      refType: "BUCHUNG",
      note,
      userId: params.userId,
      unitPriceCents: params.unitCostCents, // bei Verkauf: VK netto je Stück (optional)
    });
  } else {
    await postInbound(tx, {
      productId: product.id,
      qty: params.qty,
      type: "RECEIPT",
      unitCostEurCents: params.unitCostCents,
      refType: "BUCHUNG",
      note,
      userId: params.userId,
    });
  }
  await writeAudit(
    {
      userId: params.userId,
      entityType: "PRODUCT",
      entityId: product.id,
      action: "CORRECTION",
      changes: [{ field: "qty", old: null, new: params.qty }],
      comment: `${params.qty > 0 ? "+" : ""}${params.qty} × ${product.name} · ${note}`,
    },
    tx
  );
}

async function bookingSuppliers() {
  return db.supplier.findMany({ where: { active: true }, select: { id: true, name: true, aliases: true } });
}

/** Rechnungsnummern vorhandener Vorbestellungen, je mit ihren Produkten (Schutz vor doppelten Zeilen). */
async function existingOrderRefs(): Promise<Set<string>> {
  const pos = await db.purchaseOrder.findMany({
    where: { supplierOrderNumber: { not: null }, status: { not: "CANCELLED" } },
    select: { supplierOrderNumber: true, lines: { select: { productId: true } } },
  });
  return orderRefKeys(pos);
}

async function bookingProducts() {
  const [products, stock] = await Promise.all([
    db.product.findMany({ select: { id: true, name: true, active: true }, orderBy: { name: "asc" } }),
    getStockMap(),
  ]);
  return products.map((p) => ({ id: p.id, name: p.name, onHand: stock.get(p.id)?.onHand ?? 0 }));
}

/** Großhändler aus einer „kommt“-Zeile: vorhandenen gleichen Namens nehmen, sonst anlegen. */
async function findOrCreateSupplier(tx: Prisma.TransactionClient, name: string): Promise<string> {
  const key = name.trim().toLowerCase();
  const all = await tx.supplier.findMany({ select: { id: true, name: true } });
  const hit = all.find((s) => s.name.trim().toLowerCase() === key);
  if (hit) return hit.id;
  const created = await tx.supplier.create({ data: { code: await nextNumber("SUP", tx), name: name.trim() } });
  return created.id;
}

/** Buchungsliste (eingefügter Text) komplett buchen – alles oder nichts. */
export async function bookListAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("STAFF");
    const text = str(formData, "text");
    if (!text) throw new AppError("Bitte zuerst die Buchungsliste einfügen.");
    const [products, booked, suppliers, orderRefs, openLines] = await Promise.all([
      bookingProducts(),
      bookedRefs(),
      bookingSuppliers(),
      existingOrderRefs(),
      openOrderLines(),
    ]);
    const rows: ParsedBooking[] = resolveBookings(text, products, booked, suppliers, orderRefs, openLines);
    if (rows.length === 0) throw new AppError("Keine Buchungszeile erkannt.");
    const bad = rows.filter((r) => r.error);
    if (bad.length > 0) {
      throw new AppError(
        `Noch nichts gebucht – bitte erst korrigieren: ` +
          bad.map((r) => `Zeile ${r.line} (${r.name}): ${r.error}`).join(" · ")
      );
    }
    await db.$transaction(
      async (tx) => {
        // Ware unterwegs → je Großhändler + Rechnung eine Vorbestellung
        const orders = new Map<string, { supplierId: string; ref: string | null; note: string; lines: ParsedBooking[] }>();
        for (const row of rows) {
          const productId = row.productId ?? (await findOrCreateProduct(tx, { name: row.name })).id;
          if (row.arrival) {
            // Lieferung angekommen: die Vorbestellungen abhaken (Wareneingang mit deren EK)
            const byPo = new Map<string, Array<{ poLineId: string; qtyReceived: number }>>();
            for (const a of row.arrival) {
              const items = byPo.get(a.purchaseOrderId) ?? [];
              items.push({ poLineId: a.lineId, qtyReceived: a.qty });
              byPo.set(a.purchaseOrderId, items);
            }
            for (const [purchaseOrderId, items] of byPo) {
              await postGoodsReceipt({ purchaseOrderId, items, userId: user.id }, tx);
            }
            continue;
          }
          if (row.incoming && (row.supplierId || (row.newSupplier && row.supplierName))) {
            const supplierId = row.supplierId ?? (await findOrCreateSupplier(tx, row.supplierName!));
            const ref = refTokens(row.note)[0] ?? null;
            const key = `${supplierId}|${ref ?? ""}`;
            const order = orders.get(key) ?? { supplierId, ref, note: row.note, lines: [] };
            order.lines.push({ ...row, productId });
            orders.set(key, order);
            continue;
          }
          await book(tx, { productId, qty: row.qty, unitCostCents: row.unitCostCents, note: row.note, userId: user.id });
        }
        for (const order of orders.values()) {
          // Gleiche Rechnung schon als Vorbestellung da (z. B. Rechnung geändert)? Dann dort ergänzen.
          const existing = order.ref
            ? await tx.purchaseOrder.findFirst({
                where: { supplierId: order.supplierId, supplierOrderNumber: order.ref, status: { not: "CANCELLED" } },
                include: { _count: { select: { lines: true } } },
              })
            : null;
          const po =
            existing ??
            (await tx.purchaseOrder.create({
              data: {
                orderNumber: await nextNumber("PO", tx),
                supplierId: order.supplierId,
                supplierOrderNumber: order.ref,
                status: "ORDERED",
                orderedAt: new Date(),
                paidAt: new Date(),
              },
            }));
          let position = existing?._count.lines ?? 0;
          for (const l of order.lines) {
            const product = await tx.product.findUniqueOrThrow({ where: { id: l.productId! } });
            await tx.purchaseOrderLine.create({
              data: {
                purchaseOrderId: po.id,
                productId: product.id,
                position: ++position,
                enteredQty: l.qty,
                enteredUnitId: product.baseUnitId,
                unitFactor: 1,
                qtyOrdered: l.qty,
                unitPriceCents: l.unitCostCents!,
                lineTotalCents: l.qty * l.unitCostCents!,
              },
            });
          }
          if (existing) await recomputePoStatus(tx, po.id, user.id);
          await writeAudit(
            {
              userId: user.id,
              entityType: "PURCHASE_ORDER",
              entityId: po.id,
              action: existing ? "UPDATE" : "CREATE",
              comment: `${existing ? "Nachtrag zu" : "Vorbestellung"} ${order.ref ?? po.orderNumber} aus Buchungsliste (${order.note})`,
            },
            tx
          );
        }
      },
      { timeout: 60_000 }
    );
  });
}

/** Einzelbuchung aus der Bestandsliste oder Produktseite: Verkauf (−) oder Zugang (+). */
export async function quickBookAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("STAFF");
    const productId = str(formData, "productId");
    const direction = str(formData, "direction"); // "out" | "in"
    const qty = Math.round(num(formData, "qty"));
    if (qty <= 0) throw new AppError("Bitte eine Menge größer 0 angeben.");
    const note = optStr(formData, "note") ?? "";
    const costRaw = optStr(formData, "unitCostCents");
    const unitCostCents = costRaw ? Math.round(Number(costRaw)) : null;
    // Preis: bei Zugang der EK (Pflicht), bei Verkauf der VK (optional, für die Marge)
    if (direction === "in" && (unitCostCents === null || unitCostCents <= 0)) {
      throw new AppError("Bitte den EK netto je Stück angeben – er bestimmt den Lagerwert.");
    }
    await db.$transaction(async (tx) => {
      await book(tx, {
        productId,
        qty: direction === "out" ? -qty : qty,
        unitCostCents,
        note,
        userId: user.id,
      });
    });
  });
}

/** Gesprochene Ansage → Zeilen für die Buchungsliste (noch nichts gebucht). */
export async function speechToBookingsAction(
  ansage: string
): Promise<{ text?: string; hinweise?: string[]; error?: string }> {
  try {
    await requireRole("STAFF");
    const t = ansage.trim();
    if (!t) return { error: "Bitte zuerst etwas sagen oder eintippen." };
    if (t.length > 4000) return { error: "Die Ansage ist zu lang – bitte in kleineren Teilen." };
    return await speechToBookings(t);
  } catch (err) {
    return { error: toUserMessage(err) };
  }
}
