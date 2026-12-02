import Link from "next/link";
import { notFound } from "next/navigation";
import { db } from "@/server/db";
import { getPoLineStatsBulk } from "@/server/services/purchasing";
import { PageHeader, Card, StatCard, DL, DT, DD, Table, THead, Th, Td, Tr, LinkButton, Badge } from "@/components/ui";
import { NotesPanel } from "@/components/notes";
import { formatEur, toEurCents } from "@/lib/money";
import { formatDate, formatNumber } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function SupplierDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const supplier = await db.supplier.findUnique({ where: { id } });
  if (!supplier) notFound();

  const orders = await db.purchaseOrder.findMany({
    where: { supplierId: id, status: { not: "CANCELLED" } },
    include: { lines: { include: { product: { select: { name: true } } }, orderBy: { position: "asc" } } },
    orderBy: [{ orderedAt: "desc" }, { createdAt: "desc" }],
    take: 100,
  });
  const stats = await getPoLineStatsBulk(orders.map((o) => o.id));
  const rows = orders.map((po) => {
    const s = stats.get(po.id) ?? [];
    const ordered = s.reduce((a, x) => a + x.ordered, 0);
    const arrived = s.reduce((a, x) => a + x.arrived, 0);
    const valueEur = po.lines.reduce((a, l) => a + toEurCents(l.lineTotalCents, po.fxRate), 0);
    const openValue = po.lines.reduce((a, l) => {
      const st = s.find((x) => x.poLineId === l.id);
      const open = Math.max(0, l.qtyOrdered - (st?.arrived ?? 0));
      return a + (l.qtyOrdered > 0 ? Math.round((toEurCents(l.lineTotalCents, po.fxRate) * open) / l.qtyOrdered) : 0);
    }, 0);
    return { po, ordered, arrived, valueEur, openValue, done: ordered > 0 && arrived >= ordered };
  });
  const openValue = rows.reduce((a, r) => a + r.openValue, 0);
  const year = new Date().getFullYear();
  const aliases = (supplier.aliases ?? "")
    .split(/\n|,/)
    .map((a) => a.trim())
    .filter(Boolean);

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={supplier.name}
        subtitle={
          !supplier.active ? (
            <Badge tone="red">Archiviert</Badge>
          ) : aliases.length > 0 ? (
            `in Lexware auch: ${aliases.join(", ")}`
          ) : undefined
        }
        actions={
          <>
            <LinkButton href={`/purchase-orders/new?supplierId=${id}`}>Neue Vorbestellung</LinkButton>
            <LinkButton href={`/suppliers/${id}/edit`}>Bearbeiten</LinkButton>
          </>
        }
      />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
        <StatCard label={`Einkauf ${year} netto`} value={formatEur(supplier.legacyVolumeCents)} hint="laut Lexware" />
        <StatCard label={`Rechnungen ${year}`} value={formatNumber(supplier.invoiceCount)} hint="laut Lexware" />
        <StatCard label="Kommt noch" value={formatEur(openValue)} hint="offene Vorbestellungen, netto" />
      </div>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
        <div className="flex flex-col gap-6 xl:col-span-2">
          <Card title="Vorbestellungen">
            {rows.length === 0 ? (
              <p className="text-sm text-ink-tertiary">Keine Vorbestellungen bei diesem Großhändler.</p>
            ) : (
              <Table className="border-0">
                <THead>
                  <tr>
                    <Th>Rechnung</Th>
                    <Th>Ware</Th>
                    <Th align="right">Wert</Th>
                    <Th>Status</Th>
                  </tr>
                </THead>
                <tbody>
                  {rows.map(({ po, ordered, arrived, valueEur, done }) => (
                    <Tr key={po.id}>
                      <Td>
                        <Link href={`/purchase-orders/${po.id}`} className="font-medium hover:text-accent">
                          {po.supplierOrderNumber ?? po.orderNumber}
                        </Link>
                        <span className="block text-xs text-ink-tertiary">{formatDate(po.orderedAt)}</span>
                      </Td>
                      <Td className="text-ink-secondary">
                        {po.lines.map((l) => `${formatNumber(l.qtyOrdered)} × ${l.product.name}`).join(" · ")}
                      </Td>
                      <Td align="right" className="tnum">
                        {formatEur(valueEur)}
                      </Td>
                      <Td>
                        {done ? (
                          <Badge tone="green">angekommen</Badge>
                        ) : arrived > 0 ? (
                          <Badge tone="amber">
                            {arrived}/{ordered} da
                          </Badge>
                        ) : (
                          <Badge tone="blue">kommt noch</Badge>
                        )}
                      </Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
        </div>

        <div className="flex flex-col gap-6">
          <Card title="Kontakt">
            <DL>
              <DT>Ansprechpartner</DT>
              <DD>{supplier.contactName ?? "–"}</DD>
              <DT>E-Mail</DT>
              <DD>{supplier.email ? <a href={`mailto:${supplier.email}`} className="hover:text-accent">{supplier.email}</a> : "–"}</DD>
              <DT>Telefon</DT>
              <DD>{supplier.phone ?? "–"}</DD>
              {supplier.website && (
                <>
                  <DT>Webseite</DT>
                  <DD>
                    <a href={supplier.website} target="_blank" rel="noreferrer" className="hover:text-accent">
                      {supplier.website.replace(/^https?:\/\//, "")}
                    </a>
                  </DD>
                </>
              )}
              {supplier.currency !== "EUR" && (
                <>
                  <DT>Währung</DT>
                  <DD>{supplier.currency}</DD>
                </>
              )}
            </DL>
          </Card>
          <NotesPanel entityType="SUPPLIER" entityId={id} />
        </div>
      </div>
    </div>
  );
}
