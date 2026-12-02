/**
 * Datenpflege per Paket (ZIP oder Ordner) – für Korrekturen, die Claude aus
 * Lexware vorbereitet hat. Alles ist optional; fehlt eine Datei, bleibt der Teil unberührt.
 *
 *   npx tsx scripts/datenpflege.ts ~/Desktop/ERP-Pflege.zip
 *
 *   lieferanten_aliase.csv  Name;Auch gebucht als (mit | getrennt);Einkauf netto;Rechnungen
 *       → Aliasnamen + Einkauf setzen; existiert ein Alias als eigener Großhändler,
 *         wird er in diesen zusammengeführt (Bestellungen wandern mit).
 *   kunden_umsatz.csv       Name;Lexware-ID;Umsatz netto;Rechnungen;Letzte Rechnung
 *   vorbestellungen.csv     Lieferant;Rechnung;Rechnungsdatum;Bezahlt;Bezeichnung;Menge;Einzelpreis
 *       → ersetzt alle offenen Vorbestellungen ohne Wareneingang. Bestellungen, bei
 *         denen schon etwas angekommen ist, bleiben und behalten ihre Mengen.
 *   importe_verwerfen       (leere Datei) → alle offenen Import-Prüfungen verwerfen
 *
 * Vorher wird die Datenbank nach backups/ gesichert.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { db } from "../src/server/db";
import { writeAudit } from "../src/server/audit";
import { nextNumber } from "../src/server/numbering";
import { parseCsv, parseMoneyToCents } from "../src/server/services/importing";
import { findOrCreateProduct } from "../src/server/services/matching";

type Row = Record<string, string>;
const OPEN = ["DRAFT", "ORDERED", "CONFIRMED", "PARTIALLY_SHIPPED", "SHIPPED", "PARTIALLY_RECEIVED"];

function fail(msg: string): never {
  console.error(`\n✗ ${msg}\n`);
  process.exit(1);
}

function findFile(dir: string, name: string): string | null {
  for (const entry of readdirSync(dir)) {
    const p = path.join(dir, entry);
    if (statSync(p).isDirectory()) {
      const found = findFile(p, name);
      if (found) return found;
    } else if (entry === name) return p;
  }
  return null;
}

const csvRows = (file: string) => parseCsv(readFileSync(file, "utf8").replace(/^﻿/, "")) as Row[];
const col = (r: Row, k: string) => r[k]?.trim() || null;
const day = (s: string | null) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T12:00:00Z`) : null);

async function main() {
  const input = process.argv.slice(2).find((a) => !a.startsWith("--"));
  if (!input || !existsSync(input)) fail("Bitte das Pflege-Paket angeben, z. B.: npx tsx scripts/datenpflege.ts ~/Desktop/ERP-Pflege.zip");
  let dir = input;
  if (input.toLowerCase().endsWith(".zip")) {
    dir = mkdtempSync(path.join(os.tmpdir(), "erp-pflege-"));
    execFileSync("unzip", ["-o", "-q", input, "-d", dir]);
  }
  const admin = await db.user.findFirst({ where: { role: "ADMIN" }, orderBy: { createdAt: "asc" } });
  if (!admin) fail("Kein Admin-Benutzer gefunden.");

  const dbFile = path.join(process.cwd(), "prisma", "erp.db");
  if (existsSync(dbFile)) {
    mkdirSync(path.join(process.cwd(), "backups"), { recursive: true });
    const target = path.join(process.cwd(), "backups", `erp-vor-pflege-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.db`);
    copyFileSync(dbFile, target);
    console.log(`Backup: ${target}`);
  }

  // ---------- Großhändler: Aliase + Zusammenführen ----------
  const aliasFile = findFile(dir, "lieferanten_aliase.csv");
  if (aliasFile) {
    let merged = 0;
    for (const r of csvRows(aliasFile)) {
      const name = col(r, "Name");
      if (!name) continue;
      const aliases = (col(r, "Auch gebucht als") ?? "").split("|").map((a) => a.trim()).filter(Boolean);
      const volume = parseMoneyToCents(col(r, "Einkauf netto"));
      const count = Number(col(r, "Rechnungen") ?? "");
      await db.$transaction(async (tx) => {
        const target =
          (await tx.supplier.findFirst({ where: { name } })) ??
          (await tx.supplier.create({ data: { code: await nextNumber("SUP", tx), name } }));
        for (const alias of aliases) {
          const dupe = await tx.supplier.findFirst({ where: { name: alias, id: { not: target.id } } });
          if (!dupe) continue;
          await tx.purchaseOrder.updateMany({ where: { supplierId: dupe.id }, data: { supplierId: target.id } });
          await tx.invoice.updateMany({ where: { supplierId: dupe.id }, data: { supplierId: target.id } });
          for (const m of await tx.supplierProductMapping.findMany({ where: { supplierId: dupe.id } })) {
            const clash = await tx.supplierProductMapping.findFirst({ where: { supplierId: target.id, supplierName: m.supplierName } });
            if (clash) await tx.supplierProductMapping.delete({ where: { id: m.id } });
            else await tx.supplierProductMapping.update({ where: { id: m.id }, data: { supplierId: target.id } });
          }
          await tx.supplier.delete({ where: { id: dupe.id } });
          merged++;
        }
        await tx.supplier.update({
          where: { id: target.id },
          data: {
            active: true,
            aliases: aliases.length ? aliases.join("\n") : target.aliases,
            ...(volume != null ? { legacyVolumeCents: volume } : {}),
            ...(Number.isFinite(count) && count > 0 ? { invoiceCount: count } : {}),
          },
        });
      });
    }
    console.log(`Großhändler: Aliasnamen gesetzt, ${merged} doppelte zusammengeführt`);
  }

  // ---------- Kunden: Lexware-ID + Umsatz ----------
  const custFile = findFile(dir, "kunden_umsatz.csv");
  if (custFile) {
    let n = 0;
    for (const r of csvRows(custFile)) {
      const name = col(r, "Name");
      if (!name) continue;
      const lexId = col(r, "Lexware-ID");
      const customer =
        (lexId ? await db.customer.findUnique({ where: { lexwareContactId: lexId } }) : null) ??
        (await db.customer.findFirst({ where: { name } }));
      if (!customer) continue;
      await db.customer.update({
        where: { id: customer.id },
        data: {
          ...(lexId && !customer.lexwareContactId ? { lexwareContactId: lexId } : {}),
          revenueCents: parseMoneyToCents(col(r, "Umsatz netto")) ?? 0,
          invoiceCount: Number(col(r, "Rechnungen") ?? 0) || 0,
          lastInvoiceAt: day(col(r, "Letzte Rechnung")),
        },
      });
      n++;
    }
    console.log(`Kunden: Umsatz bei ${n} Kunden eingetragen`);
  }

  // ---------- Vorbestellungen neu aufbauen ----------
  const poFile = findFile(dir, "vorbestellungen.csv");
  if (poFile) {
    const rows = csvRows(poFile).map((r) => ({
      supplier: col(r, "Lieferant")!,
      invoice: col(r, "Rechnung"),
      date: day(col(r, "Rechnungsdatum")),
      paid: (col(r, "Bezahlt") ?? "").toLowerCase().startsWith("j"),
      product: col(r, "Bezeichnung")!,
      qty: Math.round(Number(col(r, "Menge"))),
      price: parseMoneyToCents(col(r, "Einzelpreis")),
    }));
    for (const r of rows) {
      if (!r.supplier || !r.product || !(r.qty > 0) || r.price == null) fail(`Ungültige Vorbestellungszeile: ${JSON.stringify(r)}`);
    }

    const openPos = await db.purchaseOrder.findMany({
      where: { status: { in: OPEN } },
      include: { supplier: true, lines: { include: { product: true } }, goodsReceipts: { select: { id: true } } },
    });
    // Bestellungen mit Wareneingang bleiben – ihre Mengen werden von den neuen Zeilen abgezogen
    const kept = openPos.filter((po) => po.goodsReceipts.length > 0);
    const replace = openPos.filter((po) => po.goodsReceipts.length === 0);
    for (const po of kept) {
      const numbers = new Set((po.supplierOrderNumber ?? "").split(",").map((s) => s.trim()).filter(Boolean));
      const matched: Array<{ date: Date | null; paid: boolean }> = [];
      for (const line of po.lines) {
        let left = line.qtyOrdered;
        for (const r of rows) {
          if (left <= 0) break;
          if (r.qty <= 0 || r.product !== line.product.name) continue;
          const sup = await db.supplier.findFirst({ where: { name: r.supplier } });
          if (sup?.id !== po.supplierId) continue;
          const take = Math.min(left, r.qty);
          r.qty -= take;
          left -= take;
          if (r.invoice) numbers.add(r.invoice);
          matched.push({ date: r.date, paid: r.paid });
        }
      }
      if (numbers.size > 0) {
        const dates = matched.map((m) => m.date).filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime());
        await db.purchaseOrder.update({
          where: { id: po.id },
          data: {
            supplierOrderNumber: [...numbers].join(", "),
            ...(dates[0] ? { orderedAt: dates[0] } : {}),
            ...(!po.paidAt && matched.length > 0 && matched.every((m) => m.paid) ? { paidAt: dates[0] ?? new Date() } : {}),
          },
        });
      }
    }
    // Ersetzbare Bestellungen löschen (keine Sendungen/Eingänge dran)
    for (const po of replace) {
      await db.$transaction(async (tx) => {
        await tx.inboundShipmentItem.deleteMany({ where: { shipment: { purchaseOrderId: po.id } } });
        await tx.inboundShipment.deleteMany({ where: { purchaseOrderId: po.id } });
        await tx.purchaseOrderLine.deleteMany({ where: { purchaseOrderId: po.id } });
        await tx.purchaseOrder.delete({ where: { id: po.id } });
      });
    }
    // Neu anlegen: eine Bestellung je Lieferant + Rechnung
    const groups = new Map<string, typeof rows>();
    for (const r of rows.filter((x) => x.qty > 0)) {
      const k = `${r.supplier}|${r.invoice ?? ""}`;
      groups.set(k, [...(groups.get(k) ?? []), r]);
    }
    let units = 0;
    for (const group of groups.values()) {
      const first = group[0];
      await db.$transaction(async (tx) => {
        const supplier =
          (await tx.supplier.findFirst({ where: { name: first.supplier } })) ??
          (await tx.supplier.create({ data: { code: await nextNumber("SUP", tx), name: first.supplier } }));
        const po = await tx.purchaseOrder.create({
          data: {
            orderNumber: await nextNumber("PO", tx),
            supplierId: supplier.id,
            supplierOrderNumber: first.invoice,
            status: "ORDERED",
            orderedAt: first.date,
            paidAt: first.paid ? first.date ?? new Date() : null,
          },
        });
        let position = 0;
        for (const r of group) {
          const product = await findOrCreateProduct(tx, { name: r.product });
          await tx.purchaseOrderLine.create({
            data: {
              purchaseOrderId: po.id,
              productId: product.id,
              position: ++position,
              enteredQty: r.qty,
              enteredUnitId: product.baseUnitId,
              unitFactor: 1,
              qtyOrdered: r.qty,
              unitPriceCents: r.price!,
              lineTotalCents: r.qty * r.price!,
            },
          });
          units += r.qty;
        }
        await writeAudit(
          { userId: admin.id, entityType: "PURCHASE_ORDER", entityId: po.id, action: "IMPORT", comment: `Vorbestellung ${first.invoice ?? po.orderNumber} (${first.supplier}) aus Datenpflege` },
          tx
        );
      });
    }
    console.log(`Vorbestellungen: ${replace.length} ersetzt, ${kept.length} mit Wareneingang behalten, ${groups.size} neu angelegt (${units} Stück)`);
  }

  // ---------- Offene Importe verwerfen ----------
  if (findFile(dir, "importe_verwerfen")) {
    const batches = await db.importBatch.findMany({ where: { status: "REVIEW" }, select: { id: true } });
    const ids = batches.map((b) => b.id);
    await db.importItem.updateMany({ where: { batchId: { in: ids }, status: { in: ["PENDING", "EDITED"] } }, data: { status: "DISCARDED" } });
    await db.importBatch.updateMany({ where: { id: { in: ids } }, data: { status: "DISCARDED", processedAt: new Date() } });
    console.log(`Importe: ${ids.length} offene Prüfungen verworfen`);
  }

  await writeAudit({ userId: admin.id, entityType: "SETTING", entityId: "datenpflege", action: "IMPORT", comment: "Datenpflege-Paket eingespielt" });
  console.log("✓ Fertig.");
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
