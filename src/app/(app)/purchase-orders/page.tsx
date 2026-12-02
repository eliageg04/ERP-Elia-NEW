import Link from "next/link";
import { db } from "@/server/db";
import { getPoLineStatsBulk } from "@/server/services/purchasing";
import {
  PageHeader,
  Table,
  THead,
  Th,
  Td,
  Tr,
  StatusBadge,
  LinkButton,
  EmptyState,
  Badge,
  buttonClass,
} from "@/components/ui";
import { formatEur, toEurCents, weightedAverageCents } from "@/lib/money";
import { formatDate, formatNumber } from "@/lib/format";
import { label } from "@/lib/constants";
import { PoUploadForm } from "./po-upload-form";
import { PoDeliveredButton, PoPaidButton, PoLineArrival } from "./po-card-actions";
import { TableSearch } from "@/components/table-search";

export const dynamic = "force-dynamic";
export const maxDuration = 60; // KI-Analyse von PDF-Rechnungen braucht Zeit
export const metadata = { title: "Vorbestellungen" };

export default async function PurchaseOrdersPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string }>;
}) {
  const params = await searchParams;
  const view = params.view === "product" ? "product" : "supplier";

  const [suppliers, ai] = await Promise.all([
    db.supplier.findMany({ where: { active: true }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    db.integrationConfig.findUnique({ where: { provider: "AI" } }),
  ]);
  const aiEnabled = Boolean(
    (ai?.enabled && ai.config && JSON.parse(ai.config)?.apiKey) || process.env.ANTHROPIC_API_KEY
  );

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Vorbestellungen"
        subtitle="Was bestellt ist und noch kommt. Kommt Ware an: bei der Position „✓ angekommen“ klicken – sie geht ins Lager."
        actions={
          <LinkButton href="/purchase-orders/new" variant="primary">
            Neue Vorbestellung
          </LinkButton>
        }
      />

      {aiEnabled && <PoUploadForm suppliers={suppliers} aiEnabled={aiEnabled} />}

      {view === "supplier" ? <PoList /> : <ProductView />}

      <div className="text-sm">
        {view === "supplier" ? (
          <Link href="/purchase-orders?view=product" className="text-ink-tertiary hover:text-accent">
            Ansicht nach Produkt (Ø-EK je Produkt) →
          </Link>
        ) : (
          <Link href="/purchase-orders" className="text-ink-tertiary hover:text-accent">
            ← Zurück zur Liste nach Rechnungen
          </Link>
        )}
      </div>
    </div>
  );
}

// ---------- Vereinfachte Statusanzeige: Unterwegs → Teilweise da → Angekommen ----------

function simpleStatus(
  status: string,
  ordered: number,
  arrived: number
): { text: string; tone: "neutral" | "blue" | "amber" | "green" | "red" | "violet"; edge: string } {
  if (status === "CANCELLED") return { text: "Storniert", tone: "red", edge: "#e29a92" };
  if (status === "DRAFT") return { text: "In Erfassung", tone: "neutral", edge: "#8a8a92" };
  if (ordered > 0 && arrived >= ordered) return { text: "Angekommen ✓", tone: "green", edge: "#9fd19a" };
  if (arrived > 0) return { text: "Teilweise angekommen", tone: "amber", edge: "#dcb888" };
  return { text: "Unterwegs", tone: "blue", edge: "#8ab4f8" };
}

// ---------- Ansicht: Rechnungen (kompakt, jede Position direkt abhakbar) ----------

type PoWithLines = Awaited<ReturnType<typeof loadPos>>[number];

function loadPos() {
  return db.purchaseOrder.findMany({
    where: { status: { not: "CANCELLED" } },
    include: {
      supplier: true,
      lines: { include: { product: true }, orderBy: { position: "asc" } },
    },
    orderBy: [{ orderedAt: "desc" }, { createdAt: "desc" }],
    take: 300,
  });
}

async function PoList() {
  const pos = await loadPos();
  const statsMap = await getPoLineStatsBulk(pos.map((po) => po.id));
  const arrivedOf = (poId: string, lineId: string) =>
    (statsMap.get(poId) ?? []).find((x) => x.poLineId === lineId)?.arrived ?? 0;
  const openUnits = (po: PoWithLines) =>
    po.lines.reduce((a, l) => a + Math.max(0, l.qtyOrdered - arrivedOf(po.id, l.id)), 0);

  const open = pos.filter((po) => po.lines.length === 0 || openUnits(po) > 0);
  const done = pos.filter((po) => po.lines.length > 0 && openUnits(po) === 0);

  const row = (po: PoWithLines, isOpen: boolean) => {
    const valueEur = po.lines.reduce((a, l) => a + toEurCents(l.lineTotalCents, po.fxRate), 0);
    const openLines = po.lines.filter((l) => l.qtyOrdered - arrivedOf(po.id, l.id) > 0);
    const search = [po.supplierOrderNumber, po.supplier.name, ...po.lines.map((l) => l.product.name)].join(" ");
    return (
      <div key={po.id} data-search={search.toLowerCase()} className="border-b border-border px-4 py-3 last:border-b-0">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <Link href={`/purchase-orders/${po.id}`} className="font-medium hover:text-accent">
              {po.supplierOrderNumber ?? <span className="text-warn">Rechnungsnr. fehlt</span>}
            </Link>
            <span className="block truncate text-xs text-ink-tertiary">
              {po.supplier.name} · {formatDate(po.orderedAt)}
            </span>
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
            <span className="tnum text-sm font-medium">{formatEur(valueEur)}</span>
            {!po.paidAt && isOpen && <PoPaidButton poId={po.id} paid={false} />}
            {isOpen && openLines.length > 1 && <PoDeliveredButton poId={po.id} label="✓ Alles angekommen" size="sm" />}
          </div>
        </div>
        {isOpen && (
          <ul className="mt-2 flex flex-col gap-1 border-l-2 border-border pl-3">
            {po.lines.map((l) => {
              const lineOpen = Math.max(0, l.qtyOrdered - arrivedOf(po.id, l.id));
              return (
                <li key={l.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                  <span className="min-w-0 flex-1">
                    <span className="tnum font-medium">{formatNumber(l.qtyOrdered)} ×</span>{" "}
                    <Link href={`/products/${l.productId}`} className="hover:text-accent">
                      {l.product.name}
                    </Link>
                    {lineOpen > 0 && lineOpen < l.qtyOrdered && (
                      <span className="ml-2 text-xs text-warn">noch {formatNumber(lineOpen)} offen</span>
                    )}
                  </span>
                  <PoLineArrival lineId={l.id} ordered={l.qtyOrdered} open={lineOpen} />
                </li>
              );
            })}
            {po.lines.length === 0 && (
              <li className="text-sm text-ink-tertiary">
                Noch keine Positionen –{" "}
                <Link href={`/purchase-orders/${po.id}`} className="text-accent hover:underline">
                  jetzt erfassen
                </Link>
              </li>
            )}
          </ul>
        )}
        {!isOpen && (
          <p className="mt-0.5 text-xs text-ink-tertiary">
            {po.lines.map((l) => `${formatNumber(l.qtyOrdered)} × ${l.product.name}`).join(" · ")}
          </p>
        )}
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-4">
      <TableSearch targetId="vorbestellungen" placeholder="Suchen: Rechnung, Lieferant, Produkt…" />
      <div id="vorbestellungen" className="flex flex-col gap-4">
        <section className="rounded-xl border border-border bg-surface">
          <h2 className="border-b border-border px-4 py-3 text-sm font-semibold">
            Kommt noch <span className="text-ink-tertiary">({open.length})</span>
          </h2>
          {open.length === 0 ? (
            <p className="px-4 py-6 text-sm text-ink-tertiary">Alles angekommen – nichts mehr offen.</p>
          ) : (
            open.map((po) => row(po, true))
          )}
        </section>
        {done.length > 0 && (
          <details className="rounded-xl border border-border bg-surface">
            <summary className="cursor-pointer select-none px-4 py-3 text-sm font-semibold hover:bg-canvas/60">
              Angekommen <span className="text-ink-tertiary">({done.length})</span>
            </summary>
            <div className="border-t border-border">{done.map((po) => row(po, false))}</div>
          </details>
        )}
      </div>
    </div>
  );
}

// ---------- Ansicht: Bestellzeilen je Produkt ----------

async function ProductView() {
  const lines = await db.purchaseOrderLine.findMany({
    where: { purchaseOrder: { status: { notIn: ["DRAFT", "CANCELLED"] } } },
    include: {
      product: { include: { baseUnit: true } },
      purchaseOrder: { include: { supplier: true } },
    },
    orderBy: { createdAt: "desc" },
  });

  type Group = {
    productId: string;
    name: string;
    sku: string;
    baseUnitName: string;
    totalQty: number;
    totalCostEur: number;
    entries: Array<{ qty: number; unitPriceCents: number }>;
    rows: Array<{
      lineId: string;
      supplierId: string;
      supplierName: string;
      poId: string;
      poNumber: string;
      poStatus: string;
      qty: number;
      unitEur: number | null;
    }>;
  };

  const groups = new Map<string, Group>();
  for (const l of lines) {
    const g = groups.get(l.productId) ?? {
      productId: l.productId,
      name: l.product.name,
      sku: l.product.sku,
      baseUnitName: l.product.baseUnit.name,
      totalQty: 0,
      totalCostEur: 0,
      entries: [],
      rows: [],
    };
    const lineTotalEur = toEurCents(l.lineTotalCents, l.purchaseOrder.fxRate);
    const unitEur = l.qtyOrdered > 0 ? Math.round(lineTotalEur / l.qtyOrdered) : null;
    g.totalQty += l.qtyOrdered;
    g.totalCostEur += lineTotalEur;
    if (l.qtyOrdered > 0 && unitEur !== null) {
      g.entries.push({ qty: l.qtyOrdered, unitPriceCents: unitEur });
    }
    g.rows.push({
      lineId: l.id,
      supplierId: l.purchaseOrder.supplierId,
      supplierName: l.purchaseOrder.supplier.name,
      poId: l.purchaseOrderId,
      poNumber: l.purchaseOrder.supplierOrderNumber ?? l.purchaseOrder.orderNumber,
      poStatus: l.purchaseOrder.status,
      qty: l.qtyOrdered,
      unitEur,
    });
    groups.set(l.productId, g);
  }
  const sorted = [...groups.values()].sort((a, b) => a.name.localeCompare(b.name, "de"));

  if (sorted.length === 0) {
    return (
      <EmptyState
        title="Noch keine Bestellzeilen"
        hint="Es gibt noch keine bestellten Positionen (Entwürfe und stornierte Bestellungen werden hier nicht gezählt)."
      />
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {sorted.map((g) => {
        const prices = g.entries.map((e) => e.unitPriceCents);
        const avg = weightedAverageCents(g.entries);
        const lowest = prices.length ? Math.min(...prices) : null;
        const highest = prices.length ? Math.max(...prices) : null;
        return (
          <details key={g.productId} className="rounded-lg border border-border bg-surface">
            <summary className="cursor-pointer select-none px-4 py-3 hover:bg-canvas/60">
              <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
                <div className="min-w-[200px]">
                  <Link href={`/products/${g.productId}`} className="font-medium hover:text-accent">
                    {g.name}
                  </Link>
                  <span className="block text-xs text-ink-tertiary">{g.sku}</span>
                </div>
                <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-sm">
                  <span>
                    <span className="block text-xs text-ink-tertiary">Gesamtmenge</span>
                    <span className="tnum font-medium">
                      {formatNumber(g.totalQty)} {g.baseUnitName}
                    </span>
                  </span>
                  <span>
                    <span className="block text-xs text-ink-tertiary">Gewichteter Ø-EK</span>
                    <span className="tnum font-medium">{formatEur(avg)}</span>
                  </span>
                  <span>
                    <span className="block text-xs text-ink-tertiary">Niedrigster</span>
                    <span className="tnum">{formatEur(lowest)}</span>
                  </span>
                  <span>
                    <span className="block text-xs text-ink-tertiary">Höchster</span>
                    <span className="tnum">{formatEur(highest)}</span>
                  </span>
                  <span>
                    <span className="block text-xs text-ink-tertiary">Gesamtkosten</span>
                    <span className="tnum font-medium">{formatEur(g.totalCostEur)}</span>
                  </span>
                </div>
              </div>
            </summary>
            <div className="border-t border-border p-3">
              <Table className="border-0">
                <THead>
                  <tr>
                    <Th>Lieferant</Th>
                    <Th>Rechnung</Th>
                    <Th>Status</Th>
                    <Th align="right">Menge</Th>
                    <Th align="right">EK/Basiseinheit (EUR)</Th>
                  </tr>
                </THead>
                <tbody>
                  {g.rows.map((r) => (
                    <Tr key={r.lineId}>
                      <Td>
                        <Link href={`/suppliers/${r.supplierId}`} className="hover:text-accent">
                          {r.supplierName}
                        </Link>
                      </Td>
                      <Td>
                        <Link href={`/purchase-orders/${r.poId}`} className="font-medium hover:text-accent">
                          {r.poNumber}
                        </Link>
                      </Td>
                      <Td>
                        <StatusBadge status={r.poStatus} />
                      </Td>
                      <Td align="right">{formatNumber(r.qty)}</Td>
                      <Td align="right">{formatEur(r.unitEur)}</Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
            </div>
          </details>
        );
      })}
    </div>
  );
}
