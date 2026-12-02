import Link from "next/link";
import { db } from "@/server/db";
import { PageHeader, Table, THead, Th, Td, Tr, LinkButton, EmptyState } from "@/components/ui";
import { TableSearch } from "@/components/table-search";
import { formatEur } from "@/lib/money";
import { formatDate, formatNumber } from "@/lib/format";

export const dynamic = "force-dynamic";
export const metadata = { title: "Kunden" };

export default async function CustomersPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; archived?: string }>;
}) {
  const params = await searchParams;
  const q = params.q?.trim() ?? "";
  const showArchived = params.archived === "1";

  const customers = await db.customer.findMany({
    where: {
      active: showArchived ? undefined : true,
      ...(q
        ? {
            OR: [
              { name: { contains: q } },
              { company: { contains: q } },
              { code: { contains: q } },
              { email: { contains: q } },
              { billingCity: { contains: q } },
            ],
          }
        : {}),
    },
    orderBy: [{ revenueCents: "desc" }, { name: "asc" }],
    take: 500,
  });

  const year = new Date().getFullYear();
  const totalRevenue = customers.reduce((a, c) => a + c.revenueCents, 0);

  return (
    <div>
      <PageHeader
        title="Kunden"
        subtitle={`${customers.length} Kunden · Umsatz ${year} gesamt ${formatEur(totalRevenue)} netto (laut Lexware, automatisch aktualisiert)`}
        actions={<LinkButton href="/customers/new" variant="primary">Neuer Kunde</LinkButton>}
      />

      <div className="mb-4">
        <TableSearch targetId="kunden" placeholder="Kunden suchen…" />
      </div>

      {customers.length === 0 ? (
        <EmptyState
          title="Keine Kunden gefunden"
          hint={q ? "Suchbegriff anpassen oder neuen Kunden anlegen." : "Lege deinen ersten Kunden an."}
          action={<LinkButton href="/customers/new" variant="primary">Neuer Kunde</LinkButton>}
        />
      ) : (
        <div id="kunden">
        <Table>
          <THead>
            <tr>
              <Th>Kunde</Th>
              <Th>Land</Th>
              <Th align="right">Rechnungen</Th>
              <Th>Letzte Rechnung</Th>
              <Th align="right">Umsatz {year} netto</Th>
            </tr>
          </THead>
          <tbody>
            {customers.map((c) => {
              return (
                <Tr key={c.id} muted={!c.active} search={`${c.name} ${c.email ?? ""} ${c.billingCountry ?? ""}`}>
                  <Td>
                    <Link href={`/customers/${c.id}`} className="font-medium hover:text-accent">
                      {c.name}
                    </Link>
                    {!c.active && <span className="block text-xs text-ink-tertiary">archiviert</span>}
                  </Td>
                  <Td><span className="text-ink-secondary">{c.billingCountry ?? "–"}</span></Td>
                  <Td align="right">{c.invoiceCount > 0 ? formatNumber(c.invoiceCount) : "–"}</Td>
                  <Td><span className="text-ink-secondary">{formatDate(c.lastInvoiceAt)}</span></Td>
                  <Td align="right" className="font-medium">
                    {c.revenueCents !== 0 ? formatEur(c.revenueCents) : "–"}
                  </Td>
                </Tr>
              );
            })}
          </tbody>
        </Table>
        </div>
      )}
    </div>
  );
}
