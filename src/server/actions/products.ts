"use server";

import { db } from "../db";
import { requireRole } from "../auth";
import { AppError } from "../errors";
import { writeAudit, diffChanges } from "../audit";
import { nextNumber } from "../numbering";
import { postInbound, postOutbound, getStock } from "../services/inventory";
import { findOrCreateProduct } from "../services/matching";
import { matchProduct, parseAmount, productKey } from "@/lib/booking-list";
import { runAction, str, optStr, num, optNum } from "./helpers";
import type { ActionState } from "@/components/form";

/**
 * Anfangsbestand direkt erfassen (Bestand-Seite): Produkt wählen oder per
 * Namen neu anlegen, Menge + EK – bucht eine Korrektur samt FIFO-Charge.
 * Für die Alt-Datenerfassung ohne Bestellung ("liegt schon im Lager").
 */
export async function addOpeningStockAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("STAFF");
    const productId = optStr(formData, "productId");
    const newProductName = optStr(formData, "newProductName");
    const qty = Math.round(num(formData, "qty"));
    if (qty <= 0) throw new AppError("Bitte eine Menge größer 0 angeben.");
    const unitCostCents = Math.round(num(formData, "unitCostCents"));
    if (unitCostCents <= 0) {
      throw new AppError("Bitte den Einkaufspreis je Einheit angeben – er bestimmt den Lagerwert.");
    }
    const note = optStr(formData, "note");
    await db.$transaction(async (tx) => {
      // Getippten Namen einem vorhandenen Produkt zuordnen (Groß/klein, Leerzeichen egal)
      const existing =
        !productId && newProductName
          ? matchProduct(newProductName, await tx.product.findMany({ select: { id: true, name: true } }))
          : null;
      const exact = existing && productKey(existing.name) === productKey(newProductName ?? "") ? existing : null;
      const product = productId
        ? await tx.product.findUniqueOrThrow({ where: { id: productId } })
        : exact
          ? await tx.product.findUniqueOrThrow({ where: { id: exact.id } })
          : await findOrCreateProduct(tx, { name: newProductName ?? "" });
      await postInbound(tx, {
        productId: product.id,
        qty,
        type: "RECEIPT",
        unitCostEurCents: unitCostCents,
        refType: "BUCHUNG",
        note: note ?? "Zugang",
        userId: user.id,
      });
      await writeAudit(
        {
          userId: user.id,
          entityType: "PRODUCT",
          entityId: product.id,
          action: "CORRECTION",
          comment: `Zugang: ${qty} × ${product.name} zu ${(unitCostCents / 100).toFixed(2).replace(".", ",")} € eingebucht`,
        },
        tx
      );
    });
  });
}

export async function createProductAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("STAFF");
    const name = str(formData, "name");
    if (!name) throw new AppError("Bitte einen Produktnamen angeben.");
    // Basiseinheit optional: Standard ist „Stück“ (1 Case/Box = 1 Einheit)
    let baseUnitId = optStr(formData, "baseUnitId");
    if (!baseUnitId) {
      const piece = await db.unit.findFirst({ where: { code: "PIECE" } });
      if (!piece) throw new AppError("Systemeinheit „Stück“ fehlt – bitte Einstellungen → Einheiten prüfen.");
      baseUnitId = piece.id;
    }

    const skuInput = optStr(formData, "sku");
    const sku = skuInput ?? (await nextNumber("PRD"));
    const product = await db.product.create({
      data: {
        sku,
        name,
        productType: optStr(formData, "productType"),
        setName: optStr(formData, "setName"),
        language: optStr(formData, "language") ?? "EN",
        edition: optStr(formData, "edition"),
        ean: optStr(formData, "ean"),
        manufacturer: optStr(formData, "manufacturer"),
        baseUnitId,
        listPriceCents: optNum(formData, "listPriceCents"),
      },
    });
    await writeAudit({
      userId: user.id,
      entityType: "PRODUCT",
      entityId: product.id,
      action: "CREATE",
      comment: `Produkt ${product.name} angelegt`,
    });
    return { redirect: `/products/${product.id}` };
  });
}

export async function updateProductAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("STAFF");
    const id = str(formData, "id");
    const before = await db.product.findUniqueOrThrow({ where: { id } });
    const data = {
      name: str(formData, "name") || before.name,
      sku: str(formData, "sku") || before.sku,
      productType: optStr(formData, "productType"),
      setName: optStr(formData, "setName"),
      language: optStr(formData, "language"),
      edition: optStr(formData, "edition"),
      ean: optStr(formData, "ean"),
      manufacturer: optStr(formData, "manufacturer"),
      listPriceCents: optNum(formData, "listPriceCents"),
    };
    const changes = diffChanges(before as unknown as Record<string, unknown>, data);
    await db.product.update({ where: { id }, data });
    if (changes.length > 0) {
      await writeAudit({ userId: user.id, entityType: "PRODUCT", entityId: id, action: "UPDATE", changes });
    }
    return { redirect: `/products/${id}` };
  });
}

export async function archiveProductAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("STAFF");
    const id = str(formData, "id");
    const product = await db.product.findUniqueOrThrow({ where: { id } });
    const stock = await getStock(id);
    if (stock.onHand > 0) {
      throw new AppError(
        `Das Produkt hat noch ${stock.onHand} Einheiten Bestand und kann nicht archiviert werden. ` +
          `Bitte zuerst den Bestand korrigieren.`
      );
    }
    await db.product.update({ where: { id }, data: { active: !product.active } });
    await writeAudit({
      userId: user.id,
      entityType: "PRODUCT",
      entityId: id,
      action: "UPDATE",
      changes: [{ field: "active", old: product.active, new: !product.active }],
      comment: product.active ? "Produkt archiviert" : "Produkt reaktiviert",
    });
  });
}

/** Einheiten-Umrechnung anlegen/ändern (z.B. 1 Case = 6 Displays). */
export async function upsertConversionAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("STAFF");
    const productId = str(formData, "productId");
    const unitId = str(formData, "unitId");
    const factor = Math.round(num(formData, "factor"));
    if (factor <= 0) throw new AppError("Der Umrechnungsfaktor muss größer als 0 sein.");
    const existing = await db.unitConversion.findUnique({
      where: { productId_unitId: { productId, unitId } },
    });
    await db.unitConversion.upsert({
      where: { productId_unitId: { productId, unitId } },
      create: { productId, unitId, factor },
      update: { factor },
    });
    await writeAudit({
      userId: user.id,
      entityType: "PRODUCT",
      entityId: productId,
      action: existing ? "CORRECTION" : "CREATE",
      changes: [{ field: "unitFactor", old: existing?.factor ?? null, new: factor }],
      comment: "Einheiten-Umrechnung gespeichert",
    });
  });
}

export async function deleteConversionAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("STAFF");
    const id = str(formData, "id");
    const conversion = await db.unitConversion.findUniqueOrThrow({ where: { id }, include: { unit: true } });
    await db.unitConversion.delete({ where: { id } });
    await writeAudit({
      userId: user.id,
      entityType: "PRODUCT",
      entityId: conversion.productId,
      action: "DELETE",
      comment: `Umrechnung für ${conversion.unit.name} entfernt`,
    });
  });
}

/** Manuelle Bestandskorrektur (+/−) mit Pflicht-Begründung. */
export async function stockCorrectionAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("STAFF");
    const productId = str(formData, "productId");
    const qty = Math.round(num(formData, "qty"));
    const reason = str(formData, "reason");
    const type = str(formData, "type") || "CORRECTION";
    if (qty === 0) throw new AppError("Die Korrekturmenge darf nicht 0 sein.");
    if (!reason) throw new AppError("Bitte eine Begründung angeben – Korrekturen müssen nachvollziehbar sein.");
    if (!["CORRECTION", "DAMAGE", "LOSS", "RETURN", "ADJUSTMENT"].includes(type)) {
      throw new AppError("Ungültiger Korrekturtyp.");
    }
    const unitCost = optNum(formData, "unitCostCents");

    await db.$transaction(async (tx) => {
      if (qty > 0) {
        await postInbound(tx, {
          productId,
          qty,
          type: type === "RETURN" ? "RETURN" : "CORRECTION",
          unitCostEurCents: unitCost,
          refType: "MANUAL",
          note: reason,
          userId: user.id,
        });
      } else {
        await postOutbound(tx, {
          productId,
          qty: -qty,
          type: type === "DAMAGE" ? "DAMAGE" : type === "LOSS" ? "LOSS" : "CORRECTION",
          refType: "MANUAL",
          note: reason,
          userId: user.id,
        });
      }
      await writeAudit(
        {
          userId: user.id,
          entityType: "PRODUCT",
          entityId: productId,
          action: "CORRECTION",
          changes: [{ field: "qty", old: null, new: qty }],
          comment: reason,
        },
        tx
      );
    });
  });
}

/** Produkt umbenennen (nur der Name – sonst nichts). */
export async function renameProductAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("STAFF");
    const id = str(formData, "id");
    const name = str(formData, "name");
    if (!name) throw new AppError("Bitte einen Namen angeben.");
    const before = await db.product.findUniqueOrThrow({ where: { id } });
    if (before.name === name) return;
    const clash = await db.product.findFirst({ where: { name, id: { not: id } } });
    if (clash) {
      throw new AppError(`„${name}“ gibt es schon. Zum Zusammenlegen „Doppeltes Produkt zusammenführen“ nutzen.`);
    }
    await db.product.update({ where: { id }, data: { name } });
    await writeAudit({
      userId: user.id,
      entityType: "PRODUCT",
      entityId: id,
      action: "UPDATE",
      changes: [{ field: "name", old: before.name, new: name }],
    });
  });
}

/**
 * Doppeltes Produkt in ein anderes überführen: Bestand (mit EK), Vorbestellungen,
 * Verlauf und gelernte Zuordnungen wandern zum Ziel, das Duplikat wird archiviert.
 */
export async function mergeProductAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("STAFF");
    const sourceId = str(formData, "id");
    const targetId = str(formData, "targetId");
    if (!targetId) throw new AppError("Bitte das Produkt wählen, in das zusammengeführt wird.");
    if (sourceId === targetId) throw new AppError("Ein Produkt kann nicht mit sich selbst zusammengeführt werden.");
    const [source, target] = await Promise.all([
      db.product.findUniqueOrThrow({ where: { id: sourceId } }),
      db.product.findUniqueOrThrow({ where: { id: targetId } }),
    ]);
    await db.$transaction(async (tx) => {
      const move = { where: { productId: sourceId }, data: { productId: targetId } };
      await tx.inventoryTransaction.updateMany(move);
      await tx.purchaseLot.updateMany(move);
      await tx.purchaseOrderLine.updateMany(move);
      await tx.customerOrderLine.updateMany(move);
      await tx.allocation.updateMany(move);
      await tx.invoiceLine.updateMany(move);
      await tx.lexwareLine.updateMany(move);
      await tx.productAlias.updateMany(move);
      // Lieferanten-Zuordnungen: doppelte (gleicher Lieferant + Bezeichnung) gibt es nicht, da eindeutig
      await tx.supplierProductMapping.updateMany(move);
      await tx.unitConversion.deleteMany({ where: { productId: sourceId } });
      await tx.note.updateMany({
        where: { entityType: "PRODUCT", entityId: sourceId },
        data: { entityId: targetId },
      });
      await tx.product.update({
        where: { id: sourceId },
        data: { active: false, name: `${source.name} (zusammengeführt)` },
      });
      await writeAudit(
        {
          userId: user.id,
          entityType: "PRODUCT",
          entityId: targetId,
          action: "UPDATE",
          comment: `„${source.name}“ hierher zusammengeführt`,
        },
        tx
      );
    });
    return { redirect: `/products/${target.id}` };
  });
}

/** EK netto einer Charge im Lager korrigieren (z. B. versehentlich als brutto erfasst). */
export async function updateLotCostAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("STAFF");
    const lotId = str(formData, "lotId");
    const eur = parseAmount(str(formData, "cost"));
    if (eur === null || eur <= 0) throw new AppError("Bitte den EK netto je Stück angeben, z. B. 13.180,00.");
    const cents = Math.round(eur * 100);
    const lot = await db.purchaseLot.findUniqueOrThrow({ where: { id: lotId }, include: { product: true } });
    if (lot.landedUnitCostEurCents === cents) return;
    const extra = Math.max(0, lot.landedUnitCostEurCents - lot.unitCostEurCents); // anteilige Nebenkosten bleiben
    await db.purchaseLot.update({
      where: { id: lotId },
      data: { landedUnitCostEurCents: cents, unitCostEurCents: Math.max(0, cents - extra) },
    });
    await writeAudit({
      userId: user.id,
      entityType: "PRODUCT",
      entityId: lot.productId,
      action: "CORRECTION",
      changes: [{ field: "ekNetto", old: lot.landedUnitCostEurCents, new: cents }],
      comment: `EK korrigiert: ${lot.product.name} ${(lot.landedUnitCostEurCents / 100).toFixed(2)} → ${eur.toFixed(2)} €`,
    });
  });
}

/** Name des Box-Produkts zu einem Case-Produkt („NFL Midnight 2026 Case“ → „NFL Midnight 2026 Box“). */
function boxName(caseName: string): string | null {
  if (!/\bcase\b/i.test(caseName)) return null;
  return caseName.replace(/\bcase\b(?!.*\bcase\b)/i, "Box");
}

/**
 * Case öffnen: N Cases gehen aus dem Bestand (teuerste zuerst), dafür kommen
 * N × Boxen-pro-Case lose Boxen ins Lager – EK je Box = EK des Cases / Boxen.
 * Zählt nicht als Verkauf. Boxen pro Case werden je Produkt gemerkt.
 */
export async function openCaseAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("STAFF");
    const productId = str(formData, "productId");
    const cases = Math.round(num(formData, "cases"));
    const perCase = Math.round(num(formData, "perCase"));
    if (cases < 1) throw new AppError("Bitte angeben, wie viele Cases geöffnet werden.");
    if (perCase < 2 || perCase > 200) throw new AppError("Bitte angeben, wie viele Boxen in einem Case sind.");
    const product = await db.product.findUniqueOrThrow({ where: { id: productId } });
    const target = boxName(product.name);
    if (!target) throw new AppError("Nur Case-Produkte lassen sich öffnen.");
    await db.$transaction(async (tx) => {
      const { cogsEurCents } = await postOutbound(tx, {
        productId,
        qty: cases,
        type: "CORRECTION",
        refType: "CASE_OEFFNEN",
        note: `Case geöffnet: ${cases} × → ${cases * perCase} × ${target}`,
        userId: user.id,
      });
      const box = await findOrCreateProduct(tx, { name: target });
      const unitCost = Math.round(cogsEurCents / (cases * perCase));
      await postInbound(tx, {
        productId: box.id,
        qty: cases * perCase,
        type: "CORRECTION",
        unitCostEurCents: unitCost,
        landedUnitCostEurCents: unitCost,
        refType: "CASE_OEFFNEN",
        note: `Aus ${cases} × ${product.name} geöffnet (${perCase} Boxen je Case)`,
        userId: user.id,
      });
      const key = `boxenProCase:${productId}`;
      await tx.setting.upsert({ where: { key }, create: { key, value: String(perCase) }, update: { value: String(perCase) } });
      await writeAudit(
        {
          userId: user.id,
          entityType: "PRODUCT",
          entityId: productId,
          action: "CORRECTION",
          comment: `${cases} × ${product.name} geöffnet → ${cases * perCase} × ${target}`,
        },
        tx
      );
    });
  });
}
