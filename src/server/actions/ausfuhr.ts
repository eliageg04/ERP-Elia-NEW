"use server";

import { revalidatePath } from "next/cache";
import type { Antwort, AusfuhrEntwurf, AusfuhrJob, AusfuhrVorschau } from "@/lib/ausfuhr-types";
import { writeAudit } from "../audit";
import { requireRole } from "../auth";
import { toUserMessage } from "../errors";
import { erstelleAusfuhr, sendeAusfuhr, setKurs, versandProtokoll, versteheAnweisung } from "../services/ausfuhr";

// Server Actions der Ausfuhr-Automatik. Sie geben Daten zurück (Vorschau,
// erstellte Ausfuhr), deshalb ein eigener Antwort-Typ statt ActionState.

async function antwort<T>(fn: () => Promise<T>): Promise<Antwort<T>> {
  try {
    return { ok: true, daten: await fn() };
  } catch (err) {
    return { ok: false, fehler: toUserMessage(err) };
  }
}

export async function ausfuhrVerstehenAction(text: string): Promise<Antwort<AusfuhrVorschau>> {
  return antwort(async () => {
    await requireRole("STAFF");
    return versteheAnweisung(String(text ?? ""));
  });
}

export async function ausfuhrErstellenAction(entwurf: AusfuhrEntwurf): Promise<Antwort<AusfuhrJob>> {
  return antwort(async () => {
    const user = await requireRole("STAFF");
    const job = await erstelleAusfuhr(entwurf, user.id);
    await writeAudit({
      userId: user.id,
      entityType: "EXPORT",
      entityId: job.rechnungsNr,
      action: "CREATE",
      comment: `Ausfuhr ${job.rechnungsNr} an ${job.kunde} erstellt (${job.summeEur.toLocaleString("de-DE")} €)`,
    });
    revalidatePath("/", "layout"); // Bestand hat sich ggf. geändert
    return job;
  });
}

export async function ausfuhrSendenAction(id: string): Promise<Antwort<AusfuhrJob>> {
  return antwort(async () => {
    const user = await requireRole("STAFF");
    const job = sendeAusfuhr(String(id ?? ""));
    await writeAudit({
      userId: user.id,
      entityType: "EXPORT",
      entityId: job.rechnungsNr,
      action: "UPDATE",
      comment: `Ausfuhr ${job.rechnungsNr} an Zoll24 abgeschickt und in den Druck gegeben`,
    });
    revalidatePath("/ausfuhr");
    return job;
  });
}

export async function ausfuhrProtokollAction(rechnungsNr: string): Promise<Antwort<string[]>> {
  return antwort(async () => {
    await requireRole("STAFF");
    return versandProtokoll(String(rechnungsNr ?? ""));
  });
}

export async function ausfuhrKursAction(kurs: number): Promise<Antwort<number>> {
  return antwort(async () => {
    await requireRole("STAFF");
    setKurs(Number(kurs));
    revalidatePath("/ausfuhr");
    return Number(kurs);
  });
}
