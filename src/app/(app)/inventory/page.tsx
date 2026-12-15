import Link from "next/link";
import { db } from "@/server/db";
import { getStockMap } from "@/server/services/inventory";
import { getPoLineStatsBulk } from "@/server/services/purchasing";
import { getInventoryValue } from "@/server/services/stats";
import { PageHeader, StatCard, Table, THead, Th, Td, Tr, LinkButton, EmptyState } from "@/components/ui";
import { formatEur, toEurCents } from "@/lib/money";
import { formatDate, formatNumber } from "@/lib/format";
import { OpeningStockForm } from "./opening-stock-form";
import { BookingListPanel, QuickBook } from "./booking";
import { bookedRefs } from "@/server/services/booked-refs";
import { openOrderLines } from "@/server/services/open-order-lines";
import { orderRefKeys } from "@/lib/booking-list";
import { getAiApiKey } from "@/server/services/pdf-extract";
import { TableSearch } from "@/components/table-search";
import { PoDeliveredButton } from "../purchase-orders/po-card-actions";

export const dynamic = "force-dynamic";
export const metadata = { title: "Bestand" };

const OPEN_PO_STATUSES = ["ORDERED", "CONFIRMED", "PARTIALLY_SHIPPED", "SHIPPED", "PARTIALLY_RECEIVED"];

type IncomingRow = {
  id: string;
  number: string;
  supplierName: string;
  orderedAt: Date | null;
  openUnits: number;
  openValueEur: number;
  products: string;
};

/** Offene Vorbestellungen: Ware, die noch kommt – mit „Angekommen“ direkt hier. */
function IncomingOrders({ rows }: { rows: IncomingRow[] }) {
  if (rows.length === 0) return null;
  return (
    <details className="mt-6 rounded-xl border border-border bg-surface">
      <summary className="cursor-pointer select-none px-4 py-3 text-sm font-semibold text-ink-secondary hover:bg-canvas/60">
        Kommt noch: {rows.length} {rows.length === 1 ? "Lieferung" : "Lieferungen"} offen
      </summary>
      <div className="flex flex-col divide-y divide-border border-t border-border">
        {rows.map((r) => (
          <div key={r.id} className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-2.5 text-sm">
            <Link href={`/purchase-orders/${r.id}`} className="min-w-[170px] hover:text-accent">
              <span className="font-medium">{r.number}</span>
              <span className="block text-xs text-ink-tertiary">{r.supplierName}</span>
            </Link>
            <span className="min-w-0 flex-1 text-xs text-ink-secondary">{r.products}</span>
            <span className="tnum text-xs text-ink-tertiary">{formatDate(r.orderedAt)}</span>
            <span className="tnum font-medium">{formatEur(r.openValueEur)}</span>
            <PoDeliveredButton poId={r.id} />
          </div>
        ))}
      </div>
    </details>
  );
}

export default async function InventoryPage({
  searchParams,
}: {
  searchParams: Promise<{ all?: string; buchen?: string }>;
}) {
  const params = await searchParams;
  const showAll = params.all === "1";

  const [inventoryValue, stockMap, lots, products, openPos] = await Promise.all([
    getInventoryValue(),
    getStockMap(),
    db.purchaseLot.findMany({
      where: { qtyRemaining: { gt: 0 } },
      select: { productId: true, qtyRemaining: true, landedUnitCostEurCents: true },
    }),
    db.product.findMany({ orderBy: { name: "asc" } }),
    db.purchaseOrder.findMany({
      where: { status: { in: OPEN_PO_STATUSES } },
      include: { supplier: true, lines: { include: { product: true } } },
      orderBy: { orderedAt: "desc" },
    }),
  ]);
  const [statsMap, booked, aiKey, bookingSuppliers, poRefs, openLines] = await Promise.all([
    getPoLineStatsBulk(openPos.map((po) => po.id)),
    bookedRefs(),
    getAiApiKey(),
    db.supplier.findMany({ where: { active: true }, select: { id: true, name: true, aliases: true } }),
    db.purchaseOrder.findMany({
      where: { supplierOrderNumber: { not: null }, status: { not: "CANCELLED" } },
      select: { supplierOrderNumber: true, lines: { select: { productId: true } } },
    }),
    openOrderLines(),
  ]);
  const orderRefs = [...orderRefKeys(poRefs)];

  // Ø Landed Cost + Bestandswert je Produkt aus den offenen Chargen (JS-Aggregation)
  const lotAgg = new Map<string, { qty: number; valueCents: number }>();
  for (const lot of lots) {
    const entry = lotAgg.get(lot.productId) ?? { qty: 0, valueCents: 0 };
    entry.qty += lot.qtyRemaining;
    entry.valueCents += lot.qtyRemaining * lot.landedUnitCostEurCents;
    lotAgg.set(lot.productId, entry);
  }

  // Offene Vorbestellungen je Produkt: was noch kommt und von wem
  const incomingMap = new Map<string, number>();
  const openBySupplier = new Map<string, Map<string, number>>(); // productId -> Lieferant -> offene Menge
  const incomingRows: IncomingRow[] = [];
  for (const po of openPos) {
    const stats = statsMap.get(po.id) ?? [];
    let openUnits = 0;
    const lineName = new Map(po.lines.map((l) => [l.id, l.product.name]));
    const openParts: string[] = [];
    for (const s of stats) {
      const open = Math.max(0, s.ordered - s.arrived);
      if (open <= 0) continue;
      openUnits += open;
      openParts.push(`${formatNumber(open)} × ${lineName.get(s.poLineId) ?? "?"}`);
      incomingMap.set(s.productId, (incomingMap.get(s.productId) ?? 0) + open);
      const bySupplier = openBySupplier.get(s.productId) ?? new Map<string, number>();
      bySupplier.set(po.supplier.name, (bySupplier.get(po.supplier.name) ?? 0) + open);
      openBySupplier.set(s.productId, bySupplier);
    }
    if (openUnits > 0) {
      const unitValues = new Map(
        po.lines.map((l) => [l.id, l.qtyOrdered > 0 ? toEurCents(l.lineTotalCents, po.fxRate) / l.qtyOrdered : 0])
      );
      incomingRows.push({
        id: po.id,
        number: po.supplierOrderNumber ?? po.orderNumber,
        supplierName: po.supplier.name,
        orderedAt: po.orderedAt,
        openUnits,
        openValueEur: Math.round(
          stats.reduce((a, s) => a + Math.max(0, s.ordered - s.arrived) * (unitValues.get(s.poLineId) ?? 0), 0)
        ),
        products: openParts.join(", "),
      });
    }
  }

  // Globale Kennzahlen (unabhängig von Suche/Filter)
  let totalOnHand = 0;
  for (const s of stockMap.values()) totalOnHand += s.onHand;
  let totalIncoming = 0;
  for (const v of incomingMap.values()) totalIncoming += v;
  const incomingValue = incomingRows.reduce((a, r) => a + r.openValueEur, 0);

  const rows = products
    .map((p) => {
      const stock = stockMap.get(p.id) ?? { onHand: 0, reserved: 0, available: 0 };
      const incoming = incomingMap.get(p.id) ?? 0;
      const agg = lotAgg.get(p.id);
      const suppliers = openBySupplier.get(p.id);
      return {
        product: p,
        stock,
        incoming,
        suppliersLabel: suppliers
          ? [...suppliers.entries()].map(([name, qty]) => `${name} ×${formatNumber(qty)}`).join(" · ")
          : null,
        valueCents: agg?.valueCents ?? 0,
        avgLandedCents: agg && agg.qty > 0 ? Math.round(agg.valueCents / agg.qty) : null,
      };
    })
    .filter((r) => showAll || r.stock.onHand > 0 || r.stock.reserved > 0 || r.incoming > 0)
    .sort((a, b) => b.valueCents - a.valueCents || b.incoming - a.incoming);

  const bookingProducts = products
    .filter((p) => p.active || (stockMap.get(p.id)?.onHand ?? 0) > 0)
    .map((p) => ({ id: p.id, name: p.name, onHand: stockMap.get(p.id)?.onHand ?? 0 }));

  // Summenzeile über die angezeigten Zeilen
  const sum = rows.reduce(
    (acc, r) => {
      acc.onHand += r.stock.onHand;
      acc.incoming += r.incoming;
      acc.valueCents += r.valueCents;
      return acc;
    },
    { onHand: 0, incoming: 0, valueCents: 0 }
  );

  return (
    <div>
      <PageHeader
        title="Bestand"
        subtitle={`${rows.length} Produkte${showAll ? " (auch ohne Bestand)" : ""}`}
        actions={
          <>
            <LinkButton href="/products">Verkauft &amp; Marge</LinkButton>
            <LinkButton href="/inventory/movements">Verlauf</LinkButton>
          </>
        }
      />

      {/* Kennzahlen */}
      <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Lagerwert" value={formatEur(inventoryValue.valueCents)} hint="EK netto, was da ist" />
        <StatCard label="Im Lager" value={formatNumber(totalOnHand)} hint="Stück" />
        <StatCard label="Kommt noch" value={formatNumber(totalIncoming)} hint="Stück aus Vorbestellungen" href="/purchase-orders" />
        <StatCard label="Wert, der noch kommt" value={formatEur(incomingValue)} hint="netto" href="/purchase-orders" />
      </div>

      {/* Buchen */}
      <div className="mb-4 flex flex-wrap items-start gap-2">
        <BookingListPanel
          products={bookingProducts}
          booked={[...booked]}
          suppliers={bookingSuppliers}
          orderRefs={orderRefs}
          openLines={openLines}
          aiEnabled={Boolean(aiKey)}
          open={params.buchen === "1"}
        />
        <OpeningStockForm
          products={products
            .filter((p) => p.active)
            .map((p) => ({ id: p.id, name: p.name }))}
        />
      </div>

      {/* Suche */}
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <TableSearch targetId="bestand" />
        <Link
          href={showAll ? "/inventory" : "/inventory?all=1"}
          className="text-sm text-ink-secondary hover:text-accent"
        >
          {showAll ? "Nur Produkte mit Bestand" : "Auch Produkte ohne Bestand zeigen"}
        </Link>
      </div>

      {rows.length === 0 ? (
        <EmptyState
          title="Kein Bestand gefunden"
          hint="Aktuell ist nichts im Lager und nichts unterwegs."
          action={<LinkButton href="/inventory?all=1">Alle Produkte zeigen</LinkButton>}
        />
      ) : (
        <div id="bestand">
        <Table>
          <THead>
            <tr>
              <Th>Produkt</Th>
              <Th align="right">Im Lager</Th>
              <Th align="right" className="hidden sm:table-cell">Kommt noch</Th>
              <Th align="right" className="hidden md:table-cell">Ø EK</Th>
              <Th align="right" className="hidden sm:table-cell">Warenwert</Th>
              <Th align="right"></Th>
            </tr>
          </THead>
          <tbody>
            {rows.map((r) => (
              <Tr key={r.product.id} muted={!r.product.active} search={r.product.name}>
                <Td>
                  <Link href={`/products/${r.product.id}`} className="font-medium hover:text-accent">
                    {r.product.name}
                  </Link>
                  {!r.product.active && <span className="block text-xs text-ink-tertiary">archiviert</span>}
                  {r.suppliersLabel && (
                    <span className="hidden text-xs text-ink-tertiary sm:block">kommt von {r.suppliersLabel}</span>
                  )}
                  {/* Handy: Wert und „kommt noch“ unter dem Namen statt eigener Spalten */}
                  <span className="block text-xs text-ink-tertiary sm:hidden">
                    {formatEur(r.valueCents)}
                    {r.incoming > 0 && ` · kommt noch ${formatNumber(r.incoming)}`}
                  </span>
                </Td>
                <Td align="right" className="font-medium">
                  {formatNumber(r.stock.onHand)}
                  {r.stock.reserved > 0 && (
                    <span className="block text-xs font-normal text-ink-tertiary">
                      {formatNumber(r.stock.reserved)} reserviert
                    </span>
                  )}
                </Td>
                <Td align="right" className="hidden sm:table-cell">
                  {r.incoming > 0 ? <span className="font-medium text-info">{formatNumber(r.incoming)}</span> : "–"}
                </Td>
                <Td align="right" className="hidden md:table-cell">{formatEur(r.avgLandedCents)}</Td>
                <Td align="right" className="hidden font-medium sm:table-cell">
                  {formatEur(r.valueCents)}
                </Td>
                <Td align="right">
                  {r.stock.onHand > 0 && (
                    <QuickBook productId={r.product.id} productName={r.product.name} onHand={r.stock.onHand} />
                  )}
                </Td>
              </Tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t border-border bg-canvas font-medium">
              <Td>Summe ({rows.length} Produkte)</Td>
              <Td align="right">{formatNumber(sum.onHand)}</Td>
              <Td align="right" className="hidden sm:table-cell">{sum.incoming > 0 ? formatNumber(sum.incoming) : "–"}</Td>
              <Td align="right" className="hidden md:table-cell" />
              <Td align="right" className="hidden sm:table-cell">{formatEur(sum.valueCents)}</Td>
              <Td align="right" />
            </tr>
          </tfoot>
        </Table>
        </div>
      )}

      <IncomingOrders rows={incomingRows} />
    </div>
  );
}
