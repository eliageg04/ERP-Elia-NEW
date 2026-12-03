"use server";

import { db } from "../db";
import { requireRole } from "../auth";
import { AppError } from "../errors";
import { writeAudit } from "../audit";
import { getStockMap, postInbound, postOutbound } from "../services/inventory";
import { findOrCreateProduct } from "../services/matching";
import { resolveBookings, type ParsedBooking } from "@/lib/booking-list";
import { bookedRefs } from "../services/booked-refs";
import { speechToBookings } from "../services/speech-bookings";
import { toUserMessage } from "../errors";
import { runAction, str, optStr, num } from "./helpers";
import type { ActionState } from "@/components/form";

type Tx = Parameters<Parameters<typeof db.$transaction>[0]>[0];

/** Eine Buchung ausführen: Abgang (Verkauf, teuerste zuerst) oder Zugang mit EK. */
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

async function bookingProducts() {
  const [products, stock] = await Promise.all([
    db.product.findMany({ select: { id: true, name: true, active: true }, orderBy: { name: "asc" } }),
    getStockMap(),
  ]);
  return products.map((p) => ({ id: p.id, name: p.name, onHand: stock.get(p.id)?.onHand ?? 0 }));
}

/** Buchungsliste (eingefügter Text) komplett buchen – alles oder nichts. */
export async function bookListAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("STAFF");
    const text = str(formData, "text");
    if (!text) throw new AppError("Bitte zuerst die Buchungsliste einfügen.");
    const rows: ParsedBooking[] = resolveBookings(text, await bookingProducts(), await bookedRefs());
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
        for (const row of rows) {
          const productId = row.productId ?? (await findOrCreateProduct(tx, { name: row.name })).id;
          await book(tx, { productId, qty: row.qty, unitCostCents: row.unitCostCents, note: row.note, userId: user.id });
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
