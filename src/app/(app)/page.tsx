import Link from "next/link";
import { getDashboardData } from "@/server/services/dashboard";
import { maybeAutoSync } from "@/server/services/lexware-autopilot";
import { getLexwareConfig } from "@/server/services/lexware";
import { db } from "@/server/db";
import { maybeDailyBackup } from "@/server/services/backup";
import { Card, StatCard, LinkButton } from "@/components/ui";
import { formatEur } from "@/lib/money";
import { formatDate, formatNumber } from "@/lib/format";
import { ArrowRight, CheckCircle2 } from "lucide-react";

export const dynamic = "force-dynamic";

export default async function DashboardPage() {
  await maybeAutoSync();
  void maybeDailyBackup();
  const [data, lexwareOpen, exportsToCheck, lexwareCfg, recent, lots] = await Promise.all([
    getDashboardData(),
    db.lexwareDoc.count({ where: { status: "OPEN" } }),
    db.exportDeclaration.count({ where: { status: { in: ["CHECK", "ERROR"] } } }),
    getLexwareConfig(),
    db.inventoryTransaction.findMany({
      orderBy: { createdAt: "desc" },
      take: 10,
      include: { product: { select: { id: true, name: true } } },
    }),
    db.purchaseLot.findMany({
      where: { qtyRemaining: { gt: 0 } },
      select: { productId: true, qtyRemaining: true, landedUnitCostEurCents: true, product: { select: { name: true } } },
    }),
  ]);

  const todos = [
    ...(!lexwareCfg ? [{ label: "Lexware verbinden – dann laufen Verkäufe automatisch ins Lager", count: null, href: "/lexware" }] : []),
    ...(lexwareOpen > 0 ? [{ label: "Fragen aus Lexware beantworten", count: lexwareOpen, href: "/lexware" }] : []),
    ...(exportsToCheck > 0 ? [{ label: "Ausfuhranmeldungen prüfen", count: exportsToCheck, href: "/lexware" }] : []),
  ];

  // Größte Posten im Lager (nach Warenwert)
  const byProduct = new Map<string, { name: string; qty: number; value: number }>();
  for (const lot of lots) {
    const e = byProduct.get(lot.productId) ?? { name: lot.product.name, qty: 0, value: 0 };
    e.qty += lot.qtyRemaining;
    e.value += lot.qtyRemaining * lot.landedUnitCostEurCents;
    byProduct.set(lot.productId, e);
  }
  const top = [...byProduct.entries()].sort((a, b) => b[1].value - a[1].value).slice(0, 8);

  return (
    <div className="flex flex-col gap-6">
      {/* Was ist zu tun? */}
      {todos.length === 0 ? (
        <div className="flex items-center gap-2 rounded-xl border border-ok/30 bg-ok-soft px-4 py-3 text-sm text-ok">
          <CheckCircle2 className="h-4 w-4" /> Nichts zu tun – alles ist verbucht.
        </div>
      ) : (
        <Card title="Zu tun">
          <ul className="flex flex-col divide-y divide-border">
            {todos.map((todo) => (
              <li key={todo.label}>
                <Link href={todo.href} className="flex items-center justify-between gap-2 py-2 text-sm hover:text-accent">
                  <span>
                    {todo.count !== null && (
                      <span className="tnum mr-2 inline-flex h-5 min-w-5 items-center justify-center rounded bg-warn-soft px-1 text-xs font-semibold text-warn">
                        {todo.count}
                      </span>
                    )}
                    {todo.label}
                  </span>
                  <ArrowRight className="h-4 w-4 shrink-0 text-ink-tertiary" />
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Lagerwert" value={formatEur(data.inventory.valueCents)} hint="EK netto, was da ist" href="/inventory" />
        <StatCard label="Im Lager" value={formatNumber(data.inventory.totalOnHand)} hint="Stück" href="/inventory" />
        <StatCard label="Kommt noch" value={formatNumber(data.purchase.openUnits)} hint={`aus ${data.purchase.openPoCount} Vorbestellungen`} href="/purchase-orders" />
        <StatCard label="Wert, der noch kommt" value={formatEur(data.purchase.openPurchaseValueCents)} hint="netto" href="/purchase-orders" />
      </div>

      <div className="flex flex-wrap gap-2">
        <LinkButton href="/inventory?buchen=1" variant="primary">
          Buchen (Liste oder Sprache)
        </LinkButton>
        <LinkButton href="/purchase-orders">Lieferung angekommen</LinkButton>
        <LinkButton href="/inventory">Bestand ansehen</LinkButton>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card title="Zuletzt gebucht">
          {recent.length === 0 ? (
            <p className="text-sm text-ink-tertiary">Noch keine Buchungen.</p>
          ) : (
            <ul className="flex flex-col divide-y divide-border">
              {recent.map((t) => (
                <li key={t.id} className="flex items-center gap-3 py-2 text-sm">
                  <span
                    className={`tnum w-10 shrink-0 text-right font-semibold ${t.qty < 0 ? "text-danger" : "text-ok"}`}
                  >
                    {t.qty > 0 ? `+${t.qty}` : t.qty}
                  </span>
                  <span className="min-w-0 flex-1">
                    <Link href={`/products/${t.product.id}`} className="block truncate hover:text-accent">
                      {t.product.name}
                    </Link>
                    {t.note && <span className="block truncate text-xs text-ink-tertiary">{t.note}</span>}
                  </span>
                  <span className="tnum shrink-0 text-xs text-ink-tertiary">{formatDate(t.createdAt)}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card title="Größte Posten im Lager">
          {top.length === 0 ? (
            <p className="text-sm text-ink-tertiary">Nichts im Lager.</p>
          ) : (
            <ul className="flex flex-col divide-y divide-border">
              {top.map(([id, p]) => (
                <li key={id} className="flex items-center gap-3 py-2 text-sm">
                  <Link href={`/products/${id}`} className="min-w-0 flex-1 truncate hover:text-accent">
                    {p.name}
                  </Link>
                  <span className="tnum shrink-0 text-ink-secondary">{formatNumber(p.qty)} Stk.</span>
                  <span className="tnum w-28 shrink-0 text-right font-medium">{formatEur(p.value)}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </div>
  );
}
