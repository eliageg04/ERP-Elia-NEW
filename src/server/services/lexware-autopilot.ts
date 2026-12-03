import type { Prisma } from "@prisma/client";
import { db } from "../db";
import { AppError } from "../errors";
import { writeAudit, writeEvent } from "../audit";
import { nextNumber } from "../numbering";
import { getLexwareConfig, listVouchers, getInvoice, getVoucher, getFile } from "./lexware";
import { extractInvoiceFromPdf, getAiApiKey } from "./pdf-extract";
import { normalizeName, similarity, findOrCreateProduct } from "./matching";
import { getStock, postInbound, postOutbound } from "./inventory";
import { maybeRefreshLexwareStats } from "./lexware-stats";
import { scanExportFolder } from "./zoll24";

// ============================================================
// Lexware-Autopilot: holt Verkaufs- und Eingangsrechnungen aus
// Lexware, bucht Eindeutiges selbst und stellt bei allem anderen
// eine Frage (Seite „Lexware-Abgleich“). Antworten werden gelernt.
// ============================================================

// Buchungskategorien der Gruppe „Material/Waren“ (ohne Bezugsnebenkosten)
const GOODS_CATEGORY_IDS = new Set([
  "97938aa5-c5a7-4d31-bdac-a19209ba432e", // Wareneinkauf
  "dba64b05-85f7-4359-8e83-a2556a62eeac", // Innergemeinschaftlicher Erwerb
  "efa82f42-fd85-11e1-a21f-0800200c9a66", // Material/Waren
  "97704fd4-0e83-4c5b-a09c-1b4289644d10", // Materialeinkauf
]);

const SETTING_SINCE = "lexwareSince";
const SETTING_LAST_SYNC = "lexwareLastSync";
const AUTO_SYNC_INTERVAL_MS = 10 * 60 * 1000;
const OPEN_PO_STATUSES = ["ORDERED", "CONFIRMED", "PARTIALLY_SHIPPED", "SHIPPED", "PARTIALLY_RECEIVED"];

export type SyncResult = {
  newSales: number;
  newPurchases: number;
  autoBooked: number;
  openQuestions: number;
  skipped: number;
  notes: string[];
};

export const DECISION_LABELS: Record<string, string> = {
  FROM_STOCK: "Aus dem Lager",
  STOCK: "Ins Lager",
  PREORDER: "Vorbestellt (kommt noch)",
  EXISTING_PO: "Schon als Vorbestellung erfasst",
  PASSTHROUGH: "Durchläufer",
  IGNORE: "Ignorieren",
};

export function aliasKey(name: string): string {
  return normalizeName(name).replace(/\s+/g, " ").trim();
}

function isCaseUnit(name: string, unit: string | null | undefined): boolean {
  return /\bcase\b/i.test(name) || /\bcase\b/i.test(unit ?? "");
}

/** Wie viele Rechnungs-Einheiten ergeben eine Einheit im Lager? null = unbekannt (Frage). */
function unitsPerStockUnit(
  lineName: string,
  unit: string | null | undefined,
  productName: string | null,
  learned: number | null | undefined
): number | null {
  if (learned) return learned;
  if (isCaseUnit(lineName, unit)) return 1;
  // Box-Produkte im Lager (z. B. „NFL Inception Box“) zählen Boxen 1:1
  if (productName && /\bbox\b/i.test(productName) && /\bbox\b/i.test(`${lineName} ${unit ?? ""}`)) return 1;
  return null;
}

async function getSetting<T>(key: string): Promise<T | null> {
  const row = await db.setting.findUnique({ where: { key } });
  if (!row) return null;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return null;
  }
}

async function setSetting(key: string, value: unknown) {
  const v = JSON.stringify(value);
  await db.setting.upsert({ where: { key }, create: { key, value: v }, update: { value: v } });
}

/** Lexware-Datum („2026-11-23T00:00:00.000+01:00“) als Kalendertag speichern – nicht in UTC auf den Vortag kippen. */
function lexDate(value: string | null | undefined): Date | null {
  return value ? new Date(`${value.slice(0, 10)}T12:00:00Z`) : null;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export async function getSyncSince(): Promise<string> {
  return (await getSetting<string>(SETTING_SINCE)) ?? today();
}

export async function setSyncSince(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new AppError("Bitte ein gültiges Datum angeben.");
  await setSetting(SETTING_SINCE, date);
}

export async function getLastSync(): Promise<string | null> {
  return getSetting<string>(SETTING_LAST_SYNC);
}

// ---------- Sync ----------

let running: Promise<SyncResult> | null = null;

export function isSyncRunning() {
  return running !== null;
}

export function runLexwareSync(userId?: string | null): Promise<SyncResult> {
  if (!running) {
    running = doSync(userId ?? null).finally(() => {
      running = null;
    });
  }
  return running;
}

/** Startet im Hintergrund einen Abgleich, wenn der letzte länger als 10 Minuten her ist. */
export async function maybeAutoSync() {
  if (running || !(await getLexwareConfig())) return;
  const last = await getLastSync();
  if (last && Date.now() - new Date(last).getTime() < AUTO_SYNC_INTERVAL_MS) return;
  runLexwareSync(null)
    .then(() => maybeRefreshLexwareStats())
    .then(() => scanExportFolder())
    .catch(() => {
      // Fehler stehen beim nächsten manuellen Abgleich auf der Seite
    });
}

async function doSync(userId: string | null): Promise<SyncResult> {
  const cfg = await getLexwareConfig();
  if (!cfg) {
    throw new AppError("Lexware ist nicht verbunden. Bitte unter Einstellungen → Integrationen den API-Schlüssel hinterlegen.");
  }
  const sinceSetting = await getSetting<string>(SETTING_SINCE);
  const since = sinceSetting ?? today();
  if (!sinceSetting) await setSetting(SETTING_SINCE, since);

  const result: SyncResult = { newSales: 0, newPurchases: 0, autoBooked: 0, openQuestions: 0, skipped: 0, notes: [] };
  try {
    // --- Verkaufsrechnungen ---
    const sales = await listVouchers(cfg, { voucherType: "invoice", voucherStatus: "open,paid,paidoff", voucherDateFrom: since });
    for (const v of sales) {
      if (await db.lexwareDoc.findUnique({ where: { lexwareId: v.id } })) continue;
      const inv = await getInvoice(cfg, v.id);
      const lines = (inv.lineItems ?? [])
        .filter((li) => li.type !== "text" && (li.quantity ?? 0) > 0 && li.name)
        .map((li, i) => ({
          position: i + 1,
          name: li.name!.trim(),
          qty: li.quantity!,
          unit: li.unitName ?? null,
          unitNetCents: li.unitPrice?.netAmount != null ? Math.round(li.unitPrice.netAmount * 100) : null,
        }));
      const saleNumber = inv.voucherNumber ?? v.voucherNumber ?? null;
      const alreadyBooked = await bookedByHand(saleNumber);
      await db.lexwareDoc.create({
        data: {
          lexwareId: v.id,
          kind: "SALE",
          number: saleNumber,
          date: lexDate(inv.voucherDate ?? v.voucherDate),
          contactName: inv.address?.name ?? v.contactName ?? null,
          totalCents: Math.round((v.totalAmount ?? 0) * 100),
          paid: ["paid", "paidoff"].includes(v.voucherStatus),
          status: alreadyBooked ? "DONE" : lines.length > 0 ? "OPEN" : "SKIPPED",
          resolvedAt: alreadyBooked ? new Date() : null,
          note: alreadyBooked
            ? "Schon von Hand gebucht (Buchungsliste)"
            : lines.length > 0
              ? null
              : "Keine Artikelpositionen",
          lines: { create: lines },
        },
      });
      result.newSales++;
    }

    // --- Eingangsrechnungen (nur Ware) ---
    const purchases = await listVouchers(cfg, {
      voucherType: "purchaseinvoice",
      voucherStatus: "open,paid,paidoff,transferred,sepadebit,unchecked",
      voucherDateFrom: since,
    });
    const aiKey = await getAiApiKey();
    let missingAi = 0;
    for (const v of purchases) {
      if (await db.lexwareDoc.findUnique({ where: { lexwareId: v.id } })) continue;
      const voucher = await getVoucher(cfg, v.id);
      const categories = (voucher.voucherItems ?? []).map((i) => i.categoryId).filter(Boolean) as string[];
      if (categories.length === 0) continue; // noch nicht fertig gebucht → beim nächsten Abgleich erneut
      const base = {
        lexwareId: v.id,
        kind: "PURCHASE",
        number: voucher.voucherNumber ?? v.voucherNumber ?? null,
        date: lexDate(voucher.voucherDate ?? v.voucherDate),
        contactName: v.contactName ?? voucher.contactName ?? null,
        totalCents: Math.round((voucher.totalGrossAmount ?? v.totalAmount ?? 0) * 100),
        paid: ["paid", "paidoff", "transferred", "sepadebit"].includes(v.voucherStatus),
      };
      if (!categories.some((c) => GOODS_CATEGORY_IDS.has(c))) {
        await db.lexwareDoc.create({ data: { ...base, status: "SKIPPED", note: "Kein Wareneinkauf" } });
        result.skipped++;
        continue;
      }
      if (await bookedByHand(base.number)) {
        await db.lexwareDoc.create({
          data: { ...base, status: "DONE", resolvedAt: new Date(), note: "Schon von Hand gebucht (Buchungsliste)" },
        });
        result.skipped++;
        continue;
      }
      // Schon als Vorbestellung im ERP (gleiche Rechnungsnummer)? Dann nicht erneut fragen.
      if (base.number) {
        const po = await db.purchaseOrder.findFirst({
          where: { supplierOrderNumber: base.number, status: { not: "CANCELLED" } },
        });
        if (po) {
          if (base.paid && !po.paidAt) {
            await db.purchaseOrder.update({ where: { id: po.id }, data: { paidAt: base.date ?? new Date() } });
          }
          await db.lexwareDoc.create({
            data: { ...base, status: "DONE", resolvedAt: new Date(), note: `Gehört zu Vorbestellung ${base.number}` },
          });
          result.skipped++;
          continue;
        }
      }
      const fileId = voucher.files?.[0];
      if (!fileId) {
        await db.lexwareDoc.create({ data: { ...base, status: "OPEN", note: "In Lexware ist kein Beleg-PDF angehängt." } });
        result.newPurchases++;
        continue;
      }
      if (!aiKey) {
        // Ohne KI kann das PDF nicht gelesen werden → Elia trägt kurz selbst ein, was drin ist
        await db.lexwareDoc.create({ data: { ...base, status: "OPEN", note: MANUAL_NOTE } });
        result.newPurchases++;
        missingAi++;
        continue;
      }
      let note: string | null = null;
      let lines: Awaited<ReturnType<typeof purchaseLineSuggestions>> = [];
      try {
        const file = await getFile(cfg, fileId);
        const extracted = await extractInvoiceFromPdf(file.data, file.mediaType);
        lines = await purchaseLineSuggestions(extracted.items, base.contactName);
        if (lines.length === 0) note = "Auf dem Beleg wurden keine Artikel erkannt.";
      } catch (err) {
        note = `Beleg konnte nicht gelesen werden: ${err instanceof Error ? err.message : "unbekannter Fehler"}`;
      }
      const created = await db.lexwareDoc.create({
        data: { ...base, status: "OPEN", note, lines: { create: lines } },
        include: { lines: true },
      });
      result.newPurchases++;
      // Eindeutig schon vorbestellt (gleicher Lieferant + Produkt): ohne Rückfrage verknüpfen
      if (!note && created.lines.length > 0 && created.lines.every((l) => l.decision === "EXISTING_PO" && l.productId)) {
        try {
          await resolveDoc(
            created.id,
            created.lines.map((l) => ({
              lineId: l.id,
              decision: "EXISTING_PO",
              productId: l.productId,
              newProductName: null,
              caseQty: l.caseQty,
              caseNetCents: l.caseNetCents,
            })),
            userId
          );
          result.autoBooked++;
        } catch {
          // bleibt als Frage stehen
        }
      }
    }
    void missingAi; // Einkäufe ohne KI stehen als Frage auf der Abgleich-Seite

    // Offene Verkäufe automatisch buchen, wo möglich
    result.autoBooked += await processOpenSales(userId);
  } finally {
    await setSetting(SETTING_LAST_SYNC, new Date().toISOString());
  }
  result.openQuestions = await db.lexwareDoc.count({ where: { status: "OPEN" } });
  return result;
}

// ---------- Vorschläge für Eingangsrechnungen ----------

async function findProductForName(name: string) {
  const alias = await db.productAlias.findUnique({ where: { alias: aliasKey(name) } });
  if (alias?.productId) {
    const p = await db.product.findUnique({ where: { id: alias.productId } });
    if (p) return { product: p, alias };
  }
  const exact = await db.product.findFirst({ where: { name: { equals: name.trim() } } });
  return { product: exact, alias };
}

// Vorschlag für unbekannte Bezeichnungen: alle Wörter des Produktnamens müssen
// in der Rechnungszeile vorkommen (NFL = Football usw.). Wird nur vorausgewählt,
// nie automatisch gebucht.
const TOKEN_SYNONYMS: Record<string, string> = { nfl: "football", nba: "basketball", mlb: "baseball", ucl: "uefa" };
const TOKEN_FILLER = new Set(["topps", "panini", "hobby", "sealed", "factory"]);
const UNIT_TOKENS = new Set(["case", "box"]);

function tokens(name: string): string[] {
  return normalizeName(name)
    .split(" ")
    .map((t) => TOKEN_SYNONYMS[t] ?? t)
    .filter((t) => t && !TOKEN_FILLER.has(t));
}

type ProductRef = { id: string; name: string };

export function suggestProduct(lineName: string, products: ProductRef[]): ProductRef | null {
  const lt = new Set(tokens(lineName));
  let best: ProductRef | null = null;
  let bestScore = 0;
  let tie = false;
  for (const p of products) {
    const all = tokens(p.name);
    const core = all.filter((t) => !UNIT_TOKENS.has(t));
    if (core.length < 2 || !core.every((t) => lt.has(t))) continue;
    const unitMatch = all.some((t) => UNIT_TOKENS.has(t) && lt.has(t));
    const score = core.length + (unitMatch ? 0.5 : 0);
    if (score > bestScore) {
      best = p;
      bestScore = score;
      tie = false;
    } else if (score === bestScore) tie = true;
  }
  return tie ? null : best;
}

async function purchaseLineSuggestions(
  items: Array<{ description: string; quantity: number; unit: string | null; unitPrice: number | null; totalPrice: number | null }>,
  contactName: string | null
) {
  // Gleiche Artikel mit gleichem Preis, die auf mehrere Zeilen verteilt sind, zusammenfassen
  const merged: Array<{ name: string; qty: number; unit: string | null; unitNet: number | null }> = [];
  for (const item of items) {
    if (!item.description?.trim() || !(item.quantity > 0)) continue;
    const name = item.description.trim();
    const unitNet =
      item.unitPrice != null ? item.unitPrice : item.totalPrice != null ? item.totalPrice / item.quantity : null;
    const same = merged.find(
      (m) =>
        aliasKey(m.name) === aliasKey(name) &&
        m.unit === item.unit &&
        (m.unitNet == null || unitNet == null
          ? m.unitNet === unitNet
          : Math.abs(m.unitNet - unitNet) <= Math.max(m.unitNet, unitNet) * 0.01)
    );
    if (same) {
      // Durchschnittspreis (Rundungs-Cents zwischen den Zeilen)
      if (same.unitNet != null && unitNet != null) {
        same.unitNet = (same.unitNet * same.qty + unitNet * item.quantity) / (same.qty + item.quantity);
      }
      same.qty += item.quantity;
    } else merged.push({ name, qty: item.quantity, unit: item.unit, unitNet });
  }

  const products = await db.product.findMany({ where: { active: true }, select: { id: true, name: true } });
  const out = [];
  let position = 0;
  for (const m of merged) {
    const { name, unitNet } = m;
    const item = { quantity: m.qty, unit: m.unit };
    const found = await findProductForName(name);
    const alias = found.alias;
    const product = found.product ?? suggestProduct(name, products);
    const perCase = unitsPerStockUnit(name, item.unit, product?.name ?? null, alias?.unitsPerCase);
    const caseQty = perCase ? Math.round(item.quantity / perCase) : null;
    let decision = alias?.lastDecision ?? "STOCK";
    if (product && (await openPreorderExists(product.id, contactName))) decision = "EXISTING_PO";
    out.push({
      position: ++position,
      name,
      qty: item.quantity,
      unit: item.unit,
      unitNetCents: unitNet != null ? Math.round(unitNet * 100) : null,
      productId: product?.id ?? null,
      caseQty,
      caseNetCents: unitNet != null && perCase ? Math.round(unitNet * perCase * 100) : null,
      decision,
      question: "Wo gehört die Ware hin?",
    });
  }
  return out;
}

async function openPreorderExists(productId: string, contactName: string | null): Promise<boolean> {
  const lines = await db.purchaseOrderLine.findMany({
    where: { productId, purchaseOrder: { status: { in: OPEN_PO_STATUSES } } },
    include: { purchaseOrder: { include: { supplier: true } } },
  });
  return lines.some((l) => !contactName || similarity(contactName, l.purchaseOrder.supplier.name) >= 0.55);
}

// ---------- Verkäufe automatisch buchen ----------

/** Geht alle offenen Verkaufsrechnungen durch und bucht, was eindeutig ist. */
export async function processOpenSales(userId: string | null): Promise<number> {
  const docs = await db.lexwareDoc.findMany({
    where: { kind: "SALE", status: "OPEN" },
    include: { lines: true },
    orderBy: { date: "asc" },
  });
  const products = docs.length > 0 ? await db.product.findMany({ where: { active: true }, select: { id: true, name: true } }) : [];
  let booked = 0;
  for (const doc of docs) {
    for (const line of doc.lines) {
      if (line.status !== "OPEN") continue;
      const { product, alias } = await findProductForName(line.name);
      if (alias?.passthrough) {
        await db.lexwareLine.update({
          where: { id: line.id },
          data: { status: "AUTO", decision: "PASSTHROUGH", result: "Durchläufer (gelernt) – kein Lagerabgang" },
        });
        continue;
      }
      if (!product) {
        // Nie raten und buchen – nur Vorschlag vorausfüllen, Elia bestätigt
        const guess = suggestProduct(line.name, products);
        const perCase = unitsPerStockUnit(line.name, line.unit, guess?.name ?? null, alias?.unitsPerCase);
        const cases = perCase && Number.isInteger(line.qty / perCase) ? line.qty / perCase : null;
        await db.lexwareLine.update({
          where: { id: line.id },
          data: guess
            ? {
                productId: guess.id,
                caseQty: cases,
                decision: "FROM_STOCK",
                question: `Ist das „${guess.name}“ aus deinem Lager? Dann einfach übernehmen – sonst Durchläufer wählen.`,
              }
            : {
                caseQty: cases,
                question: "Unbekanntes Produkt – kommt es aus deinem Lager oder ist es ein Durchläufer?",
              },
        });
        continue;
      }
      const perCase = unitsPerStockUnit(line.name, line.unit, product.name, alias?.unitsPerCase);
      if (!perCase) {
        await db.lexwareLine.update({
          where: { id: line.id },
          data: { productId: product.id, question: `Wie viele Cases sind ${line.qty} × ${line.unit ?? "Stück"}?` },
        });
        continue;
      }
      const cases = line.qty / perCase;
      if (!Number.isInteger(cases)) {
        await db.lexwareLine.update({
          where: { id: line.id },
          data: { productId: product.id, question: `${line.qty} ${line.unit ?? "Stück"} ergeben keine ganzen Cases – bitte Menge prüfen.` },
        });
        continue;
      }
      const stock = await getStock(product.id);
      if (stock.onHand < cases) {
        await db.lexwareLine.update({
          where: { id: line.id },
          data: {
            productId: product.id,
            caseQty: cases,
            question: `Nur ${stock.onHand} × ${product.name} im Lager, verkauft wurden ${cases}. Durchläufer, oder fehlt noch ein Wareneingang?`,
          },
        });
        continue;
      }
      await db.$transaction(async (tx) => {
        await postOutbound(tx, {
          productId: product.id,
          qty: cases,
          type: "ADJUSTMENT",
          refType: "LEXWARE",
          refId: doc.lexwareId,
          note: `Verkauf ${doc.number ?? ""} an ${doc.contactName ?? "Kunde"} (Lexware)`.trim(),
          userId,
          unitPriceCents: line.unitNetCents != null ? line.unitNetCents * perCase : null,
        });
        await tx.lexwareLine.update({
          where: { id: line.id },
          data: {
            productId: product.id,
            caseQty: cases,
            caseNetCents: line.unitNetCents != null ? line.unitNetCents * perCase : null,
            decision: "FROM_STOCK",
            status: "AUTO",
            question: null,
            result: `${cases} × ${product.name} aus dem Lager ausgebucht`,
          },
        });
      });
      booked++;
    }
    const open = await db.lexwareLine.count({ where: { docId: doc.id, status: "OPEN" } });
    if (open === 0) {
      await db.lexwareDoc.update({ where: { id: doc.id }, data: { status: "DONE", resolvedAt: new Date() } });
      await writeEvent({
        type: "LEXWARE_SALE_BOOKED",
        entityType: "LEXWARE_DOC",
        entityId: doc.id,
        summary: `Verkauf ${doc.number ?? ""} an ${doc.contactName ?? "Kunde"} automatisch gebucht`,
        userId,
      });
    }
  }
  return booked;
}

// ---------- Antworten auf Fragen buchen ----------

export type LineAnswer = {
  lineId: string;
  decision: string;
  productId: string | null;
  newProductName: string | null;
  caseQty: number | null;
  caseNetCents: number | null;
};

async function findOrCreateSupplier(tx: Prisma.TransactionClient, name: string) {
  const suppliers = await tx.supplier.findMany({ where: { active: true } });
  let best: (typeof suppliers)[number] | null = null;
  let bestScore = 0;
  for (const s of suppliers) {
    const score = similarity(name, s.name);
    if (score > bestScore) {
      bestScore = score;
      best = s;
    }
  }
  if (best && bestScore >= 0.55) return best;
  return tx.supplier.create({ data: { code: await nextNumber("SUP", tx), name } });
}

/**
 * Rechnung zu einer schon erfassten Vorbestellung: Rechnungsnummer, Datum und
 * „bezahlt“ an die passende offene Bestellung schreiben (gleicher Lieferant,
 * gleiches Produkt; bevorzugt eine Bestellung ohne Rechnungsnummer).
 */
async function linkInvoiceToExistingPo(
  tx: Prisma.TransactionClient,
  params: { productId: string; doc: { number: string | null; date: Date | null; paid: boolean; contactName: string | null } }
) {
  const { doc } = params;
  const lines = await tx.purchaseOrderLine.findMany({
    where: { productId: params.productId, purchaseOrder: { status: { in: OPEN_PO_STATUSES } } },
    include: { purchaseOrder: { include: { supplier: true } } },
  });
  const candidates = lines
    .map((l) => l.purchaseOrder)
    .filter((po) => !doc.contactName || similarity(doc.contactName, po.supplier.name) >= 0.55);
  const po = candidates.find((c) => !c.supplierOrderNumber) ?? candidates.find((c) => c.supplierOrderNumber === doc.number) ?? candidates[0];
  if (!po || !doc.number) return po ?? null;
  const numbers = (po.supplierOrderNumber ?? "").split(",").map((n) => n.trim()).filter(Boolean);
  if (!numbers.includes(doc.number)) numbers.push(doc.number);
  return tx.purchaseOrder.update({
    where: { id: po.id },
    data: {
      supplierOrderNumber: numbers.join(", "),
      orderedAt: po.orderedAt && po.supplierOrderNumber ? po.orderedAt : doc.date ?? po.orderedAt,
      paidAt: po.paidAt ?? (doc.paid ? doc.date ?? new Date() : null),
    },
  });
}

/**
 * Wurde diese Rechnung schon von Hand gebucht? (Buchungsliste/Schnellbuchung mit der
 * Rechnungsnummer in der Notiz, z. B. „Verkauf RE1061 …“) – schützt vor Doppelbuchung.
 */
async function bookedByHand(number: string | null): Promise<boolean> {
  const nr = number?.trim();
  if (!nr || nr.length < 3) return false;
  const candidates = await db.inventoryTransaction.findMany({
    where: { refType: { in: ["BUCHUNG", "MANUAL"] }, note: { contains: nr } },
    select: { note: true },
    take: 20,
  });
  const escaped = nr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(^|[^A-Za-z0-9])${escaped}($|[^A-Za-z0-9])`);
  return candidates.some((c) => re.test(c.note ?? ""));
}

/** Hat die Position einen Vorschlag, der ohne Rückfrage gebucht werden kann? */
export function isCompleteSuggestion(
  kind: string,
  l: { decision: string | null; productId: string | null; caseQty: number | null; caseNetCents: number | null; unitNetCents: number | null }
): boolean {
  if (!l.decision) return false;
  if (l.decision === "PASSTHROUGH" || l.decision === "IGNORE") return true;
  if (!l.productId || !l.caseQty || l.caseQty <= 0) return false;
  if (kind === "PURCHASE" && ["STOCK", "PREORDER"].includes(l.decision)) {
    return (l.caseNetCents ?? l.unitNetCents ?? 0) > 0;
  }
  return true;
}

/**
 * Alle offenen Rechnungen mit vollständigem Vorschlag buchen (Einkäufe zuerst).
 * Was nicht klappt (z. B. zu wenig Bestand), bleibt als Frage stehen.
 */
export async function acceptAllSuggestions(userId: string | null): Promise<{ booked: number; failed: string[] }> {
  const docs = await db.lexwareDoc.findMany({
    where: { status: "OPEN" },
    include: { lines: true },
    orderBy: [{ date: "asc" }, { kind: "asc" }, { number: "asc" }],
  });
  let booked = 0;
  const failed: string[] = [];
  for (const doc of docs) {
    const open = doc.lines.filter((l) => l.status === "OPEN");
    if (open.length === 0 || !open.every((l) => isCompleteSuggestion(doc.kind, l))) continue;
    // Verkäufe mit zu wenig Bestand bleiben als Frage stehen (Teilmenge/Durchläufer klärt Elia)
    let enough = true;
    for (const l of open) {
      if (doc.kind === "SALE" && l.decision === "FROM_STOCK" && l.productId) {
        if ((await getStock(l.productId)).onHand < (l.caseQty ?? 0)) enough = false;
      }
    }
    if (!enough) continue;
    try {
      await resolveDoc(
        doc.id,
        open.map((l) => ({
          lineId: l.id,
          decision: l.decision!,
          productId: l.productId,
          newProductName: null,
          caseQty: l.caseQty,
          caseNetCents: l.caseNetCents,
        })),
        userId
      );
      booked++;
    } catch (err) {
      failed.push(`${doc.number ?? "Rechnung"}: ${err instanceof Error ? err.message : "Fehler"}`);
    }
  }
  return { booked, failed };
}

export const MANUAL_NOTE = "Bitte kurz eintragen, was auf der Rechnung ist (Produkt, Menge, EK netto je Stück).";

export async function resolveDoc(docId: string, answers: LineAnswer[], userId: string | null) {
  const doc = await db.lexwareDoc.findUniqueOrThrow({ where: { id: docId }, include: { lines: true } });
  if (doc.status !== "OPEN") throw new AppError("Diese Rechnung ist bereits erledigt.");
  const allowed = doc.kind === "SALE" ? ["FROM_STOCK", "PASSTHROUGH", "IGNORE"] : ["STOCK", "PREORDER", "EXISTING_PO", "PASSTHROUGH", "IGNORE"];

  await db.$transaction(
    async (tx) => {
      const preorderLines: Array<{ productId: string; qty: number; priceCents: number }> = [];
      for (const line of doc.lines) {
        if (line.status !== "OPEN") continue;
        const a = answers.find((x) => x.lineId === line.id);
        if (!a || !allowed.includes(a.decision)) throw new AppError(`Bitte für „${line.name}“ eine Option wählen.`);

        const needsProduct = ["FROM_STOCK", "STOCK", "PREORDER"].includes(a.decision);
        let productId: string | null = a.productId;
        if (needsProduct && !productId && a.newProductName) {
          productId = (await findOrCreateProduct(tx, { name: a.newProductName })).id;
        }
        if (needsProduct) {
          if (!productId) throw new AppError(`Bitte für „${line.name}“ ein Produkt wählen oder einen neuen Namen eintragen.`);
          if (!a.caseQty || a.caseQty <= 0) throw new AppError(`Bitte für „${line.name}“ die Menge in Cases angeben.`);
        }
        if (a.caseNetCents == null && line.unitNetCents != null && a.caseQty) {
          a.caseNetCents = Math.round((line.unitNetCents * line.qty) / a.caseQty);
        }
        if (["STOCK", "PREORDER"].includes(a.decision) && (a.caseNetCents == null || a.caseNetCents <= 0)) {
          throw new AppError(`Bitte für „${line.name}“ den Einkaufspreis netto je Case angeben.`);
        }
        let result = DECISION_LABELS[a.decision];
        if (a.decision === "FROM_STOCK") {
          const stock = await getStock(productId!, tx);
          if (stock.onHand < a.caseQty!) {
            throw new AppError(`„${line.name}“: nur ${stock.onHand} im Lager, ${a.caseQty} angegeben. Menge prüfen oder „Durchläufer“ wählen.`);
          }
          await postOutbound(tx, {
            productId: productId!,
            qty: a.caseQty!,
            type: "ADJUSTMENT",
            refType: "LEXWARE",
            refId: doc.lexwareId,
            note: `Verkauf ${doc.number ?? ""} an ${doc.contactName ?? "Kunde"} (Lexware)`.trim(),
            userId,
            unitPriceCents: a.caseNetCents ?? null,
          });
          result = `${a.caseQty} aus dem Lager ausgebucht`;
        } else if (a.decision === "STOCK") {
          await postInbound(tx, {
            productId: productId!,
            qty: a.caseQty!,
            type: "RECEIPT",
            unitCostEurCents: a.caseNetCents!,
            refType: "LEXWARE",
            refId: doc.lexwareId,
            note: `Wareneingang laut Rechnung ${doc.number ?? ""} (${doc.contactName ?? "Lieferant"})`.trim(),
            userId,
          });
          result = `${a.caseQty} ins Lager gebucht`;
        } else if (a.decision === "PREORDER") {
          preorderLines.push({ productId: productId!, qty: a.caseQty!, priceCents: a.caseNetCents! });
          result = `${a.caseQty} als Vorbestellung angelegt`;
        } else if (a.decision === "EXISTING_PO" && productId) {
          const po = await linkInvoiceToExistingPo(tx, { productId, doc });
          if (po) result = `Gehört zu Vorbestellung ${po.supplierOrderNumber ?? po.orderNumber}`;
        }

        // Lernen: Bezeichnung → Produkt / Durchläufer / Einheiten je Case / letzte Entscheidung
        const perCase =
          productId && a.caseQty && line.qty / a.caseQty >= 1 && Number.isInteger(line.qty / a.caseQty)
            ? line.qty / a.caseQty
            : null;
        const key = aliasKey(line.name);
        if (key) {
          const data = {
            label: line.name,
            ...(productId ? { productId } : {}),
            ...(perCase ? { unitsPerCase: perCase } : {}),
            ...(doc.kind === "SALE" ? { passthrough: a.decision === "PASSTHROUGH" } : { lastDecision: a.decision }),
          };
          await tx.productAlias.upsert({ where: { alias: key }, create: { alias: key, ...data }, update: data });
        }

        await tx.lexwareLine.update({
          where: { id: line.id },
          data: {
            decision: a.decision,
            productId,
            caseQty: a.caseQty,
            caseNetCents: a.caseNetCents,
            status: "DONE",
            question: null,
            result,
          },
        });
      }

      if (preorderLines.length > 0) {
        const supplier = await findOrCreateSupplier(tx, doc.contactName || "Unbekannter Lieferant");
        const po = await tx.purchaseOrder.create({
          data: {
            orderNumber: await nextNumber("PO", tx),
            supplierId: supplier.id,
            supplierOrderNumber: doc.number,
            status: "ORDERED",
            orderedAt: doc.date ?? new Date(),
            paidAt: doc.paid ? doc.date ?? new Date() : null,
          },
        });
        let position = 0;
        for (const l of preorderLines) {
          const product = await tx.product.findUniqueOrThrow({ where: { id: l.productId } });
          await tx.purchaseOrderLine.create({
            data: {
              purchaseOrderId: po.id,
              productId: l.productId,
              position: ++position,
              enteredQty: l.qty,
              enteredUnitId: product.baseUnitId,
              unitFactor: 1,
              qtyOrdered: l.qty,
              unitPriceCents: l.priceCents,
              lineTotalCents: l.qty * l.priceCents,
            },
          });
        }
        await writeAudit(
          {
            userId,
            entityType: "PURCHASE_ORDER",
            entityId: po.id,
            action: "IMPORT",
            comment: `Vorbestellung ${po.orderNumber} aus Lexware-Rechnung ${doc.number ?? ""} angelegt`,
          },
          tx
        );
      }

      await tx.lexwareDoc.update({ where: { id: doc.id }, data: { status: "DONE", resolvedAt: new Date() } });
      await writeAudit(
        {
          userId,
          entityType: "LEXWARE_DOC",
          entityId: doc.id,
          action: "IMPORT",
          comment: `Lexware-${doc.kind === "SALE" ? "Verkauf" : "Einkauf"} ${doc.number ?? ""} (${doc.contactName ?? ""}) übernommen`,
        },
        tx
      );
    },
    { timeout: 30_000 }
  );

  // Neu Gelerntes sofort auf andere offene Verkäufe anwenden
  await processOpenSales(userId);
}
