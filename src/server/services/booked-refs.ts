import { db } from "../db";
import { partMarker, refTokens } from "@/lib/booking-list";

/** „produktId|BELEGNUMMER“ (bei Teilbuchungen zusätzlich „|2/3“) der letzten 120 Tage – Schutz vor Doppelbuchung. */
export async function bookedRefs(): Promise<Set<string>> {
  const since = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000);
  const txs = await db.inventoryTransaction.findMany({
    where: { createdAt: { gte: since }, note: { not: null } },
    select: { productId: true, note: true },
  });
  const set = new Set<string>();
  for (const t of txs) {
    const part = partMarker(t.note);
    for (const token of refTokens(t.note)) {
      set.add(`${t.productId}|${token}`);
      if (part) set.add(`${t.productId}|${token}|${part}`); // Teilbuchungen „(2 von 3)“
    }
  }
  return set;
}
