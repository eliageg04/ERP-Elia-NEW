// ============================================================
// Buchungsliste: Zeilen wie
//   Flagship Football 2026 Case; -4; ; Verkauf RE1001
//   Museum Baseball Box; +4; 474,79; Einkauf Lieferant X
// werden in Lagerbuchungen übersetzt. Minus = Abgang (Verkauf),
// Plus = Zugang (mit EK netto). Steht in der Notiz „kommt“ (oder
// „unterwegs“/„Vorbestellung“), wird statt eines Zugangs eine
// Vorbestellung beim genannten Großhändler angelegt.
// Trennzeichen: Semikolon, Tab (aus Tabellen kopiert) oder senkrechter Strich.
// Wird im Browser (Vorschau) und auf dem Server (Buchen) genutzt.
// ============================================================

export type BookingProduct = { id: string; name: string; onHand: number };
export type BookingSupplier = { id: string; name: string; aliases: string | null };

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
  /** Ware ist bestellt, aber noch unterwegs → Vorbestellung statt Zugang */
  incoming: boolean;
  supplierId: string | null;
  supplierName: string | null;
  /** Großhändler steht noch nicht im ERP – wird beim Buchen mit diesem Namen angelegt */
  newSupplier: boolean;
  /** Lieferung aus offenen Vorbestellungen ist angekommen → dort abhaken (Positionen + Menge) */
  arrival: Array<{ lineId: string; purchaseOrderId: string; qty: number; ref: string | null }> | null;
  error: string | null;
};

/** Offene Vorbestellungs-Position (für „angekommen“-Zeilen). */
export type OpenOrderLine = {
  lineId: string;
  purchaseOrderId: string;
  supplierId: string;
  ref: string | null; // Rechnungs-/Bestellnummer des Großhändlers, groß geschrieben
  productId: string;
  open: number;
  orderedAt: string; // ISO – ohne Rechnungsnummer werden die ältesten zuerst abgehakt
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
  const out: Array<
    Omit<
      ParsedBooking,
      "productId" | "productName" | "isNew" | "incoming" | "supplierId" | "supplierName" | "newSupplier" | "arrival"
    >
  > = [];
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
/** Teilbuchung einer Rechnung, z. B. „(2 von 3)“ → „2/3“ – darf neben anderen Teilen derselben Rechnung stehen. */
export function partMarker(note: string | null | undefined): string | null {
  const m = note?.match(/\((\d+)\s*(?:von|of|\/)\s*(\d+)\)/i);
  return m ? `${m[1]}/${m[2]}` : null;
}

export function refTokens(note: string | null | undefined): string[] {
  if (!note) return [];
  return note
    .split(/[\s,;·()]+/)
    .map((t) => t.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ""))
    .filter((t) => (/\d/.test(t) && /[A-Za-z]/.test(t) && t.length >= 4) || /^\d{5,}$/.test(t))
    .map((t) => t.toUpperCase());
}

const INCOMING_RE = /\b(kommt|unterwegs|vorbestell\w*|on the way)\b/i;
const ARRIVED_RE = /\b(angekommen|eingetroffen|arrived|abgeholt|mitgebracht|geliefert)\b/i;

// Allgemeine Wörter in Firmennamen, die nichts über den Lieferanten verraten
const STOP = new Set([
  "gmbh", "ltd", "limited", "sas", "srl", "sp", "zoo", "the", "and", "und", "card", "cards", "world", "trading",
  "collectibles", "collectible", "sports", "inc", "llc", "ug", "haftungsbeschrankt", "b2b", "ab", "de", "eu", "shop",
  "store", "by", "co", "einkauf", "kommt", "noch", "unterwegs", "vorbestellung", "rechnung", "von", "bei",
]);
function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/ä/g, "a")
    .replace(/ö/g, "o")
    .replace(/ü/g, "u")
    .replace(/ß/g, "s")
    .replace(/'s\b/g, "s")
    .split(/[^a-z0-9]+/)
    .flatMap((w) => {
      const alpha = w.match(/^([a-z]{3,})\d+$/)?.[1]; // „darizard9“ soll auch „Darizard“ treffen
      return alpha ? [w, alpha] : [w];
    })
    .filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w));
}

/** Großhändler aus der Notiz erkennen (Name oder „auch gebucht als“), nur wenn eindeutig. */
export function matchSupplier<S extends BookingSupplier>(note: string, suppliers: S[]): S | null {
  const noteWords = new Set(words(note));
  let best: S | null = null;
  let bestScore = 0;
  let tie = false;
  for (const s of suppliers) {
    const supplierWords = new Set(words(`${s.name} ${s.aliases ?? ""}`));
    let score = 0;
    for (const w of noteWords) if (supplierWords.has(w)) score++;
    if (score > bestScore) {
      best = s;
      bestScore = score;
      tie = false;
    } else if (score > 0 && score === bestScore) tie = true;
  }
  if (bestScore > 0) return tie ? null : best;
  // Kurze Namen wie „Q's Cards“ haben kein Erkennungswort – dann zählt der ganze Name in der Notiz
  const noteCompact = compact(note);
  const hits = suppliers.filter((s) =>
    [s.name, ...(s.aliases ?? "").split(/[,;]/)].some((n) => {
      const c = compact(n, true);
      return c.length >= 5 && noteCompact.includes(c);
    })
  );
  return hits.length === 1 ? hits[0] : null;
}

const LEGAL = new Set(["gmbh", "ltd", "limited", "sas", "srl", "sp", "z", "o", "zoo", "inc", "llc", "ug", "haftungsbeschrankt", "kg", "ag", "sl", "bv", "co"]);
/** Name ohne Leerzeichen/Satzzeichen (und ohne Rechtsform) – für den Namensvergleich als Ganzes. */
function compact(text: string, dropLegal = false): string {
  const parts = text
    .toLowerCase()
    .replace(/ä/g, "a")
    .replace(/ö/g, "o")
    .replace(/ü/g, "u")
    .replace(/ß/g, "s")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return (dropLegal ? parts.filter((w) => !LEGAL.has(w)) : parts).join("");
}

/** Schlüssel vorhandener Vorbestellungen: „RECHNUNG“ und je Produkt „RECHNUNG|produktId“. */
export function orderRefKeys(
  pos: Array<{ supplierOrderNumber: string | null; lines: Array<{ productId: string }> }>
): Set<string> {
  const keys = new Set<string>();
  for (const po of pos) {
    if (!po.supplierOrderNumber) continue;
    const ref = po.supplierOrderNumber.trim().toUpperCase();
    keys.add(ref);
    for (const l of po.lines) keys.add(`${ref}|${l.productId}`);
  }
  return keys;
}

/** Zeilen den Produkten zuordnen und prüfen (Bestand reicht? EK vorhanden? schon gebucht?). */
export function resolveBookings(
  text: string,
  products: BookingProduct[],
  booked: Set<string> = new Set(), // „produktId|BELEGNUMMER“ bereits gebuchter Bewegungen
  suppliers: BookingSupplier[] = [],
  existingOrderRefs: Set<string> = new Set(), // „RECHNUNG“ und „RECHNUNG|produktId“ vorhandener Vorbestellungen (groß geschrieben)
  openLines: OpenOrderLine[] = [] // offene Vorbestellungs-Positionen (für „angekommen“)
): ParsedBooking[] {
  const running = new Map(products.map((p) => [p.id, p.onHand]));
  const openLeft = new Map(openLines.map((l) => [l.lineId, l.open]));
  const newStock = new Map<string, number>(); // neue Produkte, die weiter oben in derselben Liste zugehen
  return parseBookingText(text).map((row) => {
    const product = matchProduct(row.name, products);
    let error = row.error;
    let isNew = false;
    let arrival: ParsedBooking["arrival"] = null;
    const incoming = row.qty > 0 && INCOMING_RE.test(`${row.raw}`);
    const arrived = row.qty > 0 && !incoming && ARRIVED_RE.test(`${row.raw}`);
    const supplier = incoming || arrived ? matchSupplier(row.note, suppliers) : null;
    const ref = refTokens(row.note)[0] ?? null;
    // Unbekannter Großhändler in einer „kommt“-Zeile: wird beim Buchen angelegt
    const newSupplierName = incoming && !supplier ? supplierNameFromNote(row.note) : null;
    if (!error && incoming) {
      if (!supplier && !newSupplierName)
        error = "Großhändler in der Notiz nennen, z. B. „kommt · Lieferant X R-55“.";
      else if (row.unitCostCents === null) error = "Bitte den EK netto je Stück angeben.";
      // Gleiche Rechnung, anderes Produkt: wird der Vorbestellung hinzugefügt (Nachtrag)
      else if (ref && product && existingOrderRefs.has(`${ref}|${product.id}`))
        error = `Vorbestellung ${ref} mit diesem Produkt gibt es schon – Zeile löschen, wenn sie doppelt ist.`;
    }
    if (!error && arrived) {
      if (!product) error = "Produkt nicht im ERP gefunden – Namen wie im Bestand schreiben.";
      else if (!supplier) error = "Großhändler in der Notiz nennen, z. B. „angekommen · Lieferant X R-55“.";
      else {
        // Ohne Rechnungsnummer: die ältesten offenen Vorbestellungen dieses Großhändlers zuerst
        const candidates = openLines
          .filter((l) => l.supplierId === supplier.id && l.productId === product.id && (!ref || l.ref === ref))
          .sort((a, b) => a.orderedAt.localeCompare(b.orderedAt));
        const available = candidates.reduce((a, l) => a + (openLeft.get(l.lineId) ?? 0), 0);
        if (available < row.qty) {
          error =
            available === 0
              ? `Keine offene Vorbestellung${ref ? ` ${ref}` : ""} von ${supplier.name} für dieses Produkt.`
              : `Bei ${supplier.name}${ref ? ` (${ref})` : ""} sind nur noch ${available} offen.`;
        } else {
          let rest = row.qty;
          arrival = [];
          for (const l of candidates) {
            const take = Math.min(rest, openLeft.get(l.lineId) ?? 0);
            if (take <= 0) continue;
            arrival.push({ lineId: l.lineId, purchaseOrderId: l.purchaseOrderId, qty: take, ref: l.ref });
            openLeft.set(l.lineId, (openLeft.get(l.lineId) ?? 0) - take);
            rest -= take;
            if (rest === 0) break;
          }
          running.set(product.id, (running.get(product.id) ?? 0) + row.qty);
        }
      }
    }
    if (!error && product && !arrived) {
      const part = partMarker(row.note);
      const dup = refTokens(row.note).find((t) => booked.has(part ? `${product.id}|${t}|${part}` : `${product.id}|${t}`));
      if (dup) error = `Schon gebucht (${dup}) – Zeile löschen, wenn sie doppelt ist.`;
    }
    if (!error && row.qty > 0 && !incoming && !arrived && ref && product && existingOrderRefs.has(`${ref}|${product.id}`)) {
      error = `Zu ${ref} gibt es eine Vorbestellung – „angekommen“ statt „Einkauf“ schreiben, dann wird sie abgehakt.`;
    }
    if (!error && row.qty < 0) {
      if (!product) {
        const have = newStock.get(productKey(row.name)) ?? 0;
        if (have <= 0) error = "Produkt nicht im ERP gefunden – Namen wie im Bestand schreiben.";
        else if (have < -row.qty) error = `Nur ${have} im Lager – Abgang von ${-row.qty} nicht möglich.`;
        else newStock.set(productKey(row.name), have + row.qty);
      } else {
        const have = running.get(product.id) ?? 0;
        if (have < -row.qty) error = `Nur ${have} im Lager – Abgang von ${-row.qty} nicht möglich.`;
        else running.set(product.id, have + row.qty);
      }
    }
    if (!error && row.qty > 0 && !arrived) {
      if (!product) {
        isNew = true;
        if (row.unitCostCents === null) error = "Neues Produkt – bitte EK netto je Stück angeben.";
        else if (!incoming) newStock.set(productKey(row.name), (newStock.get(productKey(row.name)) ?? 0) + row.qty);
      } else if (!incoming) {
        running.set(product.id, (running.get(product.id) ?? 0) + row.qty);
      }
    }
    return {
      ...row,
      productId: product?.id ?? null,
      productName: product?.name ?? null,
      isNew,
      incoming,
      supplierId: supplier?.id ?? null,
      supplierName: supplier?.name ?? newSupplierName,
      newSupplier: !supplier && !!newSupplierName,
      arrival,
      error,
    };
  });
}

/** Großhändler-Name aus „kommt · Name R-55 (Zusatz)“ – ohne Stichwort, Rechnungsnummer und Klammern. */
export function supplierNameFromNote(note: string): string | null {
  const refs = new Set(refTokens(note));
  const name = note
    .replace(/\([^)]*\)/g, " ")
    .replace(/\b(kommt|noch|unterwegs|vorbestellt|vorbestellung|on the way|von|bei)\b/gi, " ")
    .split(/[\s·:]+/)
    .map((w) => w.trim())
    .filter((w) => w && !refs.has(w.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "").toUpperCase()) && !/^[\d.,/-]+$/.test(w))
    .join(" ")
    .replace(/^[-–,;]+|[-–,;]+$/g, "")
    .trim();
  return (name.match(/[A-Za-zÄÖÜäöüß]/g)?.length ?? 0) >= 3 ? name : null;
}

/**
 * Produkt zu einer freien Bezeichnung raten (z. B. Rechnungs- oder Zolltext):
 * Wörter des Produktnamens müssen weitgehend vorkommen, Case/Box muss passen,
 * und der beste Treffer muss eindeutig sein.
 */
export function guessProduct<P extends { name: string }>(text: string, products: P[]): P | null {
  const exact = matchProduct(text, products);
  if (exact) return exact;
  const textWords = new Set(words(text));
  const isBox = textWords.has("box") || textWords.has("boxen") || textWords.has("boxes");
  const isCase = textWords.has("case") || textWords.has("cases");
  let best: P | null = null;
  let bestScore = 0;
  let tie = false;
  for (const p of products) {
    const pw = words(p.name);
    if (pw.length === 0) continue;
    if (isBox && !isCase && pw.includes("case")) continue;
    if (isCase && !isBox && pw.includes("box")) continue;
    const shared = pw.filter((w) => textWords.has(w)).length;
    const score = shared / pw.length + shared / 100; // bei Gleichstand gewinnt mehr Übereinstimmung
    if (shared / pw.length < 0.75) continue;
    if (score > bestScore + 1e-9) {
      best = p;
      bestScore = score;
      tie = false;
    } else if (Math.abs(score - bestScore) < 1e-9) tie = true;
  }
  return best && !tie ? best : null;
}
