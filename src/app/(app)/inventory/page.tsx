import Link from "next/link";
import { db } from "@/server/db";
import { getStockMap } from "@/server/services/inventory";
import { getPoLineStatsBulk } from "@/server/services/purchasing";
import { getInventoryValue } from "@/server/services/stats";
import { PageHeader, StatCard, Table, THead, Th, Td, Tr, LinkButton, EmptyState, Badge } from "@/components/ui";
import { formatEur, toEurCents } from "@/lib/money";
import { formatDate, formatNumber } from "@/lib/format";
import { OpeningStockForm } from "./opening-stock-form";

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
  shipped: boolean;
  products: string;
};

/**
 * Eingehende Ware: offene Vorbestellungen, die noch nicht (vollständig)
 * zugestellt sind – bewusst grau dargestellt, weil die Ware noch unterwegs ist.
 */
function IncomingOrders({ rows }: { rows: IncomingRow[] }) {
  if (rows.length === 0) return null;
  return (
    <div className="mb-6">
      <h2 className="mb-2 text-sm font-semibold text-ink-secondary">
        Eingehende Ware ({rows.length} {rows.length === 1 ? "Bestellung" : "Bestellungen"} offen)
      </h2>
      <div className="flex flex-col gap-2">
        {rows.map((r) => (
          <Link
            key={r.id}
            href={`/purchase-orders/${r.id}`}
            className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 rounded-lg border border-dashed border-border bg-canvas/60 px-4 py-2.5 text-sm text-ink-secondary opacity-80 transition-opacity hover:opacity-100"
          >
            <span className="min-w-[160px]">
              <span className="font-medium text-ink">{r.number}</span>
              <span className="block text-xs text-ink-tertiary">{r.supplierName}</span>
            </span>
            <span className="min-w-0 flex-1 truncate text-xs text-ink-tertiary">{r.products}</span>
            <span className="tnum text-xs">{formatDate(r.orderedAt)}</span>
            <span className="tnum">{formatNumber(r.openUnits)} Einheiten</span>
            <span className="tnum font-medium">{formatEur(r.openValueEur)}</span>
            <Badge tone={r.shipped ? "violet" : "neutral"}>{r.shipped ? "Versendet" : "Bestellt"}</Badge>
          </Link>
        ))}
      </div>
    </div>
  );
}

export default async function InventoryPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; all?: string }>;
}) {
  const params = await searchParams;
  const q = params.q?.trim() ?? "";
  const showAll = params.all === "1";

  const [inventoryValue, stockMap, lots, products, openPos] = await Promise.all([
    getInventoryValue(),
    getStockMap(),
    db.purchaseLot.findMany({
      where: { qtyRemaining: { gt: 0 } },
      select: { productId: true, qtyRemaining: true, landedUnitCostEurCents: true },
    }),
    db.product.findMany({
      where: q ? { OR: [{ name: { contains: q } }, { sku: { contains: q } }] } : {},
      orderBy: { name: "asc" },
    }),
    db.purchaseOrder.findMany({
      where: { status: { in: OPEN_PO_STATUSES } },
      include: { supplier: true, lines: { include: { product: true } } },
      orderBy: { orderedAt: "desc" },
    }),
  ]);
  const statsMap = await getPoLineStatsBulk(openPos.map((po) => po.id));

  // Ø Landed Cost + Bestandswert je Produkt aus den offenen Chargen (JS-Aggregation)
  const lotAgg = new Map<string, { qty: number; valueCents: number }>();
  for (const lot of lots) {
    const entry = lotAgg.get(lot.productId) ?? { qty: 0, valueCents: 0 };
    entry.qty += lot.qtyRemaining;
    entry.valueCents += lot.qtyRemaining * lot.landedUnitCostEurCents;
    lotAgg.set(lot.productId, entry);
  }

  // Offene Vorbestellungen je Produkt: bestellt (noch nicht versendet),
  // unterwegs (versendet) und bei welchem Großhändler noch Menge offen ist.
  const orderedMap = new Map<string, number>(); // bestellt, noch nicht versendet
  const transitMap = new Map<string, number>(); // versendet, noch nicht da
  const openBySupplier = new Map<string, Map<string, number>>(); // productId -> Lieferant -> offene Menge
  const incomingRows: IncomingRow[] = [];
  for (const po of openPos) {
    const stats = statsMap.get(po.id) ?? [];
    let openUnits = 0;
    for (const s of stats) {
      const notShipped = Math.max(0, s.ordered - s.shipped);
      const open = Math.max(0, s.ordered - s.arrived);
      openUnits += open;
      if (notShipped > 0) orderedMap.set(s.productId, (orderedMap.get(s.productId) ?? 0) + notShipped);
      if (s.inTransit > 0) transitMap.set(s.productId, (transitMap.get(s.productId) ?? 0) + s.inTransit);
      if (open > 0) {
        const bySupplier = openBySupplier.get(s.productId) ?? new Map<string, number>();
        bySupplier.set(po.supplier.name, (bySupplier.get(po.supplier.name) ?? 0) + open);
        openBySupplier.set(s.productId, bySupplier);
      }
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
        shipped: stats.some((s) => s.shipped > s.arrived),
        products:
          po.lines.map((l) => l.product.name).slice(0, 3).join(", ") + (po.lines.length > 3 ? " …" : ""),
      });
    }
  }

  // Globale Kennzahlen (unabhängig von Suche/Filter)
  let totalOnHand = 0;
  for (const s of stockMap.values()) totalOnHand += s.onHand;
  let totalOrdered = 0;
  for (const v of orderedMap.values()) totalOrdered += v;
  let totalInTransit = 0;
  for (const v of transitMap.values()) totalInTransit += v;

  const rows = products
    .map((p) => {
      const stock = stockMap.get(p.id) ?? { onHand: 0, reserved: 0, available: 0 };
      const ordered = orderedMap.get(p.id) ?? 0;
      const inTransit = transitMap.get(p.id) ?? 0;
      const agg = lotAgg.get(p.id);
      const suppliers = openBySupplier.get(p.id);
      return {
        product: p,
        stock,
        ordered,
        inTransit,
        suppliersLabel: suppliers
          ? [...suppliers.entries()].map(([name, qty]) => `${name} ×${formatNumber(qty)}`).join(" · ")
          : null,
        valueCents: agg?.valueCents ?? 0,
        avgLandedCents: agg && agg.qty > 0 ? Math.round(agg.valueCents / agg.qty) : null,
      };
    })
    .filter((r) => showAll || r.stock.onHand > 0 || r.stock.reserved > 0 || r.ordered > 0 || r.inTransit > 0);

  // Summenzeile über die angezeigten Zeilen
  const sum = rows.reduce(
    (acc, r) => {
      acc.onHand += r.stock.onHand;
      acc.ordered += r.ordered;
      acc.inTransit += r.inTransit;
      acc.valueCents += r.valueCents;
      return acc;
    },
    { onHand: 0, ordered: 0, inTransit: 0, valueCents: 0 }
  );

  return (
    <div>
      <PageHeader
        title="Bestand"
        subtitle={`${rows.length} Produkte`}
        actions={<LinkButton href="/inventory/movements">Bewegungen ansehen</LinkButton>}
      />

      {/* Kennzahlen */}
      <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Lagerwert" value={formatEur(inventoryValue.valueCents)} hint="Einkaufswert der Ware in-hand" />
        <StatCard label="In-hand" value={formatNumber(totalOnHand)} hint="im Lager" />
        <StatCard label="Bestellt" value={formatNumber(totalOrdered)} hint="noch nicht versendet" />
        <StatCard label="Unterwegs" value={formatNumber(totalInTransit)} hint="vom Großhändler versendet" />
      </div>

      <OpeningStockForm
        products={products
          .filter((p) => p.active)
          .map((p) => ({ id: p.id, name: p.name }))}
      />

      <IncomingOrders rows={incomingRows} />

      {/* Filter */}
      <form method="get" className="mb-4 flex flex-wrap items-center gap-2">
        <input
          type="search"
          name="q"
          defaultValue={q}
          placeholder="Produkt suchen…"
          className="w-64 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-sm placeholder:text-ink-tertiary focus:border-accent focus:outline-none"
        />
        <label className="flex items-center gap-1.5 text-sm text-ink-secondary">
          <input type="checkbox" name="all" value="1" defaultChecked={showAll} />
          Alle Produkte zeigen
        </label>
        <button
          type="submit"
          className="rounded-md border border-border-strong bg-surface px-3 py-1.5 text-sm font-medium hover:bg-canvas"
        >
          Filtern
        </button>
      </form>

      {rows.length === 0 ? (
        <EmptyState
          title="Kein Bestand gefunden"
          hint={
            q
              ? "Suchbegriff anpassen oder „Alle Produkte zeigen“ aktivieren."
              : "Aktuell gibt es keine Produkte in-hand, bestellt oder unterwegs. Oben Bestand erfassen oder eine Vorbestellung anlegen."
          }
          action={<LinkButton href="/inventory?all=1">Alle Produkte zeigen</LinkButton>}
        />
      ) : (
        <Table>
          <THead>
            <tr>
              <Th>Produkt</Th>
              <Th align="right">In-hand</Th>
              <Th align="right">Bestellt</Th>
              <Th align="right">Unterwegs</Th>
              <Th align="right">Ø EK</Th>
              <Th align="right">Warenwert</Th>
            </tr>
          </THead>
          <tbody>
            {rows.map((r) => (
              <Tr key={r.product.id} muted={!r.product.active}>
                <Td>
                  <Link href={`/products/${r.product.id}`} className="font-medium hover:text-accent">
                    {r.product.name}
                  </Link>
                  {!r.product.active && <span className="block text-xs text-ink-tertiary">archiviert</span>}
                  {r.suppliersLabel && (
                    <span className="block text-xs text-ink-tertiary">offen bei {r.suppliersLabel}</span>
                  )}
                </Td>
                <Td align="right" className="font-medium">
                  {formatNumber(r.stock.onHand)}
                  {r.stock.reserved > 0 && (
                    <span className="block text-xs font-normal text-ink-tertiary">
                      {formatNumber(r.stock.reserved)} reserviert
                    </span>
                  )}
                </Td>
                <Td align="right">
                  {r.ordered > 0 ? (
                    <span className="font-medium text-info">{formatNumber(r.ordered)}</span>
                  ) : (
                    "–"
                  )}
                </Td>
                <Td align="right">
                  {r.inTransit > 0 ? (
                    <span className="font-medium text-violet">{formatNumber(r.inTransit)}</span>
                  ) : (
                    "–"
                  )}
                </Td>
                <Td align="right">{formatEur(r.avgLandedCents)}</Td>
                <Td align="right" className="font-medium">
                  {formatEur(r.valueCents)}
                </Td>
              </Tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t border-border bg-canvas font-medium">
              <Td>Summe ({rows.length} Produkte)</Td>
              <Td align="right">{formatNumber(sum.onHand)}</Td>
              <Td align="right">{sum.ordered > 0 ? formatNumber(sum.ordered) : "–"}</Td>
              <Td align="right">{sum.inTransit > 0 ? formatNumber(sum.inTransit) : "–"}</Td>
              <Td align="right" />
              <Td align="right">{formatEur(sum.valueCents)}</Td>
            </tr>
          </tfoot>
        </Table>
      )}
    </div>
  );
}
