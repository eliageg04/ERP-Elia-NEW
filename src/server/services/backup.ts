import { existsSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { db } from "../db";

// ============================================================
// Sicherung der SQLite-Datenbank (Mac): täglich automatisch und
// per Knopf. Konsistente Kopie per „VACUUM INTO“, die letzten 30
// Sicherungen bleiben im Ordner backups/ liegen.
// ============================================================

const KEEP = 30;
const SETTING = "lastBackupAt";
const backupDir = () => path.join(process.cwd(), "backups");
// Nur die täglichen Sicherungen (erp-JJJJ-…); Sicherungen der Skripte bleiben unangetastet
const isDaily = (f: string) => /^erp-\d{4}-\d{2}-\d{2}T[\d-]+\.db$/.test(f);

export function backupsSupported() {
  return (process.env.DATABASE_URL ?? "").startsWith("file:");
}

export async function createBackup(): Promise<string> {
  if (!backupsSupported()) throw new Error("Backups gibt es nur für die lokale Datenbank auf dem Mac.");
  const dir = backupDir();
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const target = path.join(dir, `erp-${stamp}.db`);
  if (existsSync(target)) return target;
  await db.$executeRawUnsafe(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  const files = readdirSync(dir)
    .filter(isDaily)
    .sort()
    .reverse();
  for (const old of files.slice(KEEP)) unlinkSync(path.join(dir, old));
  await db.setting.upsert({
    where: { key: SETTING },
    create: { key: SETTING, value: JSON.stringify(new Date().toISOString()) },
    update: { value: JSON.stringify(new Date().toISOString()) },
  });
  return target;
}

export async function lastBackupAt(): Promise<Date | null> {
  const row = await db.setting.findUnique({ where: { key: SETTING } });
  return row ? new Date(JSON.parse(row.value) as string) : null;
}

let running = false;
/** Einmal am Tag automatisch sichern (wird beim Öffnen des ERP angestoßen). */
export async function maybeDailyBackup() {
  if (running || !backupsSupported()) return;
  const last = await lastBackupAt();
  if (last && Date.now() - last.getTime() < 20 * 60 * 60 * 1000) return;
  running = true;
  try {
    await createBackup();
  } catch {
    // Sicherung darf den Betrieb nie stören
  } finally {
    running = false;
  }
}

export function listBackups(): Array<{ name: string; at: Date }> {
  const dir = backupDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(isDaily)
    .sort()
    .reverse()
    .map((name) => {
      const m = name.match(/erp-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})/);
      return { name, at: m ? new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`) : new Date(0) };
    });
}
