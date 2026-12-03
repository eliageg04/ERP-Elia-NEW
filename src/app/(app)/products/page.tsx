import Link from "next/link";
import { db } from "@/server/db";
import { getProductListStats } from "@/server/services/product-list";
import { PageHeader, Table, THead, Th, Td, Tr, EmptyState } from "@/components/ui";
import { TableSearch } from "@/components/table-search";
import { formatEur } from "@/lib/money";
import { formatNumber } from "@/lib/format";

export const dynamic = "force-dynamic";
export const metadata = { title: "Produkte" };

export default async function ProductsPage({ searchParams }: { searchParams: Promise<{ archived?: string }> }) {
  const params = await searchParams;
  const showArchived = params.archived === "1";

  const [products, stats] = await Promise.all([
    db.product.findMany({
      where: showArchived ? undefined : { active: true },
      select: { id: true, name: true, active: true },
      orderBy: { name: "asc" },
    }),
    getProductListStats(),
  ]);

  return (
    <div>
      <PageHeader title="Produkte" subtitle={`${products.length} Produkte`} />

      <div className="mb-3 flex flex-wrap items-center gap-3">
        <TableSearch targetId="produkte" />
        <Link href={showArchived ? "/products" : "/products?archived=1"} className="text-sm text-ink-tertiary hover:text-accent">
          {showArchived ? "Archivierte ausblenden" : "Archivierte zeigen"}
        </Link>
      </div>
      <p className="mb-4 text-xs text-ink-tertiary">
        Ø EK aus allen Zugängen. Ø VK und Marge aus den Verkäufen, bei denen ein Preis gebucht ist.
      </p>

      {products.length === 0 ? (
        <EmptyState title="Noch keine Produkte" hint="Produkte entstehen beim Buchen unter Bestand." />
      ) : (
        <div id="produkte">
          <Table>
            <THead>
              <tr>
                <Th>Produkt</Th>
                <Th align="right">Im Lager</Th>
                <Th align="right" className="hidden sm:table-cell">Kommt noch</Th>
                <Th align="right" className="hidden md:table-cell">Ø EK</Th>
                <Th align="right">Verkauft</Th>
                <Th align="right" className="hidden md:table-cell">Ø VK</Th>
                <Th align="right">Marge</Th>
              </tr>
            </THead>
            <tbody>
              {products.map((p) => {
                const s = stats.get(p.id);
                return (
                  <Tr key={p.id} muted={!p.active} search={p.name}>
                    <Td>
                      <Link href={`/products/${p.id}`} className="font-medium hover:text-accent">
                        {p.name}
                      </Link>
                      {!p.active && <span className="ml-1.5 text-xs text-ink-tertiary">archiviert</span>}
                    </Td>
                    <Td align="right" className="tnum font-medium">
                      {s?.onHand ? formatNumber(s.onHand) : "–"}
                    </Td>
                    <Td align="right" className="tnum hidden sm:table-cell">
                      {s?.incoming ? formatNumber(s.incoming) : "–"}
                    </Td>
                    <Td align="right" className="tnum hidden md:table-cell">
                      {s?.avgCostCents != null ? formatEur(s.avgCostCents) : "–"}
                    </Td>
                    <Td align="right" className="tnum">
                      {s?.soldQty ? formatNumber(s.soldQty) : "–"}
                    </Td>
                    <Td align="right" className="tnum hidden md:table-cell">
                      {s?.avgPriceCents != null ? formatEur(s.avgPriceCents) : "–"}
                    </Td>
                    <Td align="right" className="tnum">
                      {s?.marginPct != null ? (
                        <span className={s.marginPct < 0 ? "text-danger" : undefined}>
                          {(s.marginPct * 100).toLocaleString("de-DE", { maximumFractionDigits: 1 })} %
                          <span className="block text-xs text-ink-tertiary">{formatEur(s.profitCents)}</span>
                        </span>
                      ) : (
                        "–"
                      )}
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
