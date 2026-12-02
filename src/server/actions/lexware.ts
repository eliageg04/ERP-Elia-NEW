"use server";

import { db } from "../db";
import { requireRole } from "../auth";
import { AppError } from "../errors";
import { writeAudit } from "../audit";
import { runLexwareSync, resolveDoc, setSyncSince, type LineAnswer } from "../services/lexware-autopilot";
import { parseMoneyToCents } from "../services/importing";
import { maybeRefreshLexwareStats } from "../services/lexware-stats";
import { scanExportFolder, setZoll24Folder } from "../services/zoll24";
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
