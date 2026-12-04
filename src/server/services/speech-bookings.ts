import { z } from "zod/v4";
import { db } from "../db";
import { getStockMap } from "./inventory";
import { getPoLineStatsBulk } from "./purchasing";
import { understandTextWithClaude } from "./pdf-extract";

// ============================================================
// Spracheingabe fürs Lager: Elia sagt, was rein- und rausgeht,
// Claude macht daraus Zeilen im Format der Buchungsliste.
// Gebucht wird erst nach Vorschau und Klick (wie bei der Liste).
// ============================================================

const OPEN_PO_STATUSES = ["ORDERED", "CONFIRMED", "PARTIALLY_SHIPPED", "SHIPPED", "PARTIALLY_RECEIVED"];

const Schema = z.object({
  zeilen: z
    .array(
      z.object({
        produkt: z
          .string()
          .describe("Produktname exakt aus der Produktliste; nur wenn wirklich nichts passt, ein neuer kurzer Name"),
        menge: z.number().int().describe("Stückzahl: negativ = geht raus (Verkauf/Abgang), positiv = Zugang oder Ware unterwegs"),
        ekNetto: z
          .number()
          .nullable()
          .describe("Preis netto je Stück in EUR, nur wenn genannt: bei Zugängen der Einkaufspreis, bei Verkäufen der Verkaufspreis"),
        notiz: z
          .string()
          .describe("Kurz, z. B. „Verkauf RE1001 Kunde A“ oder „Einkauf Lieferant B R-77“ oder „kommt · Lieferant B R-78“; Rechnungsnummern übernehmen, wenn genannt"),
      })
    )
    .describe("Lagerbuchungen"),
  vorbestellungenAngekommen: z
    .array(z.string())
    .describe("Nur unklare Ankünfte (Lieferant/Vorbestellung nicht eindeutig): Lieferant, Rechnung, Produkt, Menge"),
  rueckfragen: z.array(z.string()).describe("Was unklar ist, z. B. unbekanntes Produkt oder fehlender Einkaufspreis"),
});

const eur = (v: number) => v.toLocaleString("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export async function speechToBookings(ansage: string): Promise<{ text: string; hinweise: string[] }> {
  const [products, stock, openPos] = await Promise.all([
    db.product.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    getStockMap(),
    db.purchaseOrder.findMany({
      where: { status: { in: OPEN_PO_STATUSES } },
      include: { supplier: true, lines: { include: { product: { select: { name: true } } } } },
    }),
  ]);
  const stats = await getPoLineStatsBulk(openPos.map((po) => po.id));
  const preorders: string[] = [];
  for (const po of openPos) {
    for (const l of po.lines) {
      const arrived = (stats.get(po.id) ?? []).find((s) => s.poLineId === l.id)?.arrived ?? 0;
      const open = l.qtyOrdered - arrived;
      if (open > 0) preorders.push(`${po.supplier.name} ${po.supplierOrderNumber ?? ""}: ${open} × ${l.product.name}`);
    }
  }
  const productList = products.map((p) => `${p.name} (im Lager: ${stock.get(p.id)?.onHand ?? 0})`).join("\n");

  const instruction =
    "Du führst das Lager von Elias Sammelkarten-Großhandel. Wandle seine gesprochene Ansage in Lagerbuchungen um.\n" +
    "Regeln:\n" +
    "- Verkauf, „raus“, „geht an“, „verschickt“ → negative Menge, mit VK netto je Stück, wenn genannt. Einkauf direkt ins Lager → positive Menge mit EK netto je Stück, wenn genannt.\n" +
    "- Neu gekauft, aber noch unterwegs („kommt“, „unterwegs“, „on the way“) → positive Menge mit EK, Notiz beginnt mit „kommt · <Großhändler> <Rechnungsnummer>“. Das wird eine Vorbestellung, kein Bestand.\n" +
    "- Ware aus einer offenen Vorbestellung, die angekommen ist → positive Menge ohne Preis, Notiz „angekommen · <Großhändler> <Rechnungsnummer>“ (Nummer weglassen, wenn nicht genannt – dann werden die ältesten Vorbestellungen abgehakt). Nur wenn unklar ist, welche Vorbestellung gemeint ist: unter vorbestellungenAngekommen eintragen.\n" +
    "- Produktnamen immer exakt aus der Produktliste übernehmen (Case und Box unterscheiden). Wenn nichts passt: neuer Name und Rückfrage.\n" +
    "- Preise netto in Euro. Nichts erfinden – fehlt etwas Wichtiges, eine kurze Rückfrage.\n" +
    "- Die Ansage ist diktiert: Namen von Lieferanten und Kunden können falsch erkannt sein – nimm den ähnlichsten bekannten Namen.\n\n" +
    `Produktliste:\n${productList}\n\nOffene Vorbestellungen:\n${preorders.join("\n") || "keine"}`;

  const out = await understandTextWithClaude(Schema, instruction, ansage);
  const text = out.zeilen
    .filter((z) => z.menge !== 0 && z.produkt.trim())
    .map(
      (z) =>
        `${z.produkt.replace(/;/g, ",").trim()}; ${z.menge > 0 ? "+" : ""}${z.menge}; ${
          z.ekNetto != null && z.ekNetto > 0 ? eur(z.ekNetto) : ""
        }; ${z.notiz.replace(/;/g, ",").trim()}`
    )
    .join("\n");
  return {
    text,
    hinweise: [
      ...out.vorbestellungenAngekommen.map((a) => `Unter Vorbestellungen abhaken: ${a}`),
      ...out.rueckfragen,
    ],
  };
}
