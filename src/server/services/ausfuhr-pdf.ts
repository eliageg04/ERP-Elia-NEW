import { readFileSync } from "node:fs";
import path from "node:path";
import { PDFDocument, StandardFonts, grayscale, type PDFFont, type PDFPage } from "pdf-lib";
import { AppError } from "../errors";

// ============================================================
// Ausfuhr-Dokumente: Handelsrechnung (EUR oder USD) und
// Zoll-24-Auftragsformular. Die leeren Vorlagen (mit Unterschrift)
// und die Feldpositionen liegen NICHT im Repo, sondern lokal auf
// dem Mac unter ~/Zoll24/vorlagen (hr_leer.pdf, af_leer.pdf,
// felder.json). Hier wird nur Text auf die Vorlage gedruckt.
// ============================================================

type Rect = [number, number, number, number];
type Felder = Record<string, Rect[]>;
type Vorlagen = { hr: { felder: Felder }; af: { felder: Felder } };

export type DokPosition = { name: string; menge: number; preis: number; nettoKg: number };

export type DokDaten = {
  rechnungsNr: string;
  /** Empfängeradresse wie auf der Rechnung, zeilenweise */
  adresse: string[];
  afName: string;
  afStrasse: string;
  afPlzOrt: string;
  afLand: string;
  positionen: DokPosition[];
  bruttoKg: number;
  packstuecke: number;
  /** TT.MM.JJJJ */
  datum: string;
  ursprung?: string;
};

const ABSENDER = {
  name: "Elia Gegner",
  hrStrasse: "Weissenburgstrasse 63",
  afStrasse: "Weißenburgstraße 63",
  ort: "96052 Bamberg",
  tel: "+4901773737082",
  vat: "DE360617495",
  eori: "DE643686675577246",
};
const TARIF = "49119900";

export const eur = (v: number) =>
  v
    .toFixed(2)
    .replace(".", ",")
    .replace(/\B(?=(\d{3})+(?!\d))/g, ".");
export const usd = (v: number) => v.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
export const kg = (v: number) => String(Math.round(v * 100) / 100).replace(".", ",");

function ladeVorlagen(dir: string): { felder: Vorlagen; hr: Buffer; af: Buffer } {
  try {
    return {
      felder: JSON.parse(readFileSync(path.join(dir, "felder.json"), "utf8")) as Vorlagen,
      hr: readFileSync(path.join(dir, "hr_leer.pdf")),
      af: readFileSync(path.join(dir, "af_leer.pdf")),
    };
  } catch {
    throw new AppError(`Die Vorlagen für Handelsrechnung und Auftragsformular fehlen in ${dir}.`);
  }
}

/** Zeichen, die die Standardschrift nicht kann, ersetzen statt abzubrechen. */
function sauber(font: PDFFont, text: string): string {
  let out = "";
  for (const ch of text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"')) {
    try {
      font.encodeText(ch);
      out += ch;
    } catch {
      out += "?";
    }
  }
  return out;
}

class Zeichner {
  constructor(
    private page: PDFPage,
    private font: PDFFont,
    private felder: Felder
  ) {}

  feld(name: string, i = 0): Rect {
    const r = this.felder[name]?.[i];
    if (!r) throw new AppError(`Vorlage passt nicht: Feld „${name}“ fehlt.`);
    return r;
  }

  breite(t: string, size: number) {
    return this.font.widthOfTextAtSize(t, size);
  }

  passend(t: string, size: number, w: number) {
    let s = size;
    while (s > 4.5 && this.breite(t, s) > w) s -= 0.25;
    return s;
  }

  roh(t: string, x: number, y: number, size: number) {
    this.page.drawText(t, { x, y, size, font: this.font, color: grayscale(0) });
  }

  text(
    r: Rect,
    zeilen: string | string[],
    opt: { size?: number; align?: "l" | "r" | "c"; oben?: boolean } = {}
  ) {
    const pad = 2;
    const [x0, y0, x1, y1] = r;
    const ls = (Array.isArray(zeilen) ? zeilen : [zeilen]).map((l) => sauber(this.font, l));
    const w = x1 - x0 - 2 * pad;
    const size = Math.min(...ls.map((l) => this.passend(l, opt.size ?? 8, w)));
    const lead = size * 1.2;
    let y = opt.oben ? y1 - pad - size : (y0 + y1) / 2 - size * 0.35 + ((ls.length - 1) * lead) / 2;
    for (const l of ls) {
      const b = this.breite(l, size);
      const x = opt.align === "r" ? x1 - pad - b : opt.align === "c" ? (x0 + x1) / 2 - b / 2 : x0 + pad;
      this.roh(l, x, y, size);
      y -= lead;
    }
  }

  radio(r: Rect, an: boolean) {
    const [x0, y0, x1, y1] = r;
    this.page.drawRectangle({
      x: x0 + 0.5,
      y: y0 + 0.5,
      width: x1 - x0 - 1,
      height: y1 - y0 - 1,
      color: grayscale(1),
      borderColor: grayscale(0.35),
      borderWidth: 0.8,
    });
    if (an) this.page.drawCircle({ x: (x0 + x1) / 2, y: (y0 + y1) / 2, size: 2.2, color: grayscale(0) });
  }

  umbruch(t: string, w: number, size: number): string[] {
    const out: string[] = [];
    let cur = "";
    for (const wd of sauber(this.font, t).split(/\s+/)) {
      const probe = `${cur} ${wd}`.trim();
      if (this.breite(probe, size) <= w) cur = probe;
      else {
        out.push(cur);
        cur = wd;
      }
    }
    out.push(cur);
    return out.filter((l, i) => l !== "" || i > 0);
  }
}

function summen(d: DokDaten) {
  const total = d.positionen.reduce((a, p) => a + p.menge * p.preis, 0);
  const menge = d.positionen.reduce((a, p) => a + p.menge, 0);
  const netto = Math.round(d.positionen.reduce((a, p) => a + p.nettoKg, 0) * 100) / 100;
  return { total, menge, netto };
}

/** Handelsrechnung. Bei `waehrung: "USD"` müssen die Preise in `positionen` in Dollar stehen. */
export async function handelsrechnungPdf(dir: string, d: DokDaten, waehrung: "EUR" | "USD" = "EUR"): Promise<Buffer> {
  const v = ladeVorlagen(dir);
  const pdf = await PDFDocument.load(v.hr);
  const z = new Zeichner(pdf.getPage(0), await pdf.embedFont(StandardFonts.Helvetica), v.felder.hr.felder);
  const { total, netto } = summen(d);
  const ursprung = d.ursprung ?? "USA";
  const geld = (x: number) => (waehrung === "USD" ? `${usd(x)} USD` : `${eur(x)} EUR`);

  z.text(z.feld("Versenderadresse"), [ABSENDER.name, ABSENDER.hrStrasse, ABSENDER.ort], { oben: true });
  z.text(z.feld("Versender_Tel"), ABSENDER.tel);
  z.text(z.feld("Versender_VAT"), ABSENDER.vat);
  z.text(z.feld("Empfängeradresse"), d.adresse, { oben: true });
  z.text(z.feld("Rechnungsnummer"), d.rechnungsNr);
  z.text(z.feld("Frankatur"), "DAP");
  z.text(z.feld("EORI"), ABSENDER.eori);

  const box = z.feld("Warenbezeichnung");
  const H = box[3] - box[1] - 4;
  const W = box[2] - box[0] - 4;
  let size = 8;
  let wraps: string[][] = [];
  for (const s of [8, 7.5, 7, 6.5, 6, 5.5, 5]) {
    size = s;
    wraps = d.positionen.map((p) => z.umbruch(p.name, W, s));
    const zeilen = wraps.reduce((a, w) => a + w.length, 0) + 0.6 * (d.positionen.length - 1);
    if (zeilen * s * 1.2 <= H) break;
  }
  const lead = size * 1.2;
  let y = box[3] - 2 - size;
  d.positionen.forEach((p, i) => {
    const werte: Record<string, string> = {
      Warentarifnummer: `WDC ${TARIF}`,
      Menge: String(p.menge),
      Ursprungsland: ursprung,
      Stückpreis: geld(p.preis),
      Zwischensumme: geld(p.menge * p.preis),
    };
    wraps[i].forEach((l, j) => z.roh(l, box[0] + 2, y - j * lead, size));
    for (const [k, val] of Object.entries(werte)) z.roh(val, z.feld(k)[0] + 2, y, size);
    y -= lead * (wraps[i].length + 0.6);
  });

  z.text(z.feld("Gesamtwert"), geld(total), { size: 9 });
  z.text(z.feld("Bruttogesamtgewicht"), `${kg(d.bruttoKg)} KG`, { align: "r" });
  z.text(z.feld("Nettogesamtgewicht"), `${kg(netto)} KG`, { align: "r" });
  z.text(z.feld("Datum"), d.datum);
  z.text(z.feld("Name", 0), ABSENDER.name, { size: 12 });
  z.text(z.feld("Name", 1), ABSENDER.name, { size: 12 });
  z.text(z.feld("Country of Origin"), ursprung);
  z.text(z.feld("Land"), ursprung);
  z.text(z.feld("Ort_Darum"), `Bamberg, ${d.datum}`);
  return Buffer.from(await pdf.save());
}

function afZeile(i: number): [string, string, string, string, string, string, string] {
  const fest: Array<[string, string, string, string, string, string, string]> = [
    ["Warenbeschreibung", "Warentarifnr", "Netto Gewicht", "Ursprungsland", "Stückzahl", "Warenwert", "Währung"],
    ["Warenbeschreibung 2", "Warentarifnr 2", "Netto Gewicht2", "Ursprungsland2", "Stückzahl2", "Warenwert2", "Währung 2"],
    ["Warenbeschreibung 3", "Warentarifnr 3", "Netto Gewicht3", "Ursprungsland3", "Stückzahl3", "Warenwert3", "Währung3"],
    ["Warenbeschreibung4", "Warentarifnr 4", "Netto Gewicht 4", "Ursprungsland 4", "Stückzahl 4", "Warenwert 4", "Währung 4"],
  ];
  if (i < 4) return fest[i];
  const n = i + 1;
  return [`Warenbeschreibung ${n}`, `Warentarifnr ${n}`, `Netto Gewicht ${n}`, `Ursprungsland ${n}`, `Stückzahl ${n}`, `Warenwert ${n}`, `Währung ${n}`];
}

/** Zoll-24-Auftragsformular (immer in Euro). */
export async function auftragsformularPdf(dir: string, d: DokDaten): Promise<Buffer> {
  if (d.positionen.length > 15) throw new AppError("Das Auftragsformular fasst höchstens 15 Positionen.");
  const v = ladeVorlagen(dir);
  const pdf = await PDFDocument.load(v.af);
  const F = v.felder.af.felder;
  const z = new Zeichner(pdf.getPage(0), await pdf.embedFont(StandardFonts.Helvetica), F);
  const { total, menge, netto } = summen(d);
  const ursprung = d.ursprung ?? "USA";

  z.text(z.feld("Ihre Firma"), ABSENDER.name);
  z.text(z.feld("EORI Nr"), ABSENDER.eori);
  z.text(z.feld("Versender Name"), ABSENDER.name);
  z.text(z.feld("Versender Strasse"), ABSENDER.afStrasse);
  z.text(z.feld("Versender PLZ"), ABSENDER.ort);
  z.text(z.feld("Versender Öffnungszeiten"), "9:00-15:00");
  z.text(z.feld("Empfänger Firmenname"), d.afName);
  z.text(z.feld("Empfänger Strasse"), d.afStrasse);
  z.text(z.feld("Empfänger PLZ"), d.afPlzOrt);
  z.text(z.feld("Empfänger Land"), d.afLand);
  z.text(z.feld("Rechnungs Nr"), d.rechnungsNr);
  z.text(z.feld("Dropdown5"), "DAP");
  z.text(z.feld("Versandunternehmen"), "UPS");
  // Die Formularfelder sind in der Vorlage vertauscht benannt:
  z.text(z.feld("Packstückart"), String(d.packstuecke)); // liegt über „Anzahl der Packstücke“
  z.text(z.feld("Anzahl Pcs"), "Karton"); // liegt über „Packstückart“
  z.text(z.feld("Gesamtgewicht Brutto"), kg(d.bruttoKg));
  for (const r of F["Art der Ausfuhr"] ?? []) z.radio(r, r[0] < 150); // endgültig
  for (const r of F["Art der Beförderung"] ?? []) z.radio(r, r[0] < 350); // Luftfracht

  d.positionen.forEach((p, i) => {
    const [fb, ft, fn, fu, fs, fw, fc] = afZeile(i);
    z.text(z.feld(fb), p.name, { size: 7 });
    z.text(z.feld(ft), TARIF, { size: 7, align: "c" });
    z.text(z.feld(fn), kg(p.nettoKg), { size: 7, align: "r" });
    z.text(z.feld(fu), ursprung, { size: 7, align: "c" });
    z.text(z.feld(fs), String(p.menge), { size: 7, align: "c" });
    z.text(z.feld(fw), eur(p.menge * p.preis), { size: 7, align: "r" });
    z.text(z.feld(fc), "EUR", { size: 7 });
  });
  z.text(z.feld("Netto Gewicht total"), kg(netto), { size: 7, align: "r" });
  z.text(z.feld("Total Stückzahl"), String(menge), { size: 7, align: "c" });
  z.text(z.feld("Total Warenwert"), eur(total), { size: 7, align: "r" });
  z.text(z.feld("Währung total"), "EUR", { size: 7 });
  return Buffer.from(await pdf.save());
}
