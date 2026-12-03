import Link from "next/link";
import { notFound } from "next/navigation";
import { db } from "@/server/db";
import { getStock } from "@/server/services/inventory";
import { getPoLineStatsBulk } from "@/server/services/purchasing";
import { PageHeader, Card, StatCard, Table, THead, Th, Td, Tr, Badge } from "@/components/ui";
import { NotesPanel } from "@/components/notes";
import { formatEur, toEurCents } from "@/lib/money";
import { formatDate, formatNumber } from "@/lib/format";
import { QuickBook } from "../../inventory/booking";
import { LotCost, OpenCase, ProductSettings } from "./panels";

export const dynamic = "force-dynamic";

const OPEN_PO_STATUSES = ["ORDERED", "CONFIRMED", "PARTIALLY_SHIPPED", "SHIPPED", "PARTIALLY_RECEIVED"];

/** Verständlicher Text für eine Lagerbewegung. */
function movementText(t: { type: string; qty: number; note: string | null; refType: string | null }) {
  if (t.note) return t.note;
  if (t.type === "RECEIPT") return "Wareneingang";
  if (t.qty < 0) return "Abgang";
  return "Zugang";
}

export default async function ProductDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const product = await db.product.findUnique({ where: { id } });
  if (!product) notFound();

  const [stock, lots, transactions, openLines, allProducts, perCaseSetting] = await Promise.all([
    getStock(id),
    db.purchaseLot.findMany({
      where: { productId: id, qtyRemaining: { gt: 0 } },
      include: { poLine: { include: { purchaseOrder: { include: { supplier: true } } } } },
      orderBy: [{ landedUnitCostEurCents: "desc" }, { receivedAt: "asc" }],
    }),
    db.inventoryTransaction.findMany({ where: { productId: id }, orderBy: { createdAt: "desc" }, take: 30 }),
    db.purchaseOrderLine.findMany({
      where: { productId: id, purchaseOrder: { status: { in: OPEN_PO_STATUSES } } },
      include: { purchaseOrder: { include: { supplier: true } } },
    }),
    db.product.findMany({ where: { active: true, id: { not: id } }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    db.setting.findUnique({ where: { key: `boxenProCase:${id}` } }),
  ]);
  const isCase = /\bcase\b/i.test(product.name);

  // Was noch kommt (offene Menge je Vorbestellungs-Position)
  const statsMap = await getPoLineStatsBulk([...new Set(openLines.map((l) => l.purchaseOrderId))]);
  const arrivedByLine = new Map<string, number>();
  for (const list of statsMap.values()) for (const s of list) arrivedByLine.set(s.poLineId, s.arrived);
  const incoming = openLines
    .map((l) => ({
      line: l,
      open: Math.max(0, l.qtyOrdered - (arrivedByLine.get(l.id) ?? 0)),
      unitEur: l.qtyOrdered > 0 ? Math.round(toEurCents(l.lineTotalCents, l.purchaseOrder.fxRate) / l.qtyOrdered) : 0,
    }))
    .filter((x) => x.open > 0);
  const incomingQty = incoming.reduce((a, x) => a + x.open, 0);

  const lotQty = lots.reduce((a, l) => a + l.qtyRemaining, 0);
  const lotValue = lots.reduce((a, l) => a + l.qtyRemaining * l.landedUnitCostEurCents, 0);
  const avg = lotQty > 0 ? Math.round(lotValue / lotQty) : null;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={product.name}
        subtitle={!product.active ? <Badge tone="red">Archiviert</Badge> : undefined}
        actions={
          <>
            {stock.onHand > 0 && (
              <QuickBook productId={id} productName={product.name} onHand={stock.onHand} label="− Verkauf buchen" />
            )}
            <QuickBook productId={id} productName={product.name} onHand={stock.onHand} direction="in" label="+ Zugang buchen" />
            {isCase && stock.onHand > 0 && (
              <OpenCase
                productId={id}
                productName={product.name}
                onHand={stock.onHand}
                defaultPerCase={perCaseSetting ? Number(perCaseSetting.value) || null : null}
              />
            )}
          </>
        }
      />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Im Lager" value={formatNumber(stock.onHand)} hint="Stück" />
        <StatCard label="Kommt noch" value={formatNumber(incomingQty)} hint="aus Vorbestellungen" />
        <StatCard label="Ø EK netto" value={formatEur(avg)} hint="von dem, was da ist" />
        <StatCard label="Warenwert" value={formatEur(lotValue)} hint="EK netto" />
      </div>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
        <div className="flex flex-col gap-6 xl:col-span-2">
          <Card title="Im Lager – teuerste gehen zuerst raus">
            {lots.length === 0 ? (
              <p className="text-sm text-ink-tertiary">Nichts im Lager.</p>
            ) : (
              <Table className="border-0">
                <THead>
                  <tr>
                    <Th>Seit</Th>
                    <Th>Herkunft</Th>
                    <Th align="right">Menge</Th>
                    <Th align="right">EK netto</Th>
                  </tr>
                </THead>
                <tbody>
                  {lots.map((lot) => {
                    const po = lot.poLine?.purchaseOrder;
                    return (
                      <Tr key={lot.id}>
                        <Td className="tnum">{formatDate(lot.receivedAt)}</Td>
                        <Td>
                          {po ? (
                            <Link href={`/purchase-orders/${po.id}`} className="hover:text-accent">
                              {po.supplier.name} · {po.supplierOrderNumber ?? po.orderNumber}
                            </Link>
                          ) : (
                            <span className="text-ink-secondary">Bestand / Zugang</span>
                          )}
                        </Td>
                        <Td align="right" className="font-medium">
                          {formatNumber(lot.qtyRemaining)}
                        </Td>
                        <Td align="right">
                          <LotCost lotId={lot.id} cents={lot.landedUnitCostEurCents} />
                        </Td>
                      </Tr>
                    );
                  })}
                </tbody>
              </Table>
            )}
          </Card>

          {incoming.length > 0 && (
            <Card title="Kommt noch">
              <Table className="border-0">
                <THead>
                  <tr>
                    <Th>Rechnung</Th>
                    <Th>Lieferant</Th>
                    <Th align="right">Offen</Th>
                    <Th align="right">EK netto</Th>
                  </tr>
                </THead>
                <tbody>
                  {incoming.map(({ line, open, unitEur }) => (
                    <Tr key={line.id}>
                      <Td>
                        <Link href={`/purchase-orders/${line.purchaseOrderId}`} className="font-medium hover:text-accent">
                          {line.purchaseOrder.supplierOrderNumber ?? line.purchaseOrder.orderNumber}
                        </Link>
                      </Td>
                      <Td className="text-ink-secondary">{line.purchaseOrder.supplier.name}</Td>
                      <Td align="right" className="font-medium">
                        {formatNumber(open)}
                      </Td>
                      <Td align="right">{formatEur(unitEur)}</Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
            </Card>
          )}

          <Card title="Verlauf">
            {transactions.length === 0 ? (
              <p className="text-sm text-ink-tertiary">Noch keine Buchungen.</p>
            ) : (
              <Table className="border-0">
                <THead>
                  <tr>
                    <Th>Datum</Th>
                    <Th align="right">Menge</Th>
                    <Th>Was</Th>
                  </tr>
                </THead>
                <tbody>
                  {transactions.map((t) => (
                    <Tr key={t.id}>
                      <Td className="tnum whitespace-nowrap">{formatDate(t.createdAt)}</Td>
                      <Td align="right" className={t.qty < 0 ? "font-semibold text-danger" : "font-semibold text-ok"}>
                        {t.qty > 0 ? `+${formatNumber(t.qty)}` : formatNumber(t.qty)}
                      </Td>
                      <Td className="text-ink-secondary">
                        {movementText(t)}
                        {t.unitPriceCents != null && <span className="text-ink-tertiary"> · VK {formatEur(t.unitPriceCents)}</span>}
                      </Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
        </div>

        <div className="flex flex-col gap-6">
          <NotesPanel entityType="PRODUCT" entityId={id} />
          <ProductSettings
            product={{ id, name: product.name, active: product.active }}
            onHand={stock.onHand}
            otherProducts={allProducts}
          />
        </div>
      </div>
    </div>
  );
}
