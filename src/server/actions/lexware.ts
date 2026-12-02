"use server";

import { db } from "../db";
import { requireRole } from "../auth";
import { AppError } from "../errors";
import { writeAudit } from "../audit";
import {
  acceptAllSuggestions,
  runLexwareSync,
  resolveDoc,
  setSyncSince,
  type LineAnswer,
} from "../services/lexware-autopilot";
import { parseMoneyToCents } from "../services/importing";
import { maybeRefreshLexwareStats } from "../services/lexware-stats";
import { scanExportFolder, setZoll24Folder } from "../services/zoll24";
import { testLexwareKey } from "../services/lexware";
import { matchProduct, parseAmount, productKey } from "@/lib/booking-list";
import { revalidatePath } from "next/cache";
import { runAction, str } from "./helpers";
import type { ActionState } from "@/components/form";

export async function syncLexwareAction(_prev: ActionState, _formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("STAFF");
    const r = await runLexwareSync(user.id);
    await maybeRefreshLexwareStats(true);
    await scanExportFolder();
    if (r.notes.length > 0) throw new AppError(r.notes.join(" "));
  });
}

export async function saveSyncSinceAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("ADMIN");
    const date = str(formData, "since");
    await setSyncSince(date);
    await writeAudit({ userId: user.id, entityType: "SETTING", entityId: "lexwareSince", action: "UPDATE", comment: `Lexware-Abgleich ab ${date}` });
  });
}

export async function resolveLexwareDocAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("STAFF");
    const docId = str(formData, "docId");
    const lineIds = formData.getAll("lineId").map(String);
    const answers: LineAnswer[] = lineIds.map((lineId) => {
      const product = String(formData.get(`product:${lineId}`) ?? "");
      const newName = String(formData.get(`newName:${lineId}`) ?? "").trim();
      const cases = Number(String(formData.get(`cases:${lineId}`) ?? "").replace(",", "."));
      return {
        lineId,
        decision: String(formData.get(`decision:${lineId}`) ?? ""),
        productId: product && product !== "__new__" ? product : null,
        newProductName: newName || null,
        caseQty: Number.isFinite(cases) && cases > 0 ? Math.round(cases) : null,
        caseNetCents: parseMoneyToCents(String(formData.get(`price:${lineId}`) ?? "")),
      };
    });
    await resolveDoc(docId, answers, user.id);
  });
}

export async function ignoreLexwareDocAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("STAFF");
    const docId = str(formData, "docId");
    const doc = await db.lexwareDoc.update({
      where: { id: docId },
      data: { status: "SKIPPED", resolvedAt: new Date(), note: "Ignoriert" },
    });
    await writeAudit({ userId: user.id, entityType: "LEXWARE_DOC", entityId: docId, action: "UPDATE", comment: `Lexware-Beleg ${doc.number ?? ""} ignoriert` });
  });
}

/** Beleg verwerfen, damit der nächste Abgleich ihn neu einliest (z. B. nach Lesefehler). */
export async function retryLexwareDocAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    await requireRole("STAFF");
    const docId = str(formData, "docId");
    const doc = await db.lexwareDoc.findUniqueOrThrow({ where: { id: docId }, include: { lines: true } });
    if (doc.lines.some((l) => l.status !== "OPEN")) {
      throw new AppError("Dieser Beleg ist schon teilweise gebucht und kann nicht neu eingelesen werden.");
    }
    await db.lexwareDoc.delete({ where: { id: docId } });
  });
}

export async function deleteAliasAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    await requireRole("STAFF");
    await db.productAlias.delete({ where: { id: str(formData, "aliasId") } });
  });
}

export async function saveZoll24FolderAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("ADMIN");
    const folder = String(formData.get("folder") ?? "");
    await setZoll24Folder(folder);
    await writeAudit({ userId: user.id, entityType: "SETTING", entityId: "zoll24Folder", action: "UPDATE", comment: `Ordner für Ausfuhranmeldungen: ${folder || "(keiner)"}` });
    if (folder) await scanExportFolder();
  });
}

/** Ausfuhranmeldung als geprüft markieren. */
export async function resolveExportAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("STAFF");
    const id = str(formData, "id");
    const ex = await db.exportDeclaration.update({ where: { id }, data: { status: "OK", resolvedAt: new Date() } });
    await writeAudit({ userId: user.id, entityType: "EXPORT_DECLARATION", entityId: id, action: "UPDATE", comment: `Ausfuhranmeldung ${ex.mrn ?? ex.fileName} als geprüft markiert` });
  });
}

/** Ausfuhranmeldung neu einlesen (z. B. nachdem die Rechnung in Lexware korrigiert wurde). */
export async function retryExportAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    await requireRole("STAFF");
    await db.exportDeclaration.delete({ where: { id: str(formData, "id") } });
    await scanExportFolder();
  });
}

/** Lexware verbinden: Schlüssel ausprobieren, speichern, ersten Abgleich starten. */
export async function connectLexwareAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("ADMIN");
    const apiKey = str(formData, "apiKey");
    if (!apiKey) throw new AppError("Bitte den API-Schlüssel aus Lexware einfügen.");
    const company = await testLexwareKey(apiKey);
    const existing = await db.integrationConfig.findUnique({ where: { provider: "LEXWARE" } });
    const prev = existing?.config ? (JSON.parse(existing.config) as Record<string, string>) : {};
    const config = JSON.stringify({ ...prev, apiKey });
    await db.integrationConfig.upsert({
      where: { provider: "LEXWARE" },
      create: { provider: "LEXWARE", enabled: true, mode: "LIVE", config },
      update: { enabled: true, config },
    });
    const since = str(formData, "since");
    if (/^\d{4}-\d{2}-\d{2}$/.test(since)) await setSyncSince(since);
    await writeAudit({ userId: user.id, entityType: "INTEGRATION", entityId: "LEXWARE", action: "UPDATE", comment: `Lexware verbunden (${company})` });
    // Erster Abgleich läuft im Hintergrund weiter
    void runLexwareSync(user.id).then(() => maybeRefreshLexwareStats(true)).catch(() => undefined);
  });
}

/** KI-Schlüssel speichern (liest Einkaufs-PDFs automatisch). */
export async function saveAiKeyAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("ADMIN");
    const apiKey = str(formData, "apiKey");
    if (!apiKey.startsWith("sk-")) throw new AppError("Das sieht nicht nach einem KI-Schlüssel aus (beginnt mit „sk-“).");
    const config = JSON.stringify({ apiKey });
    await db.integrationConfig.upsert({
      where: { provider: "AI" },
      create: { provider: "AI", enabled: true, mode: "LIVE", config },
      update: { enabled: true, config },
    });
    await writeAudit({ userId: user.id, entityType: "INTEGRATION", entityId: "AI", action: "UPDATE", comment: "KI-Schlüssel gespeichert" });
  });
}

/**
 * Einkaufsrechnung von Hand erfassen (wenn das PDF nicht gelesen werden konnte):
 * je Zeile Produkt, Menge, EK netto und was damit passiert – dann wie gewohnt buchen.
 */
export async function addPurchaseLinesAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("STAFF");
    const docId = str(formData, "docId");
    const names = formData.getAll("name").map((v) => String(v).trim());
    const qtys = formData.getAll("qty").map((v) => Math.round(Number(String(v).replace(",", "."))));
    const costs = formData.getAll("cost").map((v) => {
      const amount = parseAmount(String(v));
      return amount === null ? null : Math.round(amount * 100);
    });
    const decisions = formData.getAll("decision").map(String);
    const rows = names
      .map((name, i) => ({ name, qty: qtys[i], cost: costs[i], decision: decisions[i] }))
      .filter((r) => r.name || r.qty);
    if (rows.length === 0) throw new AppError("Bitte mindestens eine Zeile ausfüllen.");
    for (const r of rows) {
      if (r.decision === "IGNORE") continue;
      if (!r.name) throw new AppError("Bitte bei jeder Zeile das Produkt angeben.");
      if (!r.qty || r.qty <= 0) throw new AppError(`Bitte für „${r.name}“ die Menge angeben.`);
      if (["STOCK", "PREORDER"].includes(r.decision) && (r.cost == null || r.cost <= 0)) {
        throw new AppError(`Bitte für „${r.name}“ den EK netto je Stück angeben.`);
      }
    }
    const doc = await db.lexwareDoc.findUniqueOrThrow({ where: { id: docId }, include: { lines: true } });
    if (doc.status !== "OPEN") throw new AppError("Diese Rechnung ist bereits erledigt.");
    const products = await db.product.findMany({ where: { active: true }, select: { id: true, name: true } });
    let position = doc.lines.length;
    const answers: LineAnswer[] = [];
    for (const r of rows) {
      const match = r.name ? matchProduct(r.name, products) : null;
      const exact = match && productKey(match.name) === productKey(r.name) ? match : null;
      if (r.decision === "EXISTING_PO" && !exact) {
        throw new AppError(`„${r.name}“ gibt es im ERP nicht – bitte den Namen aus der Vorschlagsliste wählen.`);
      }
      const line = await db.lexwareLine.create({
        data: {
          docId,
          position: ++position,
          name: r.name || "Position",
          qty: r.qty || 0,
          unit: "Stück",
          unitNetCents: r.cost,
          productId: exact?.id ?? null,
          caseQty: r.qty || null,
          caseNetCents: r.cost,
          decision: r.decision,
        },
      });
      answers.push({
        lineId: line.id,
        decision: r.decision,
        productId: exact?.id ?? null,
        newProductName: exact ? null : r.name,
        caseQty: r.qty || null,
        caseNetCents: r.cost,
      });
    }
    try {
      await resolveDoc(docId, answers, user.id);
    } catch (err) {
      // Zeilen wieder entfernen, damit die Eingabe korrigiert werden kann
      await db.lexwareLine.deleteMany({ where: { id: { in: answers.map((a) => a.lineId) } } });
      throw err;
    }
  });
}

/** Alle vollständigen Vorschläge auf einmal übernehmen. */
export async function acceptAllSuggestionsAction(_prev: ActionState, _formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireRole("STAFF");
    const r = await acceptAllSuggestions(user.id);
    if (r.failed.length > 0) {
      // Teilerfolg: Seite trotzdem aktualisieren, damit Gebuchtes verschwindet
      revalidatePath("/", "layout");
      throw new AppError(
        `${r.booked} übernommen. Nicht gebucht (bitte einzeln ansehen): ${r.failed.join(" · ")}`
      );
    }
  });
}
