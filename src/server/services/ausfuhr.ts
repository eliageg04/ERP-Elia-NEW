import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod/v4";
import type { AusfuhrEntwurf, AusfuhrJob, AusfuhrVorschau, KontaktOption, LagerOption } from "@/lib/ausfuhr-types";
import { AppError } from "../errors";
import { auftragsformularPdf, handelsrechnungPdf, type DokDaten } from "./ausfuhr-pdf";
import { datumDe, emlBauen, landName, MAIL_TEXT, plzOrt, usdZuEur } from "./ausfuhr-regeln";
import {
  contactDisplayName,
  createExportInvoice,
  getInvoiceDetail,
  getInvoicePdf,
  getLexwareConfig,
  listCustomerContacts,
  listInvoicesForContact,
  type LexwareContact,
} from "./lexware";
import { understandTextWithClaude } from "./pdf-extract";
import { db } from "../db";
import { getStock, getStockMap, postOutbound } from "./inventory";
import { guessProduct } from "@/lib/booking-list";

// ============================================================
// Ausfuhr-Automatik (Zoll24): diktierte Anweisung → Vorschau →
// Lexware-Rechnung + Handelsrechnung + Auftragsformular → Ablage
// im AGV-Ordner → Mail an Zoll24 und Ausdruck.
//
// Läuft nur auf dem Mac, auf dem der Versand-Dienst liegt:
//   ~/Zoll24/vorlagen      leere Vorlagen + Feldpositionen
//   ~/Zoll24/Ausfuhren     Arbeitskopien je Rechnung
//   ~/Zoll24/Postausgang   .eml hier ablegen = wird verschickt
//   ~/Zoll24/Drucken       PDF hier ablegen = wird 3× s/w gedruckt
// Einstellungen, Kunden→Ordner und Produktgewichte liegen als
// JSON-Dateien in ~/Zoll24 (keine Kundendaten im Repo).
// ============================================================

const BASIS = path.join(os.homedir(), "Zoll24");
const VORLAGEN = path.join(BASIS, "vorlagen");
const ARBEIT = path.join(BASIS, "Ausfuhren");
const F_EINSTELLUNGEN = path.join(BASIS, "ausfuhr_einstellungen.json");
const F_ORDNER = path.join(BASIS, "ausfuhr_ordner.json");
const F_PRODUKTE = path.join(BASIS, "ausfuhr_produkte.json");
const F_JOBS = path.join(BASIS, "ausfuhr_jobs.json");

type Einstellungen = { kurs: number; kursStand: string; agvRoot: string; absender: string; empfaenger: string };
type Produkte = Record<string, { kg: number; einheit: string }>;

function lese<T>(datei: string, standard: T): T {
  try {
    return JSON.parse(readFileSync(datei, "utf8")) as T;
  } catch {
    return standard;
  }
}

function schreibe(datei: string, wert: unknown) {
  mkdirSync(path.dirname(datei), { recursive: true });
  const tmp = `${datei}.tmp`;
  writeFileSync(tmp, JSON.stringify(wert, null, 1));
  renameSync(tmp, datei);
}

export function ausfuhrVerfuegbar(): boolean {
  return existsSync(path.join(VORLAGEN, "felder.json"));
}

export function getEinstellungen(): Einstellungen {
  const e = lese<Partial<Einstellungen>>(F_EINSTELLUNGEN, {});
  return {
    kurs: typeof e.kurs === "number" && e.kurs > 0 ? e.kurs : 1.090464,
    kursStand: e.kursStand ?? "24.11.2026",
    agvRoot: e.agvRoot ?? path.join(os.homedir(), "Desktop", "AGV"),
    absender: e.absender ?? "Elia Gegner <haweih.shop@web.de>",
    empfaenger: e.empfaenger ?? "service@zoll-24.de",
  };
}

export function setKurs(kurs: number) {
  if (!(kurs > 0.5 && kurs < 2)) throw new AppError("Der Kurs muss zwischen 0,5 und 2 liegen (Dollar je Euro).");
  schreibe(F_EINSTELLUNGEN, { ...getEinstellungen(), kurs, kursStand: datumDe(new Date()) });
}

function agvOrdnerListe(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b, "de"));
  } catch {
    return [];
  }
}

let kontaktCache: { at: number; liste: LexwareContact[] } | null = null;

async function kontakte(): Promise<LexwareContact[]> {
  if (kontaktCache && Date.now() - kontaktCache.at < 10 * 60_000) return kontaktCache.liste;
  const cfg = await getLexwareConfig();
  if (!cfg) throw new AppError("Lexware ist nicht verbunden (Lexware-Abgleich → Schlüssel eintragen).");
  const liste = (await listCustomerContacts(cfg)).filter((c) => !c.archived);
  kontaktCache = { at: Date.now(), liste };
  return liste;
}

function kontaktOption(c: LexwareContact): KontaktOption {
  const a = c.addresses?.billing?.[0];
  return { id: c.id, name: contactDisplayName(c), ort: [a?.city, a?.countryCode].filter(Boolean).join(", ").trim() };
}

const ErkennungSchema = z.object({
  sendungen: z
    .array(
      z.object({
        contactId: z.string().nullable().describe("ID des Lexware-Kontakts aus der Liste; null, wenn nicht sicher zuzuordnen"),
        kundeText: z.string().describe("Kunde, wie er in der Ansage genannt wurde"),
        positionen: z.array(
          z.object({
            name: z.string().describe("Warenbezeichnung für die Rechnung, z. B. „Topps 2026 NFL Chrome Hobby Case“"),
            menge: z.number().describe("Anzahl"),
            einheit: z.string().describe("„Case“ oder „Box“"),
            usdPreis: z.number().nullable().describe("Preis je Einheit in Dollar, falls in Dollar angesagt"),
            eurPreis: z.number().nullable().describe("Preis je Einheit in Euro, NUR falls ausdrücklich in Euro angesagt"),
            kgJeEinheit: z.number().nullable().describe("Netto-Gewicht je Einheit in kg, falls angesagt oder aus der Produktliste bekannt"),
          })
        ),
        rabattUsd: z.number().nullable().describe("Rabatt auf die ganze Sendung in Dollar, falls angesagt"),
        bruttoKg: z.number().nullable().describe("Brutto-Gesamtgewicht in kg, nur falls angesagt"),
        packstuecke: z.number().nullable().describe("Anzahl Packstücke, nur falls angesagt"),
        agvOrdner: z.string().nullable().describe("Passender Ordner aus der Ordnerliste, exakt wie dort geschrieben; sonst null"),
        usdHandelsrechnung: z.boolean().describe("true, wenn zusätzlich eine Handelsrechnung in Dollar gewünscht ist"),
        hinweise: z.array(z.string()).describe("Kurze deutsche Hinweise zu Annahmen und Unsicherheiten"),
      })
    )
    .describe("Eine Sendung = eine Rechnung. Mehrere nur, wenn mehrere Kunden genannt sind oder ausdrücklich getrennte Sendungen/Rechnungen verlangt werden."),
});

function anweisung(kontaktListe: KontaktOption[], ordner: string[], produkte: Produkte): string {
  return [
    "Du bereitest Ausfuhranmeldungen für einen deutschen Sammelkarten-Großhändler vor.",
    "Der Händler diktiert, an wen welche Ware zu welchem Preis geht. Die Ansage kommt aus einer Spracherkennung:",
    "Namen sind oft falsch geschrieben (z. B. „Brad Rips“ = BrettRips, „Tops“ = Topps). Ordne nach Klang und Firma zu.",
    "",
    "Regeln:",
    "- Kunde: wähle den passenden Kontakt aus der Kontaktliste. Nur wenn wirklich keiner passt oder mehrere gleich gut passen: contactId null und ein Hinweis.",
    "- Warenbezeichnung: Schema „Topps <Jahr> <Produkt> <Format> Case|Box“. Passt die Ware zu einem Eintrag der Produktliste, übernimm dessen Schreibweise exakt.",
    "  Fehlt das Jahr in der Ansage, nimm 2026 und schreibe einen Hinweis.",
    "- Preis ist immer je Einheit. Wird ein Box-Preis „auf ein Case hochgerechnet“ (z. B. 170 $ die Box, 12 Boxen je Case), rechne den Case-Preis aus.",
    "- Ein Rabatt auf die ganze Sendung gehört in rabattUsd, nicht in die Einzelpreise.",
    "- Gewicht je Einheit: aus der Ansage, sonst aus der Produktliste, sonst null. Nichts schätzen.",
    "- bruttoKg und packstuecke nur setzen, wenn angesagt.",
    "- agvOrdner: nur einen Namen aus der Ordnerliste verwenden.",
    "- Erfinde nichts. Was unklar ist, kommt als kurzer Hinweis in hinweise.",
    "",
    "Kontaktliste (ID | Name | Ort):",
    ...kontaktListe.map((k) => `${k.id} | ${k.name} | ${k.ort}`),
    "",
    "Ordnerliste:",
    ordner.join(" · ") || "(leer)",
    "",
    "Produktliste (Name | kg je Einheit | Einheit):",
    ...Object.entries(produkte).map(([n, p]) => `${n} | ${p.kg} | ${p.einheit}`),
  ].join("\n");
}

const rund2 = (v: number) => Math.round(v * 100) / 100;

/** Diktierte Anweisung in prüfbare Entwürfe übersetzen (legt noch nichts an). */
export async function versteheAnweisung(text: string): Promise<AusfuhrVorschau> {
  if (text.trim().length < 8) throw new AppError("Bitte die Ausfuhr ansagen: Kunde, Menge, Ware und Preis.");
  const e = getEinstellungen();
  const cfg = await getLexwareConfig();
  if (!cfg) throw new AppError("Lexware ist nicht verbunden (Lexware-Abgleich → Schlüssel eintragen).");
  const kontaktListe = (await kontakte()).map(kontaktOption);
  const ordner = agvOrdnerListe(e.agvRoot);
  const produkte = lese<Produkte>(F_PRODUKTE, {});
  const zuordnung = lese<Record<string, string>>(F_ORDNER, {});

  const lager = await lagerListe();
  const erkannt = await understandTextWithClaude(ErkennungSchema, anweisung(kontaktListe, ordner, produkte), text.trim());
  if (erkannt.sendungen.length === 0) throw new AppError("In der Ansage wurde keine Sendung erkannt.");

  const seit = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
  const entwuerfe: AusfuhrEntwurf[] = [];
  for (const s of erkannt.sendungen) {
    const hinweise = [...s.hinweise];
    const contactId = s.contactId && kontaktListe.some((k) => k.id === s.contactId) ? s.contactId : null;
    if (!contactId) hinweise.unshift("Kunde nicht eindeutig erkannt – bitte auswählen.");

    const summeUsd = s.positionen.reduce((a, p) => a + (p.usdPreis ?? 0) * p.menge, 0);
    const faktor = s.rabattUsd && summeUsd > 0 ? Math.max(0, (summeUsd - s.rabattUsd) / summeUsd) : 1;
    const positionen = s.positionen.map((p) => {
      const usdPreis = p.usdPreis !== null ? rund2(p.usdPreis * faktor) : null;
      const bekannt = produkte[p.name];
      const kgJe = p.kgJeEinheit ?? bekannt?.kg ?? 0;
      if (!kgJe) hinweise.push(`Gewicht für „${p.name}“ fehlt – bitte eintragen.`);
      if (p.eurPreis === null && usdPreis === null) hinweise.push(`Preis für „${p.name}“ fehlt – bitte eintragen.`);
      const ausLager = guessProduct(p.name, lager);
      if (!ausLager) hinweise.push(`„${p.name}“ nicht eindeutig im Lager gefunden – Produkt wählen oder „nicht aus dem Lager“ lassen.`);
      else if (ausLager.onHand < p.menge) hinweise.push(`Nur ${ausLager.onHand} × ${ausLager.name} im Lager, ${p.menge} angesagt.`);
      return {
        productId: ausLager?.id ?? null,
        name: p.name.trim(),
        menge: p.menge,
        einheit: p.einheit || bekannt?.einheit || "Case",
        usdPreis,
        eurPreis: p.eurPreis ?? (usdPreis !== null ? usdZuEur(usdPreis, e.kurs) : 0),
        kgJeEinheit: kgJe,
      };
    });
    if (faktor < 1) hinweise.push(`Rabatt von ${s.rabattUsd} $ ist auf die Einzelpreise verteilt.`);
    const netto = rund2(positionen.reduce((a, p) => a + p.menge * p.kgJeEinheit, 0));
    if (s.bruttoKg === null) hinweise.push("Brutto = Netto + 1 kg (Annahme).");
    if (s.packstuecke === null) hinweise.push("1 Packstück (Annahme).");
    const summeEur = positionen.reduce((a, p) => a + p.menge * p.eurPreis, 0);
    if (summeEur > 50000) hinweise.unshift("Über 50.000 € in einer Sendung – Versicherungsgrenze je Paket beachten, ggf. aufteilen.");
    if (positionen.some((p) => p.usdPreis !== null)) hinweise.push(`Umgerechnet mit 1 € = ${e.kurs} $ (Stand ${e.kursStand}).`);

    if (contactId) {
      try {
        const letzte = await listInvoicesForContact(cfg, contactId, seit);
        if (letzte.length > 0) {
          hinweise.unshift(
            "Achtung, mögliche Dopplung – für diesen Kunden gibt es schon: " +
              letzte.map((v) => `${v.voucherNumber} (${(v.totalAmount ?? 0).toLocaleString("de-DE")} €)`).join(", ")
          );
        }
      } catch {
        hinweise.push("Doppelt-Prüfung in Lexware war nicht möglich.");
      }
    }

    entwuerfe.push({
      contactId,
      kundeText: s.kundeText,
      positionen,
      bruttoKg: s.bruttoKg ?? rund2(netto + 1),
      packstuecke: s.packstuecke ?? 1,
      agvOrdner: (contactId && zuordnung[contactId]) || (s.agvOrdner && ordner.includes(s.agvOrdner) ? s.agvOrdner : ""),
      usdHandelsrechnung: s.usdHandelsrechnung && positionen.every((p) => p.usdPreis !== null),
      hinweise,
    });
  }
  return { entwuerfe, kontakte: kontaktListe, ordner, kurs: e.kurs, lager };
}

/** Produkte mit Bestand für die Auswahl „aus dem Lager“. */
async function lagerListe(): Promise<LagerOption[]> {
  const [products, stock] = await Promise.all([
    db.product.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    getStockMap(),
  ]);
  return products
    .map((p) => ({ id: p.id, name: p.name, onHand: stock.get(p.id)?.onHand ?? 0 }))
    .filter((p) => p.onHand > 0);
}

/** Vor dem Anlegen in Lexware: reicht der Bestand für alle Positionen „aus dem Lager“? */
async function pruefeLager(en: AusfuhrEntwurf) {
  const jeProdukt = new Map<string, number>();
  for (const p of en.positionen) {
    if (!p.productId) continue;
    if (!Number.isInteger(p.menge)) throw new AppError(`„${p.name}“: fürs Lager bitte eine ganze Menge.`);
    jeProdukt.set(p.productId, (jeProdukt.get(p.productId) ?? 0) + p.menge);
  }
  for (const [productId, menge] of jeProdukt) {
    const [stock, product] = await Promise.all([getStock(productId), db.product.findUnique({ where: { id: productId } })]);
    if (!product) throw new AppError("Ein gewähltes Lager-Produkt gibt es nicht mehr – bitte neu wählen.");
    if (stock.onHand < menge) {
      throw new AppError(`Nur ${stock.onHand} × ${product.name} im Lager, ${menge} in der Ausfuhr. Menge prüfen oder „nicht aus dem Lager“ wählen.`);
    }
  }
}

/** Nach dem Anlegen: Positionen „aus dem Lager“ ausbuchen (teuerste zuerst), mit VK für die Marge. */
async function lagerAusbuchen(en: AusfuhrEntwurf, nr: string, kunde: string, lexwareId: string, userId: string | null): Promise<string | null> {
  const posten = en.positionen.filter((p) => p.productId);
  if (posten.length === 0) return null;
  try {
    const namen: string[] = [];
    await db.$transaction(async (tx) => {
      for (const p of posten) {
        const product = await tx.product.findUniqueOrThrow({ where: { id: p.productId! } });
        await postOutbound(tx, {
          productId: product.id,
          qty: p.menge,
          type: "ADJUSTMENT",
          refType: "AUSFUHR",
          refId: lexwareId,
          note: `Verkauf ${nr} an ${kunde} (Ausfuhr)`,
          userId,
          unitPriceCents: Math.round(p.eurPreis * 100),
        });
        namen.push(`${p.menge} × ${product.name}`);
      }
    });
    return `Im Lager ausgebucht: ${namen.join(", ")}`;
  } catch (err) {
    const grund = err instanceof AppError ? err.message : "unerwarteter Fehler";
    return `Lager NICHT ausgebucht (${grund}) – bitte unter Bestand buchen.`;
  }
}

function pruefe(en: AusfuhrEntwurf) {
  if (!en.contactId) throw new AppError("Bitte einen Kunden auswählen.");
  if (en.positionen.length === 0) throw new AppError("Die Sendung hat keine Positionen.");
  for (const p of en.positionen) {
    if (!p.name.trim()) throw new AppError("Eine Position hat keine Bezeichnung.");
    if (!(p.menge > 0)) throw new AppError(`Menge für „${p.name}“ fehlt.`);
    if (!(p.eurPreis > 0)) throw new AppError(`Euro-Preis für „${p.name}“ fehlt.`);
    if (!(p.kgJeEinheit > 0)) throw new AppError(`Gewicht für „${p.name}“ fehlt.`);
  }
  if (!(en.bruttoKg > 0)) throw new AppError("Das Brutto-Gewicht fehlt.");
  if (!(en.packstuecke >= 1)) throw new AppError("Die Anzahl der Packstücke fehlt.");
  if (!en.agvOrdner.trim() || /[\\/]|^\.+$/.test(en.agvOrdner.trim())) throw new AppError("Bitte einen gültigen AGV-Ordner angeben.");
}

/** Zielordner im AGV: <Kunde>/<TT.MM.JJJJ>, bei weiteren Sendungen am selben Tag /2, /3 … */
function agvZiel(root: string, ordner: string, datum: string, rechnungsNr: string): string {
  const tag = path.join(root, ordner, datum);
  if (!existsSync(tag)) return tag;
  const inhalt = readdirSync(tag).filter((n) => !n.startsWith("."));
  if (inhalt.length === 0 || inhalt.some((n) => n.includes(rechnungsNr))) return tag;
  for (let i = 2; i < 30; i++) {
    const sub = path.join(tag, String(i));
    if (!existsSync(sub) || readdirSync(sub).some((n) => n.includes(rechnungsNr))) return sub;
  }
  return path.join(tag, rechnungsNr);
}

const laufend = new Set<string>();

/** Rechnung in Lexware abschließen, Dokumente erzeugen und ablegen. Verschickt noch nichts. */
export async function erstelleAusfuhr(en: AusfuhrEntwurf, userId: string | null = null): Promise<AusfuhrJob> {
  pruefe(en);
  await pruefeLager(en);
  if (!ausfuhrVerfuegbar()) throw new AppError(`Die Ausfuhr-Automatik läuft nur auf dem Mac mit dem Zoll24-Ordner (${VORLAGEN} fehlt).`);
  const cfg = await getLexwareConfig();
  if (!cfg) throw new AppError("Lexware ist nicht verbunden (Lexware-Abgleich → Schlüssel eintragen).");
  const schluessel = JSON.stringify([en.contactId, en.positionen.map((p) => [p.name, p.menge, p.eurPreis])]);
  if (laufend.has(schluessel)) throw new AppError("Diese Ausfuhr wird gerade schon erstellt.");
  laufend.add(schluessel);
  try {
    const heute = new Date();
    const lexwareId = await createExportInvoice(cfg, {
      contactId: en.contactId!,
      date: heute,
      lines: en.positionen.map((p) => ({ name: p.name.trim(), quantity: p.menge, unitName: p.einheit, netAmount: p.eurPreis })),
    });
    // Ab hier existiert die Rechnung in Lexware: Fehler dürfen nicht zu einem zweiten Anlegen verleiten.
    try {
      const job = await dokumenteUndAblage(en, cfg, lexwareId, heute);
      const lager = await lagerAusbuchen(en, job.rechnungsNr, job.kunde, lexwareId, userId);
      if (!lager) return job;
      const mitLager = { ...job, lager };
      speichereJob(mitLager);
      return mitLager;
    } catch (err) {
      const grund = err instanceof AppError ? err.message : "unerwarteter Fehler";
      if (!(err instanceof AppError)) console.error("Ausfuhr-Dokumente:", err);
      throw new AppError(
        `Die Rechnung ist in Lexware bereits angelegt, aber die Dokumente konnten nicht erstellt werden (${grund}). ` +
          "Bitte NICHT noch einmal erstellen, sondern die Rechnung in Lexware prüfen."
      );
    }
  } finally {
    laufend.delete(schluessel);
  }
}

async function dokumenteUndAblage(
  en: AusfuhrEntwurf,
  cfg: NonNullable<Awaited<ReturnType<typeof getLexwareConfig>>>,
  lexwareId: string,
  heute: Date
): Promise<AusfuhrJob> {
  {
    const e = getEinstellungen();
    const datum = datumDe(heute);
    const rechnung = await getInvoiceDetail(cfg, lexwareId);
    const nr = rechnung.voucherNumber;
    if (!nr) throw new AppError("Lexware hat keine Rechnungsnummer vergeben");
    const a = rechnung.address ?? {};
    const strasse = (a.street ?? "").trim();
    const zusatz = (a.supplement ?? "").trim();

    const dok: DokDaten = {
      rechnungsNr: nr,
      adresse: [a.name ?? "", zusatz, strasse, `${(a.zip ?? "").trim()} ${(a.city ?? "").trim()}`.trim(), landName(a.countryCode, "de")].filter(Boolean),
      afName: a.name ?? "",
      afStrasse: zusatz ? `${strasse}, ${zusatz}` : strasse,
      afPlzOrt: plzOrt(a.zip, a.city),
      afLand: landName(a.countryCode, "en"),
      positionen: en.positionen.map((p) => ({ name: p.name.trim(), menge: p.menge, preis: p.eurPreis, nettoKg: rund2(p.menge * p.kgJeEinheit) })),
      bruttoKg: en.bruttoKg,
      packstuecke: en.packstuecke,
      datum,
    };

    const dateien: Array<{ name: string; daten: Buffer }> = [
      { name: `Auftragsformular_Zoll24_${nr}.pdf`, daten: await auftragsformularPdf(VORLAGEN, dok) },
      { name: `Handelsrechnung_${nr}.pdf`, daten: await handelsrechnungPdf(VORLAGEN, dok) },
      { name: `Rechnung_${nr}.pdf`, daten: await getInvoicePdf(cfg, lexwareId) },
    ];
    if (en.usdHandelsrechnung && en.positionen.every((p) => p.usdPreis !== null)) {
      const usdDok = { ...dok, positionen: dok.positionen.map((p, i) => ({ ...p, preis: en.positionen[i].usdPreis! })) };
      dateien.push({ name: `Handelsrechnung_${nr}_USD.pdf`, daten: await handelsrechnungPdf(VORLAGEN, usdDok, "USD") });
    }

    // Arbeitskopie (von hier wird später verschickt und gedruckt)
    const arbeit = path.join(ARBEIT, nr);
    mkdirSync(arbeit, { recursive: true });
    for (const d of dateien) writeFileSync(path.join(arbeit, d.name), d.daten);

    // Ablage im AGV-Ordner
    let ablage = arbeit;
    let ablageHinweis: string | null = null;
    try {
      const ziel = agvZiel(e.agvRoot, en.agvOrdner.trim(), datum, nr);
      mkdirSync(ziel, { recursive: true });
      for (const d of dateien) copyFileSync(path.join(arbeit, d.name), path.join(ziel, d.name));
      ablage = ziel;
    } catch (err) {
      ablageHinweis =
        `Ablage im AGV-Ordner hat nicht geklappt (${err instanceof Error ? err.message : "Fehler"}). ` +
        `Die Dokumente liegen in ${arbeit}.`;
    }

    // Für die nächste Ansage merken: Kunde → Ordner, Produkt → Gewicht
    schreibe(F_ORDNER, { ...lese<Record<string, string>>(F_ORDNER, {}), [en.contactId!]: en.agvOrdner.trim() });
    const produkte = lese<Produkte>(F_PRODUKTE, {});
    for (const p of en.positionen) produkte[p.name.trim()] = { kg: p.kgJeEinheit, einheit: p.einheit };
    schreibe(F_PRODUKTE, produkte);

    const job: AusfuhrJob = {
      id: nr,
      erstelltAm: heute.toISOString(),
      status: "ERSTELLT",
      rechnungsNr: nr,
      lexwareId,
      kunde: a.name ?? en.kundeText,
      summeEur: rund2(en.positionen.reduce((s, p) => s + p.menge * p.eurPreis, 0)),
      ablage,
      ablageHinweis,
      dateien: dateien.map((d) => d.name),
      gesendetAm: null,
    };
    speichereJob(job);
    return job;
  }
}

function speichereJob(job: AusfuhrJob) {
  schreibe(F_JOBS, [job, ...listeJobs().filter((j) => j.id !== job.id)].slice(0, 60));
}

export function listeJobs(): AusfuhrJob[] {
  const jobs = lese<AusfuhrJob[]>(F_JOBS, []);
  return Array.isArray(jobs) ? jobs : [];
}

/** Mail an Zoll24 in den Postausgang legen und Handelsrechnung(en) + Rechnung in den Druck. */
export function sendeAusfuhr(id: string): AusfuhrJob {
  const jobs = listeJobs();
  const job = jobs.find((j) => j.id === id);
  if (!job) throw new AppError("Diese Ausfuhr gibt es nicht (mehr).");
  if (job.status === "GESENDET") throw new AppError(`${job.rechnungsNr} wurde schon abgeschickt.`);
  const e = getEinstellungen();
  const arbeit = path.join(ARBEIT, job.rechnungsNr);
  const lade = (name: string) => {
    try {
      return readFileSync(path.join(arbeit, name));
    } catch {
      throw new AppError(`Dokument fehlt: ${name}`);
    }
  };
  const af = job.dateien.find((n) => n.startsWith("Auftragsformular"));
  const hr = job.dateien.find((n) => n.startsWith("Handelsrechnung") && !n.includes("_USD"));
  const re = job.dateien.find((n) => n.startsWith("Rechnung"));
  if (!af || !hr || !re) throw new AppError("Die Dokumente dieser Ausfuhr sind unvollständig.");

  const drucken = path.join(BASIS, "Drucken");
  const postausgang = path.join(BASIS, "Postausgang");
  mkdirSync(drucken, { recursive: true });
  mkdirSync(postausgang, { recursive: true });
  // Auftragsformular wird nicht gedruckt
  for (const name of job.dateien.filter((n) => n !== af)) writeFileSync(path.join(drucken, name), lade(name));
  const eml = emlBauen({
    von: e.absender,
    an: e.empfaenger,
    betreff: "Ausfuhr",
    text: MAIL_TEXT,
    anhaenge: [af, hr, re].map((name) => ({ name, daten: lade(name) })),
  });
  // Erst unter anderem Namen schreiben, dann umbenennen – der Versand-Dienst greift nur fertige .eml
  const ziel = path.join(postausgang, `Ausfuhr_${job.rechnungsNr}.eml`);
  writeFileSync(`${ziel}.teil`, eml);
  renameSync(`${ziel}.teil`, ziel);

  job.status = "GESENDET";
  job.gesendetAm = new Date().toISOString();
  schreibe(F_JOBS, jobs);
  return job;
}

/** Was der Versand-Dienst zu einer Rechnung protokolliert hat (gesendet / gedruckt / Fehler). */
export function versandProtokoll(rechnungsNr: string): string[] {
  try {
    return readFileSync(path.join(BASIS, "versand.log"), "utf8")
      .split("\n")
      .filter((z) => z.includes(rechnungsNr))
      .slice(-8)
      .map((z) => z.replace(/\s*\(Anfrage-ID.*$/, "").replace(/\s*\(SENT.*$/, ""));
  } catch {
    return [];
  }
}
