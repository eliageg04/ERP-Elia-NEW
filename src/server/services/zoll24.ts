import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod/v4";
import { db } from "../db";
import { AppError } from "../errors";
import { findSalesInvoicesByNumber, getLexwareConfig } from "./lexware";
import { getAiApiKey, readDocumentWithClaude } from "./pdf-extract";

// ============================================================
// Ausfuhranmeldungen (Zoll24): Der Zoll24-Chat legt die Anmeldungen
// als PDF auf dem Mac ab. Das ERP liest den Ordner, erkennt jede neue
// Anmeldung per KI und gleicht sie mit der Lexware-Rechnung ab.
// Abweichungen (keine Rechnung, anderer Wert) erscheinen als Frage.
// ============================================================

const SETTING_FOLDER = "zoll24Folder";
const FILE_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};
const MAX_FILES_PER_RUN = 20;

const ExportSchema = z.object({
  isExportDeclaration: z
    .boolean()
    .describe("true, wenn es eine Ausfuhranmeldung / ein Ausfuhrbegleitdokument (ABD) / Ausgangsvermerk ist"),
  mrn: z.string().nullable().describe("MRN (Movement Reference Number), z. B. 26DE…"),
  date: z.string().nullable().describe("Datum der Anmeldung im Format JJJJ-MM-TT"),
  consignee: z.string().nullable().describe("Empfänger (Name/Firma)"),
  country: z.string().nullable().describe("Bestimmungsland als ISO-Code, z. B. US"),
  invoiceNumbers: z
    .array(z.string())
    .describe("Rechnungsnummern aus den Unterlagen (z. B. N380 Handelsrechnung), exakt wie gedruckt, z. B. RE1048"),
  items: z
    .array(
      z.object({
        description: z.string().describe("Warenbezeichnung"),
        quantity: z.number().nullable().describe("Menge/Anzahl"),
        unit: z.string().nullable().describe("Einheit, z. B. Stück, Packstücke"),
        value: z.number().nullable().describe("Statistischer Wert / Rechnungspreis der Position in EUR"),
      })
    )
    .describe("Warenpositionen"),
  totalValue: z.number().nullable().describe("Gesamtwert (Rechnungspreis/statistischer Wert) in EUR"),
});

export async function getZoll24Folder(): Promise<string | null> {
  const row = await db.setting.findUnique({ where: { key: SETTING_FOLDER } });
  return row ? (JSON.parse(row.value) as string) : null;
}

export async function setZoll24Folder(folder: string) {
  const value = folder.trim();
  if (!value) {
    await db.setting.deleteMany({ where: { key: SETTING_FOLDER } });
    return;
  }
  const resolved = resolveFolder(value);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    throw new AppError(`Ordner nicht gefunden: ${resolved}`);
  }
  await db.setting.upsert({
    where: { key: SETTING_FOLDER },
    create: { key: SETTING_FOLDER, value: JSON.stringify(value) },
    update: { value: JSON.stringify(value) },
  });
}

function resolveFolder(folder: string) {
  return folder.startsWith("~") ? path.join(os.homedir(), folder.slice(1)) : path.resolve(folder);
}

/** Dateien im Ordner (und eine Ebene darunter, z. B. Monatsordner), neueste zuerst. */
function listFiles(dir: string, notBefore: number): Array<{ file: string; mtime: number }> {
  const out: Array<{ file: string; mtime: number }> = [];
  const walk = (d: string, depth: number) => {
    for (const entry of readdirSync(d)) {
      if (entry.startsWith(".")) continue;
      const p = path.join(d, entry);
      const st = statSync(p);
      if (st.isDirectory()) {
        if (depth < 1) walk(p, depth + 1);
      } else if (FILE_TYPES[path.extname(entry).toLowerCase()] && st.mtimeMs >= notBefore) {
        out.push({ file: p, mtime: st.mtimeMs });
      }
    }
  };
  walk(dir, 0);
  return out.sort((a, b) => b.mtime - a.mtime);
}

let running: Promise<number> | null = null;

/** Neue Ausfuhranmeldungen einlesen und abgleichen. Gibt die Anzahl neuer Belege zurück. */
export function scanExportFolder(): Promise<number> {
  if (!running) {
    running = doScan().finally(() => {
      running = null;
    });
  }
  return running;
}

async function doScan(): Promise<number> {
  const folder = await getZoll24Folder();
  if (!folder || !(await getAiApiKey())) return 0;
  const dir = resolveFolder(folder);
  if (!existsSync(dir)) return 0;

  // Nur Belege ab dem Stichtag des Lexware-Abgleichs (ältere stecken im Bestand)
  const sinceRow = await db.setting.findUnique({ where: { key: "lexwareSince" } });
  const since = sinceRow ? new Date(`${JSON.parse(sinceRow.value) as string}T00:00:00`).getTime() : Date.now() - 86400000;

  let created = 0;
  for (const { file } of listFiles(dir, since)) {
    if (created >= MAX_FILES_PER_RUN) break;
    const data = readFileSync(file);
    const fileHash = createHash("sha256").update(data).digest("hex");
    if (await db.exportDeclaration.findUnique({ where: { fileHash } })) continue;
    const fileName = path.basename(file);
    created++;
    try {
      const ex = await readDocumentWithClaude(
        data,
        FILE_TYPES[path.extname(file).toLowerCase()],
        ExportSchema,
        "Lies dieses Zolldokument. Wenn es eine Ausfuhranmeldung, ein Ausfuhrbegleitdokument (ABD) oder ein " +
          "Ausgangsvermerk ist, extrahiere MRN, Datum, Empfänger, Bestimmungsland, die Rechnungsnummern aus den " +
          "Unterlagen und die Warenpositionen mit Menge und Wert. Sonst isExportDeclaration=false. Nichts erfinden."
      );
      if (!ex.isExportDeclaration) {
        await db.exportDeclaration.create({ data: { fileHash, fileName, status: "IGNORED", note: "Keine Ausfuhranmeldung" } });
        continue;
      }
      const valueCents = Math.round((ex.totalValue ?? ex.items.reduce((a, i) => a + (i.value ?? 0), 0)) * 100);
      const check = await checkAgainstLexware(ex.invoiceNumbers, valueCents);
      await db.exportDeclaration.create({
        data: {
          fileHash,
          fileName,
          mrn: ex.mrn,
          declaredAt: ex.date && /^\d{4}-\d{2}-\d{2}$/.test(ex.date) ? new Date(`${ex.date}T12:00:00Z`) : null,
          invoiceNumbers: ex.invoiceNumbers.join(", ") || null,
          consignee: ex.consignee,
          country: ex.country,
          valueCents,
          invoiceCents: check.invoiceCents,
          items: JSON.stringify(ex.items),
          status: check.ok ? "OK" : "CHECK",
          note: check.note,
          resolvedAt: check.ok ? new Date() : null,
        },
      });
    } catch (err) {
      await db.exportDeclaration.create({
        data: {
          fileHash,
          fileName,
          status: "ERROR",
          note: `Konnte nicht gelesen werden: ${err instanceof Error ? err.message : "unbekannter Fehler"}`,
        },
      });
    }
  }
  return created;
}

/** Wert der Anmeldung mit den Lexware-Rechnungen vergleichen (Toleranz 1 %, mind. 5 €). */
async function checkAgainstLexware(
  invoiceNumbers: string[],
  valueCents: number
): Promise<{ ok: boolean; note: string | null; invoiceCents: number | null }> {
  if (invoiceNumbers.length === 0) {
    return { ok: false, note: "Keine Rechnungsnummer in der Ausfuhranmeldung – zu welcher Rechnung gehört sie?", invoiceCents: null };
  }
  const cfg = await getLexwareConfig();
  if (!cfg) return { ok: false, note: "Lexware ist nicht verbunden – Abgleich nicht möglich.", invoiceCents: null };
  let sum = 0;
  const missing: string[] = [];
  for (const nr of invoiceNumbers) {
    const found = (await findSalesInvoicesByNumber(cfg, nr.trim())).filter((v) => v.voucherNumber === nr.trim());
    if (found.length === 0) missing.push(nr);
    sum += found.reduce((a, v) => a + Math.round((v.totalAmount ?? 0) * 100), 0);
  }
  if (missing.length > 0) {
    return { ok: false, note: `Rechnung ${missing.join(", ")} gibt es in Lexware nicht.`, invoiceCents: sum || null };
  }
  const diff = Math.abs(sum - valueCents);
  if (valueCents > 0 && diff > Math.max(500, sum * 0.01)) {
    return {
      ok: false,
      note: `Wert weicht ab: Ausfuhr ${(valueCents / 100).toFixed(2).replace(".", ",")} € · Rechnung ${(sum / 100).toFixed(2).replace(".", ",")} €`,
      invoiceCents: sum,
    };
  }
  return { ok: true, note: null, invoiceCents: sum };
}
