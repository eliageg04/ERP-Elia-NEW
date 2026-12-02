/**
 * Datenübernahme in einem Rutsch: Lieferanten, Kunden, Lagerbestand und
 * offene Vorbestellungen aus einem Daten-Paket (ZIP oder Ordner) einspielen.
 *
 *   npx tsx scripts/datenuebernahme.ts ~/Downloads/ERP-Daten.zip
 *   npx tsx scripts/datenuebernahme.ts ~/Downloads/ERP-Daten.zip --ersetzen
 *
 * Inhalt des Pakets:
 *   uebernahme.json     {"stichtag": "JJJJ-MM-TT", "erwartet": {"stueck": n, "wertCents": n}}
 *   lieferanten.csv     Name;Firma;E-Mail;Telefon;Straße;PLZ;Ort;Land;Einkauf 2026 netto (Info)
 *   kunden.csv          Name;E-Mail;Telefon;Straße;PLZ;Ort;Land
 *   bestand.csv         Bezeichnung;Menge;Einzelpreis            (EK netto je Stück/Case)
 *   vorbestellungen.csv Lieferant;Bezeichnung;Menge;Einzelpreis
 *
 * Sicherheit: Vorher wird die Datenbank nach backups/ kopiert. Ist schon
 * Bestand oder eine Vorbestellung im ERP, bricht das Skript ab – mit
 * --ersetzen werden Produkte, Bestände und Bestellungen vorher gelöscht
 * (Kunden, Lieferanten, Benutzer und Einstellungen bleiben).
 * Kunden und Lieferanten werden über den Namen abgeglichen, nie doppelt angelegt.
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
import { postInbound } from "../src/server/services/inventory";
import { wipeBusinessData } from "../src/server/services/reset";

type Row = Record<string, string>;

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

function readCsv(dir: string, name: string): Row[] {
  const file = findFile(dir, name);
  if (!file) fail(`${name} fehlt im Daten-Paket.`);
  return parseCsv(readFileSync(file, "utf8").replace(/^﻿/, "")) as Row[];
}

const col = (row: Row, ...names: string[]) => {
  for (const n of names) {
    const v = row[n]?.trim();
    if (v) return v;
  }
  return null;
};

const euro = (cents: number) =>
  (cents / 100).toLocaleString("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " €";

async function main() {
  const args = process.argv.slice(2);
  const replace = args.includes("--ersetzen");
  const input = args.find((a) => !a.startsWith("--"));
  if (!input) fail("Bitte das Daten-Paket angeben, z. B.: npx tsx scripts/datenuebernahme.ts ~/Downloads/ERP-Daten.zip");
  if (!existsSync(input)) fail(`Nicht gefunden: ${input}`);

  // ZIP entpacken
  let dir = input;
  if (input.toLowerCase().endsWith(".zip")) {
    dir = mkdtempSync(path.join(os.tmpdir(), "erp-daten-"));
    execFileSync("unzip", ["-o", "-q", input, "-d", dir]);
  }
  const metaFile = findFile(dir, "uebernahme.json");
  if (!metaFile) fail("uebernahme.json fehlt – ist das das richtige Daten-Paket?");
  const meta = JSON.parse(readFileSync(metaFile, "utf8")) as {
    stichtag: string;
    erwartet?: { stueck: number; wertCents: number };
  };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(meta.stichtag)) fail("Ungültiger Stichtag in uebernahme.json.");

  const suppliersCsv = readCsv(dir, "lieferanten.csv");
  const customersCsv = readCsv(dir, "kunden.csv");
  const stockCsv = readCsv(dir, "bestand.csv");
  const poCsv = readCsv(dir, "vorbestellungen.csv");

  // Vorab prüfen, damit nichts halb eingespielt wird
  for (const r of stockCsv) {
    const name = col(r, "Bezeichnung");
    const qty = Number(col(r, "Menge"));
    const price = parseMoneyToCents(col(r, "Einzelpreis"));
    if (!name || !Number.isInteger(qty) || qty <= 0 || price == null) fail(`Ungültige Bestandszeile: ${JSON.stringify(r)}`);
  }
  for (const r of poCsv) {
    if (!col(r, "Lieferant") || !col(r, "Bezeichnung") || !(Number(col(r, "Menge")) > 0) || parseMoneyToCents(col(r, "Einzelpreis")) == null) {
      fail(`Ungültige Vorbestellungszeile: ${JSON.stringify(r)}`);
    }
  }

  const admin = await db.user.findFirst({ where: { role: "ADMIN" }, orderBy: { createdAt: "asc" } });
  if (!admin) fail("Kein Admin-Benutzer gefunden – ist das ERP eingerichtet?");

  const lots = await db.purchaseLot.count({ where: { qtyRemaining: { gt: 0 } } });
  const openPos = await db.purchaseOrder.count({ where: { status: { not: "CANCELLED" } } });
  if ((lots > 0 || openPos > 0) && !replace) {
    fail(
      `Im ERP sind schon ${lots} Lager-Chargen und ${openPos} Bestellungen.\n` +
        `  Damit nichts doppelt gebucht wird, habe ich abgebrochen.\n` +
        `  Zum Ersetzen den Befehl mit --ersetzen am Ende ausführen (Kunden und Lieferanten bleiben).`
    );
  }

  // Backup der SQLite-Datenbank
  const dbFile = path.join(process.cwd(), "prisma", "erp.db");
  if (existsSync(dbFile)) {
    mkdirSync(path.join(process.cwd(), "backups"), { recursive: true });
    const target = path.join(process.cwd(), "backups", `erp-vor-uebernahme-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.db`);
    copyFileSync(dbFile, target);
    console.log(`Backup: ${target}`);
  }

  if (replace && (lots > 0 || openPos > 0)) {
    await db.$transaction((tx) => wipeBusinessData(tx), { timeout: 60_000 });
    console.log("Alte Produkte, Bestände und Bestellungen gelöscht.");
  }

  // ---- Lieferanten ----
  let supNew = 0;
  for (const r of suppliersCsv) {
    const name = col(r, "Name");
    if (!name) continue;
    const data = {
      email: col(r, "E-Mail"),
      phone: col(r, "Telefon"),
      street: col(r, "Straße"),
      zip: col(r, "PLZ"),
      city: col(r, "Ort"),
    };
    const volume = parseMoneyToCents(col(r, "Einkauf 2026 netto (Info)"));
    await db.$transaction(async (tx) => {
      const existing = await tx.supplier.findFirst({ where: { name } });
      if (existing) {
        await tx.supplier.update({
          where: { id: existing.id },
          data: {
            active: true,
            email: existing.email ?? data.email,
            phone: existing.phone ?? data.phone,
            street: existing.street ?? data.street,
            zip: existing.zip ?? data.zip,
            city: existing.city ?? data.city,
            ...(volume != null ? { legacyVolumeCents: volume } : {}),
          },
        });
      } else {
        await tx.supplier.create({
          data: {
            code: await nextNumber("SUP", tx),
            name,
            ...data,
            country: col(r, "Land") ?? undefined,
            legacyVolumeCents: volume ?? 0,
          },
        });
        supNew++;
      }
    });
  }
  console.log(`Lieferanten: ${suppliersCsv.length} (davon ${supNew} neu)`);

  // ---- Kunden ----
  let custNew = 0;
  for (const r of customersCsv) {
    const name = col(r, "Name");
    if (!name) continue;
    await db.$transaction(async (tx) => {
      const existing = await tx.customer.findFirst({ where: { name } });
      if (existing) {
        if (!existing.active) await tx.customer.update({ where: { id: existing.id }, data: { active: true } });
        return;
      }
      const country = col(r, "Land") ?? undefined;
      await tx.customer.create({
        data: {
          code: await nextNumber("KND", tx),
          name,
          company: col(r, "Firma"),
          email: col(r, "E-Mail"),
          phone: col(r, "Telefon"),
          billingStreet: col(r, "Straße"),
          billingZip: col(r, "PLZ"),
          billingCity: col(r, "Ort"),
          billingCountry: country,
          shippingStreet: col(r, "Straße"),
          shippingZip: col(r, "PLZ"),
          shippingCity: col(r, "Ort"),
          shippingCountry: country,
        },
      });
      custNew++;
    });
  }
  console.log(`Kunden: ${customersCsv.length} (davon ${custNew} neu)`);

  // ---- Lagerbestand ----
  let units = 0;
  let valueCents = 0;
  await db.$transaction(
    async (tx) => {
      for (const r of stockCsv) {
        const qty = Number(col(r, "Menge"));
        const price = parseMoneyToCents(col(r, "Einzelpreis"))!;
        const product = await findOrCreateProduct(tx, { name: col(r, "Bezeichnung")! });
        await postInbound(tx, {
          productId: product.id,
          qty,
          type: "CORRECTION",
          unitCostEurCents: price,
          refType: "DATENUEBERNAHME",
          refId: meta.stichtag,
          note: `Anfangsbestand zum ${meta.stichtag}`,
          userId: admin.id,
        });
        units += qty;
        valueCents += qty * price;
      }
    },
    { timeout: 120_000 }
  );
  console.log(`Lagerbestand: ${units} Stück, ${euro(valueCents)} netto`);

  // ---- Vorbestellungen (eine Bestellung je Lieferant) ----
  const bySupplier = new Map<string, Row[]>();
  for (const r of poCsv) {
    const s = col(r, "Lieferant")!;
    bySupplier.set(s, [...(bySupplier.get(s) ?? []), r]);
  }
  let poUnits = 0;
  let poValue = 0;
  for (const [supplierName, rows] of bySupplier) {
    await db.$transaction(async (tx) => {
      const supplier =
        (await tx.supplier.findFirst({ where: { name: supplierName } })) ??
        (await tx.supplier.create({ data: { code: await nextNumber("SUP", tx), name: supplierName } }));
      const po = await tx.purchaseOrder.create({
        data: {
          orderNumber: await nextNumber("PO", tx),
          supplierId: supplier.id,
          status: "ORDERED",
          orderedAt: new Date(`${meta.stichtag}T12:00:00Z`),
        },
      });
      let position = 0;
      for (const r of rows) {
        const qty = Math.round(Number(col(r, "Menge")));
        const price = parseMoneyToCents(col(r, "Einzelpreis"))!;
        const product = await findOrCreateProduct(tx, { name: col(r, "Bezeichnung")! });
        await tx.purchaseOrderLine.create({
          data: {
            purchaseOrderId: po.id,
            productId: product.id,
            position: ++position,
            enteredQty: qty,
            enteredUnitId: product.baseUnitId,
            unitFactor: 1,
            qtyOrdered: qty,
            unitPriceCents: price,
            lineTotalCents: qty * price,
          },
        });
        poUnits += qty;
        poValue += qty * price;
      }
      await writeAudit(
        { userId: admin.id, entityType: "PURCHASE_ORDER", entityId: po.id, action: "IMPORT", comment: `Vorbestellung ${po.orderNumber} (${supplierName}) aus Datenübernahme ${meta.stichtag}` },
        tx
      );
    });
  }
  console.log(`Vorbestellungen: ${bySupplier.size} Lieferanten, ${poUnits} Stück, ${euro(poValue)} netto`);

  // Lexware-Abgleich ab dem Stichtag – ältere Rechnungen stecken im Bestand
  await db.setting.upsert({
    where: { key: "lexwareSince" },
    create: { key: "lexwareSince", value: JSON.stringify(meta.stichtag) },
    update: { value: JSON.stringify(meta.stichtag) },
  });
  await writeAudit({
    userId: admin.id,
    entityType: "SETTING",
    entityId: "datenuebernahme",
    action: "IMPORT",
    comment: `Datenübernahme zum ${meta.stichtag}: ${units} Stück Bestand (${euro(valueCents)}), ${poUnits} Stück vorbestellt`,
  });

  if (meta.erwartet) {
    const ok = meta.erwartet.stueck === units && meta.erwartet.wertCents === valueCents;
    console.log(ok ? "✓ Bestand stimmt mit der Lagerliste überein." : `⚠ Erwartet waren ${meta.erwartet.stueck} Stück / ${euro(meta.erwartet.wertCents)}.`);
  }
  console.log(`✓ Fertig. Lexware-Abgleich startet ab ${meta.stichtag}.`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
