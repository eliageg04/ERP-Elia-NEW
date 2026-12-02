import { db } from "../db";
import { refTokens } from "@/lib/booking-list";

/** „produktId|BELEGNUMMER“ aller Bewegungen der letzten 120 Tage (Schutz vor Doppelbuchung). */
export async function bookedRefs(): Promise<Set<string>> {
  const since = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000);
  const txs = await db.inventoryTransaction.findMany({
    where: { createdAt: { gte: since }, note: { not: null } },
    select: { productId: true, note: true },
  });
  const set = new Set<string>();
  for (const t of txs) for (const token of refTokens(t.note)) set.add(`${t.productId}|${token}`);
  return set;
}
