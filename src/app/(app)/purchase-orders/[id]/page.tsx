import Link from "next/link";
import { notFound } from "next/navigation";
import { db } from "@/server/db";
import { getPoLineStats } from "@/server/services/purchasing";
import { PageHeader, Card, StatCard, DL, DT, DD, Table, THead, Th, Td, Tr, Badge, QtyProgress } from "@/components/ui";
import { ActionButton } from "@/components/form";
import { NotesPanel } from "@/components/notes";
import { HistoryPanel } from "@/components/history";
import { formatEur, formatMoney, toEurCents } from "@/lib/money";
import { formatDate, formatNumber } from "@/lib/format";
import {
  cancelPoAction,
  updatePoHeaderAction,
  markPoDeliveredAction,
  markPoLineDeliveredAction,
} from "@/server/actions/purchase-orders";
import { PoForm } from "../po-form";
import { AddPoLineForm, PoLineEditor } from "./panels";

export const dynamic = "force-dynamic";

export default async function PurchaseOrderDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const po = await db.purchaseOrder.findUnique({
    where: { id },
    include: {
      supplier: true,
      lines: {
        include: {
          product: { include: { baseUnit: true } },
          enteredUnit: true,
          _count: { select: { shipmentItems: true, receiptItems: true } },
        },
        orderBy: { position: "asc" },
      },
      goodsReceipts: { select: { id: true } },
    },
  });
  if (!po) notFound();

  const [stats, products, units, suppliers] = await Promise.all([
    getPoLineStats(id),
    db.product.findMany({
      where: { active: true },
      include: { baseUnit: true, conversions: true },
      orderBy: { name: "asc" },
    }),
    db.unit.findMany({ orderBy: { sortOrder: "asc" }, select: { id: true, name: true } }),
    db.supplier.findMany({ where: { active: true }, orderBy: { name: "asc" }, select: { id: true, name: true, currency: true } }),
  ]);

  const statsByLine = new Map(stats.map((s) => [s.poLineId, s]));
  const ordered = stats.reduce((a, s) => a + s.ordered, 0);
  const arrived = stats.reduce((a, s) => a + s.arrived, 0);
  const open = Math.max(0, ordered - arrived);
  const goodsValueEur = po.lines.reduce((a, l) => a + toEurCents(l.lineTotalCents, po.fxRate), 0);

  const isCancelled = po.status === "CANCELLED";
  const editable = !isCancelled && po.status !== "COMPLETED";
  const canCancel = editable && po.goodsReceipts.length === 0;
  const title = po.supplierOrderNumber ?? po.orderNumber;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={title}
        backHref="/purchase-orders"
        backLabel="Vorbestellungen"
        subtitle={
          <span className="flex flex-wrap items-center gap-2">
            <Link href={`/suppliers/${po.supplierId}`} className="font-medium hover:text-accent">
              {po.supplier.name}
            </Link>
            {po.supplierOrderNumber && <span className="text-xs text-ink-tertiary">· {po.orderNumber}</span>}
            {isCancelled ? (
              <Badge tone="red">Storniert</Badge>
            ) : open === 0 && ordered > 0 ? (
              <Badge tone="green">Angekommen ✓</Badge>
            ) : arrived > 0 ? (
              <Badge tone="amber">Teilweise angekommen</Badge>
            ) : (
              <Badge tone="blue">Unterwegs</Badge>
            )}
            {po.paidAt && <Badge tone="green">bezahlt</Badge>}
          </span>
        }
        actions={
          <>
            {editable && open > 0 && po.lines.length > 0 && (
              <ActionButton
                action={markPoDeliveredAction}
                variant="primary"
                size="md"
                hiddenFields={{ id }}
                confirmMessage="Alles angekommen? Die offenen Mengen werden ins Lager gebucht."
              >
                ✓ Alles angekommen
              </ActionButton>
            )}
            {canCancel && (
              <ActionButton
                action={cancelPoAction}
                variant="danger"
                size="md"
                hiddenFields={{ id }}
                confirmMessage={`Bestellung ${title} wirklich stornieren?`}
              >
                Stornieren
              </ActionButton>
            )}
          </>
        }
      />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Bestellt" value={formatNumber(ordered)} />
        <StatCard label="Angekommen" value={formatNumber(arrived)} />
        <StatCard label="Noch offen" value={formatNumber(open)} tone={open > 0 ? "warn" : "default"} />
        <StatCard label="Warenwert netto" value={formatEur(goodsValueEur)} />
      </div>

      <div className="grid gap-6 xl:grid-cols-3">
        <div className="flex flex-col gap-6 xl:col-span-2">
          <Card title="Positionen">
            {po.lines.length === 0 ? (
              <p className="text-sm text-ink-tertiary">Noch keine Positionen.</p>
            ) : (
              <Table className="border-0">
                <THead>
                  <tr>
                    <Th>Produkt</Th>
                    <Th align="right">Menge</Th>
                    <Th>Angekommen</Th>
                    <Th align="right">EK netto</Th>
                    <Th align="right">Summe</Th>
                    <Th align="right"></Th>
                  </tr>
                </THead>
                <tbody>
                  {po.lines.map((l) => {
                    const s = statsByLine.get(l.id);
                    const lineArrived = s?.arrived ?? 0;
                    const lineOpen = Math.max(0, l.qtyOrdered - lineArrived);
                    return (
                      <Tr key={l.id}>
                        <Td>
                          <Link href={`/products/${l.productId}`} className="font-medium hover:text-accent">
                            {l.product.name}
                          </Link>
                        </Td>
                        <Td align="right" className="font-medium">
                          {formatNumber(l.qtyOrdered)}
                        </Td>
                        <Td>
                          <QtyProgress value={lineArrived} total={l.qtyOrdered} />
                        </Td>
                        <Td align="right">{formatMoney(l.unitPriceCents, po.currency)}</Td>
                        <Td align="right" className="font-medium">
                          {formatMoney(l.lineTotalCents, po.currency)}
                        </Td>
                        <Td align="right">
                          <div className="flex flex-wrap items-center justify-end gap-1">
                            {editable && lineOpen > 0 && po.lines.length > 1 && (
                              <ActionButton
                                action={markPoLineDeliveredAction}
                                hiddenFields={{ lineId: l.id }}
                                confirmMessage={`${lineOpen} × ${l.product.name} angekommen und ins Lager buchen?`}
                              >
                                ✓ angekommen
                              </ActionButton>
                            )}
                            {editable && (
                              <PoLineEditor
                                line={{
                                  id: l.id,
                                  enteredQty: l.enteredQty,
                                  unitFactor: l.unitFactor,
                                  unitPriceCents: l.unitPriceCents,
                                  discountCents: l.discountCents,
                                  unitName: l.enteredUnit.name,
                                }}
                                canDelete={l._count.shipmentItems === 0 && l._count.receiptItems === 0}
                              />
                            )}
                          </div>
                        </Td>
                      </Tr>
                    );
                  })}
                </tbody>
              </Table>
            )}
            {editable && (
              <details className="mt-4 border-t border-border pt-3">
                <summary className="cursor-pointer text-sm font-medium text-ink-secondary hover:text-ink">
                  + Position hinzufügen
                </summary>
                <div className="mt-3">
                  <AddPoLineForm
                    purchaseOrderId={id}
                    currency={po.currency}
                    products={products.map((p) => ({
                      id: p.id,
                      name: p.name,
                      sku: p.sku,
                      baseUnitId: p.baseUnitId,
                      baseUnitName: p.baseUnit.name,
                      conversions: p.conversions.map((c) => ({ unitId: c.unitId, factor: c.factor })),
                    }))}
                    units={units}
                  />
                </div>
              </details>
            )}
          </Card>
        </div>

        <div className="flex flex-col gap-6">
          <NotesPanel entityType="PURCHASE_ORDER" entityId={id} />

          <Card title="Rechnung">
            <DL>
              <DT>Lieferant</DT>
              <DD>
                <Link href={`/suppliers/${po.supplierId}`} className="font-medium hover:text-accent">
                  {po.supplier.name}
                </Link>
              </DD>
              <DT>Rechnungsnummer</DT>
              <DD className="font-mono text-sm">{po.supplierOrderNumber ?? "–"}</DD>
              <DT>Rechnungsdatum</DT>
              <DD>{formatDate(po.orderedAt)}</DD>
              <DT>Bezahlt</DT>
              <DD>{po.paidAt ? formatDate(po.paidAt) : "–"}</DD>
              {po.currency !== "EUR" && (
                <>
                  <DT>Währung</DT>
                  <DD>
                    {po.currency} · Kurs {po.fxRate}
                  </DD>
                </>
              )}
            </DL>
            {editable && (
              <details className="mt-4">
                <summary className="cursor-pointer text-sm font-medium text-ink-secondary hover:text-ink">
                  Bearbeiten
                </summary>
                <div className="mt-3">
                  <PoForm
                    action={updatePoHeaderAction}
                    suppliers={suppliers}
                    po={{
                      id: po.id,
                      supplierId: po.supplierId,
                      supplierOrderNumber: po.supplierOrderNumber,
                      orderedAt: po.orderedAt ? po.orderedAt.toISOString() : null,
                    }}
                  />
                </div>
              </details>
            )}
          </Card>

          <HistoryPanel entityType="PURCHASE_ORDER" entityId={id} />
        </div>
      </div>
    </div>
  );
}
