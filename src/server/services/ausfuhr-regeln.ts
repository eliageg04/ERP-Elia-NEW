// Reine Rechen- und Formatregeln der Ausfuhr-Automatik (ohne Datenbank/Dateisystem, testbar).

/** Abschlag auf den umgerechneten Euro-Preis (Kurs-Puffer). */
export const KURS_ABSCHLAG = 0.0067;

/**
 * Dollar → Euro für die Rechnung: zum Kurs umrechnen, ~0,7 % Abschlag,
 * dann abrunden – ab 1.000 € auf volle 5 €, darunter auf volle Euro.
 */
export function usdZuEur(usd: number, kurs: number): number {
  const roh = (usd / kurs) * (1 - KURS_ABSCHLAG);
  const schritt = roh >= 1000 ? 5 : 1;
  return Math.max(0, Math.floor(roh / schritt + 1e-9) * schritt);
}

/** „33442“, „61554 IL“, „NV 89103“ + Ort → „61554 Pekin, IL“ (so steht es im Auftragsformular). */
export function plzOrt(zip: string | undefined, city: string | undefined): string {
  const z = (zip ?? "").trim();
  const ort = (city ?? "").trim();
  const staat = z.match(/\b[A-Z]{2}\b/)?.[0];
  const nummer = z.match(/\d[\d-]*/)?.[0];
  if (staat && nummer) return `${nummer} ${ort}, ${staat}`;
  return `${z} ${ort}`.trim();
}

const LAND_DE: Record<string, string> = { US: "Vereinigte Staaten von Amerika", GB: "Vereinigtes Königreich", HK: "Hongkong" };
const LAND_EN: Record<string, string> = { US: "United States", GB: "United Kingdom", HK: "Hong Kong" };

export function landName(code: string | undefined, sprache: "de" | "en"): string {
  const c = (code ?? "").toUpperCase();
  const fest = (sprache === "de" ? LAND_DE : LAND_EN)[c];
  if (fest) return fest;
  try {
    return new Intl.DisplayNames([sprache], { type: "region" }).of(c) ?? c;
  } catch {
    return c;
  }
}

export function datumDe(d: Date): string {
  return `${String(d.getDate()).padStart(2, "0")}.${String(d.getMonth() + 1).padStart(2, "0")}.${d.getFullYear()}`;
}

export const MAIL_TEXT =
  "Liebes Zoll24-Team,\r\n\r\nich beauftrage eine ABD-Erstellung. Die Ware fahre ich selbst zur Gestellung beim Zoll. " +
  "Im Anhang sind die benötigten Dokumente. Falls etwas fehlen sollte, einfach Bescheid geben.\r\n\r\nViele Grüße\r\nElia Gegner\r\n";

/** Fertige Mail (.eml) mit PDF-Anhängen; der Versand-Dienst auf dem Mac schickt sie ab. */
export function emlBauen(p: {
  von: string;
  an: string;
  betreff: string;
  text: string;
  anhaenge: Array<{ name: string; daten: Buffer }>;
  datum?: Date;
}): Buffer {
  const grenze = `=_ausfuhr_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  const b64 = (b: Buffer) => (b.toString("base64").match(/.{1,76}/g) ?? []).join("\r\n");
  const teile = [
    `From: ${p.von}`,
    `To: ${p.an}`,
    `Subject: ${p.betreff}`,
    `Date: ${(p.datum ?? new Date()).toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${Date.now()}.${Math.random().toString(36).slice(2)}@web.de>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${grenze}"`,
    "",
    `--${grenze}`,
    'Content-Type: text/plain; charset="utf-8"',
    "Content-Transfer-Encoding: base64",
    "",
    b64(Buffer.from(p.text, "utf8")),
  ];
  for (const a of p.anhaenge) {
    teile.push(
      `--${grenze}`,
      "Content-Type: application/pdf",
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: attachment; filename="${a.name.replace(/"/g, "")}"`,
      "",
      b64(a.daten)
    );
  }
  teile.push(`--${grenze}--`, "");
  return Buffer.from(teile.join("\r\n"), "utf8");
}
