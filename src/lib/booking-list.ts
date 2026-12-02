// ============================================================
// Buchungsliste: Zeilen wie
//   Flagship Football 2026 Case; -4; ; Verkauf RE1001
//   Museum Baseball Box; +4; 474,79; Einkauf Lieferant X
// werden in Lagerbuchungen übersetzt. Minus = Abgang (Verkauf),
// Plus = Zugang (mit EK netto). Trennzeichen: Semikolon, Tab
// (aus Tabellen kopiert) oder senkrechter Strich.
// Wird im Browser (Vorschau) und auf dem Server (Buchen) genutzt.
// ============================================================

export type BookingProduct = { id: string; name: string; onHand: number };

export type ParsedBooking = {
  line: number;
  raw: string;
  name: string;
  qty: number; // + Zugang, − Abgang
  unitCostCents: number | null;
  note: string;
  productId: string | null;
  productName: string | null;
  isNew: boolean;
  error: string | null;
};

/** Vergleichsschlüssel für Produktnamen: klein, ohne Umlaute, nur Buchstaben/Ziffern. */
export function productKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/ä/g, "a")
    .replace(/ö/g, "o")
    .replace(/ü/g, "u")
    .replace(/ß/g, "s")
    .replace(/[^a-z0-9]/g, "");
}

/** „3.647,06 €“ → 3647.06 · „474,79“ → 474.79 · „4200“ → 4200 · „4,200.00“ → 4200 */
export function parseAmount(input: string): number | null {
  const s = input.replace(/€|eur|netto|\s/gi, "");
  if (!/^\d[\d.,]*$/.test(s)) return null;
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  let normalized: string;
  if (lastComma >= 0 && lastDot >= 0) {
    normalized =
      lastComma > lastDot ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  } else if (lastComma >= 0) {
    normalized = s.replace(/\./g, "").replace(",", ".");
  } else if (lastDot >= 0 && /^\d{1,3}(\.\d{3})+$/.test(s)) {
    normalized = s.replace(/\./g, "");
  } else {
    normalized = s;
  }
  const value = Number(normalized);
  return isFinite(value) ? value : null;
}

const QTY_RE = /^([+-]?)\s*(\d+)\s*(?:×|x|stk\.?|stück|cases?|boxen|box)?\s*(?:(?:à|@|je|zu)\s*(.+))?$/i;

function splitFields(line: string): string[] {
  let fields: string[];
  if (line.includes("\t")) fields = line.split("\t");
  else if (line.includes(";")) fields = line.split(";");
  else if (line.includes("|")) fields = line.split("|");
  else {
    // „Produktname -4 Verkauf RE1001“ ohne Trennzeichen
    const m = line.match(/^(.*?)\s+([+-]\s*\d+(?:\s*(?:à|@|je)\s*[\d.,]+\s*€?)?)\s*(.*)$/i);
    fields = m ? [m[1], m[2], m[3]] : [line];
  }
  return fields.map((f) => f.trim());
}

/** Text der Buchungsliste in Zeilen zerlegen (ohne Produktzuordnung). */
export function parseBookingText(text: string) {
  const out: Array<Omit<ParsedBooking, "productId" | "productName" | "isNew">> = [];
  const lines = text.replace(/\r/g, "").split("\n");
  lines.forEach((rawLine, index) => {
    const raw = rawLine.trim();
    const line = raw.replace(/[−–—]/g, "-").replace(/\*\*/g, "");
    if (!line || line.startsWith("#") || line.startsWith("//")) return;
    if (/^[\s|:\-+]+$/.test(line)) return; // Tabellen-Trennzeile
    const fields = splitFields(line);
    // Leere Randfelder (z. B. aus „| a | b |“) entfernen
    while (fields.length && fields[0] === "") fields.shift();
    while (fields.length && fields[fields.length - 1] === "") fields.pop();
    if (fields.length === 0) return;
    if (/^(produkt|bezeichnung|artikel|name)$/i.test(fields[0])) return; // Kopfzeile

    const name = fields[0];
    let qty: number | null = null;
    let signed = false;
    let cost: number | null = null;
    const noteParts: string[] = [];
    for (const field of fields.slice(1)) {
      if (!field) continue;
      const m: RegExpMatchArray | null = qty === null ? field.match(QTY_RE) : null;
      if (m) {
        signed = m[1] !== "";
        qty = Number(m[2]) * (m[1] === "-" ? -1 : 1);
        if (m[3]) cost = parseAmount(m[3]);
        continue;
      }
      const amount = cost === null ? parseAmount(field) : null;
      if (amount !== null && qty !== null) {
        cost = amount;
        continue;
      }
      noteParts.push(field);
    }
    const note = noteParts.join(" · ");
    let error: string | null = null;
    if (qty === null) error = "Keine Menge gefunden (z. B. -2 für Verkauf, +3 für Zugang).";
    else if (qty === 0) error = "Menge 0 – bitte eine Menge angeben.";
    else if (!signed) {
      // Ohne Vorzeichen: aus dem Text erraten, sonst nachfragen
      if (/verkauf|verkauft|abgang|raus|kunde|an /i.test(note)) qty = -Math.abs(qty);
      else if (cost !== null || /einkauf|zugang|gekauft|rein/i.test(note)) qty = Math.abs(qty);
      else error = "Bitte + (Zugang) oder − (Verkauf/Abgang) vor die Menge schreiben.";
    }
    out.push({
      line: index + 1,
      raw,
      name,
      qty: qty ?? 0,
      unitCostCents: cost !== null ? Math.round(cost * 100) : null,
      note,
      error,
    });
  });
  return out;
}

/** Produkt zum Namen finden: genau gleich, sonst eindeutig enthalten. */
export function matchProduct<P extends { name: string }>(name: string, products: P[]): P | null {
  const key = productKey(name);
  if (!key) return null;
  const exact = products.filter((p) => productKey(p.name) === key);
  if (exact.length >= 1) return exact[0];
  if (key.length < 6) return null;
  const partial = products.filter((p) => {
    const pk = productKey(p.name);
    return pk.length >= 6 && (pk.includes(key) || key.includes(pk));
  });
  return partial.length === 1 ? partial[0] : null;
}

/**
 * Belegnummern aus einer Notiz (z. B. „Verkauf RE1061 ACM“ → RE1061, „Kossmann 29879“ → 29879).
 * Dient dem Schutz vor doppelt eingefügten Buchungen.
 */
export function refTokens(note: string | null | undefined): string[] {
  if (!note) return [];
  return note
    .split(/[\s,;·()]+/)
    .map((t) => t.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ""))
    .filter((t) => (/\d/.test(t) && /[A-Za-z]/.test(t) && t.length >= 4) || /^\d{5,}$/.test(t))
    .map((t) => t.toUpperCase());
}

/** Zeilen den Produkten zuordnen und prüfen (Bestand reicht? EK vorhanden? schon gebucht?). */
export function resolveBookings(
  text: string,
  products: BookingProduct[],
  booked: Set<string> = new Set() // „produktId|BELEGNUMMER“ bereits gebuchter Bewegungen
): ParsedBooking[] {
  const running = new Map(products.map((p) => [p.id, p.onHand]));
  return parseBookingText(text).map((row) => {
    const product = matchProduct(row.name, products);
    let error = row.error;
    let isNew = false;
    if (!error && product) {
      const dup = refTokens(row.note).find((t) => booked.has(`${product.id}|${t}`));
      if (dup) error = `Schon gebucht (${dup}) – Zeile löschen, wenn sie doppelt ist.`;
    }
    if (!error && row.qty < 0) {
      if (!product) error = "Produkt nicht im ERP gefunden – Namen wie im Bestand schreiben.";
      else {
        const have = running.get(product.id) ?? 0;
        if (have < -row.qty) error = `Nur ${have} im Lager – Abgang von ${-row.qty} nicht möglich.`;
        else running.set(product.id, have + row.qty);
      }
    }
    if (!error && row.qty > 0) {
      if (!product) {
        isNew = true;
        if (row.unitCostCents === null) error = "Neues Produkt – bitte EK netto je Stück angeben.";
      } else {
        running.set(product.id, (running.get(product.id) ?? 0) + row.qty);
      }
    }
    return { ...row, productId: product?.id ?? null, productName: product?.name ?? null, isNew, error };
  });
}
