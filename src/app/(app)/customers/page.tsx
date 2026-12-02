import Link from "next/link";
import { db } from "@/server/db";
import { PageHeader, Table, THead, Th, Td, Tr, LinkButton, EmptyState } from "@/components/ui";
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

      {/* Filter */}
      <form method="get" className="mb-4 flex flex-wrap items-center gap-2">
        <input
          type="search"
          name="q"
          defaultValue={q}
          placeholder="Name, Firma, Code, E-Mail…"
          className="w-64 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-sm placeholder:text-ink-tertiary focus:border-accent focus:outline-none"
        />
        <label className="flex items-center gap-1.5 text-sm text-ink-secondary">
          <input type="checkbox" name="archived" value="1" defaultChecked={showArchived} />
          Archivierte zeigen
        </label>
        <button type="submit" className="rounded-md border border-border-strong bg-surface px-3 py-1.5 text-sm font-medium hover:bg-canvas">
          Filtern
        </button>
      </form>

      {customers.length === 0 ? (
        <EmptyState
          title="Keine Kunden gefunden"
          hint={q ? "Suchbegriff anpassen oder neuen Kunden anlegen." : "Lege deinen ersten Kunden an."}
          action={<LinkButton href="/customers/new" variant="primary">Neuer Kunde</LinkButton>}
        />
      ) : (
        <Table>
          <THead>
            <tr>
              <Th>Kunde</Th>
              <Th>Land</Th>
              <Th align="right">Rechnungen</Th>
              <Th>Letzte Rechnung</Th>
              <Th align="right">Umsatz {year} netto</Th>
              <Th> </Th>
            </tr>
          </THead>
          <tbody>
            {customers.map((c) => {
              return (
                <Tr key={c.id} muted={!c.active}>
                  <Td>
                    <Link href={`/customers/${c.id}`} className="font-medium hover:text-accent">
                      {c.name}
                    </Link>
                    <span className="block text-xs text-ink-tertiary">
                      {c.code}
                      {!c.active && " · archiviert"}
                    </span>
                  </Td>
                  <Td><span className="text-ink-secondary">{c.billingCountry ?? "–"}</span></Td>
                  <Td align="right">{c.invoiceCount > 0 ? formatNumber(c.invoiceCount) : "–"}</Td>
                  <Td><span className="text-ink-secondary">{formatDate(c.lastInvoiceAt)}</span></Td>
                  <Td align="right" className="font-medium">
                    {c.revenueCents !== 0 ? formatEur(c.revenueCents) : "–"}
                  </Td>
                  <Td align="right">
                    <Link
                      href={`/customers/${c.id}/edit`}
                      className="text-xs font-medium text-ink-tertiary hover:text-accent"
                    >
                      Bearbeiten
                    </Link>
                  </Td>
                </Tr>
              );
            })}
          </tbody>
        </Table>
      )}
    </div>
  );
}
