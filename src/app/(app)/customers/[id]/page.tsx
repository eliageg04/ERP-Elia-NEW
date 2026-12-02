import { notFound } from "next/navigation";
import { db } from "@/server/db";
import { PageHeader, Card, StatCard, DL, DT, DD, Table, THead, Th, Td, Tr, LinkButton, Badge } from "@/components/ui";
import { NotesPanel } from "@/components/notes";
import { formatEur } from "@/lib/money";
import { formatDate, formatNumber } from "@/lib/format";
import { productKey } from "@/lib/booking-list";

export const dynamic = "force-dynamic";

export default async function CustomerDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const customer = await db.customer.findUnique({ where: { id } });
  if (!customer) notFound();

  // Verkäufe aus dem Lexware-Abgleich (Rechnungen an diesen Kunden)
  const key = productKey(customer.name);
  const saleDocs = (
    await db.lexwareDoc.findMany({
      where: { kind: "SALE", status: { in: ["DONE", "OPEN"] } },
      include: { lines: { orderBy: { position: "asc" } } },
      orderBy: { date: "desc" },
      take: 500,
    })
  )
    .filter((d) => d.contactName && productKey(d.contactName) === key)
    .slice(0, 50);

  const year = new Date().getFullYear();
  const address = [customer.billingStreet, [customer.billingZip, customer.billingCity].filter(Boolean).join(" "), customer.billingCountry]
    .filter(Boolean)
    .join(", ");

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={customer.name}
        subtitle={!customer.active ? <Badge tone="red">Archiviert</Badge> : customer.company ?? undefined}
        actions={<LinkButton href={`/customers/${id}/edit`}>Bearbeiten</LinkButton>}
      />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
        <StatCard label={`Umsatz ${year} netto`} value={formatEur(customer.revenueCents)} hint="laut Lexware" />
        <StatCard label={`Rechnungen ${year}`} value={formatNumber(customer.invoiceCount)} />
        <StatCard label="Letzte Rechnung" value={customer.lastInvoiceAt ? formatDate(customer.lastInvoiceAt) : "–"} />
      </div>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
        <div className="flex flex-col gap-6 xl:col-span-2">
          <Card title="Gekauft (aus dem Lexware-Abgleich)">
            {saleDocs.length === 0 ? (
              <p className="text-sm text-ink-tertiary">
                Noch keine Rechnungen im Abgleich. Sobald Lexware verbunden ist, stehen hier die Käufe dieses Kunden.
              </p>
            ) : (
              <Table className="border-0">
                <THead>
                  <tr>
                    <Th>Datum</Th>
                    <Th>Rechnung</Th>
                    <Th>Ware</Th>
                    <Th align="right">Betrag</Th>
                  </tr>
                </THead>
                <tbody>
                  {saleDocs.map((d) => (
                    <Tr key={d.id}>
                      <Td className="tnum whitespace-nowrap">{formatDate(d.date)}</Td>
                      <Td className="font-medium">
                        {d.number}
                        {d.status === "OPEN" && <span className="ml-2 text-xs text-warn">offen</span>}
                      </Td>
                      <Td className="text-ink-secondary">
                        {d.lines.map((l) => `${formatNumber(l.qty)} × ${l.name}`).join(" · ")}
                      </Td>
                      <Td align="right" className="tnum">
                        {formatEur(d.totalCents)}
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
              <DT>E-Mail</DT>
              <DD>{customer.email ? <a href={`mailto:${customer.email}`} className="hover:text-accent">{customer.email}</a> : "–"}</DD>
              <DT>Telefon</DT>
              <DD>{customer.phone ?? "–"}</DD>
              <DT>Adresse</DT>
              <DD>{address || "–"}</DD>
            </DL>
          </Card>
          <NotesPanel entityType="CUSTOMER" entityId={id} />
        </div>
      </div>
    </div>
  );
}
