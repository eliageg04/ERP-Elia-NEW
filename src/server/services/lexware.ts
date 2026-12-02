import { db } from "../db";
import { AppError } from "../errors";

// ============================================================
// Lexware-Office-Anbindung (offizielle Public API).
// Lesender Zugriff für den Lexware-Autopiloten (Rechnungen,
// Belege, Beleg-PDFs) und Beleg-Upload (ERP → Lexware).
// API-Schlüssel: Einstellungen → Integrationen → Lexware.
// ============================================================

const DEFAULT_BASE_URL = "https://api.lexware.io/v1";

type LexwareConfig = { apiKey: string; baseUrl: string };

export async function getLexwareConfig(): Promise<LexwareConfig | null> {
  const cfg = await db.integrationConfig.findUnique({ where: { provider: "LEXWARE" } });
  if (!cfg?.enabled || !cfg.config) return null;
  try {
    const parsed = JSON.parse(cfg.config) as { apiKey?: string; baseUrl?: string };
    if (!parsed.apiKey) return null;
    const baseUrl = parsed.baseUrl || process.env.LEXWARE_BASE_URL || DEFAULT_BASE_URL;
    return { apiKey: parsed.apiKey, baseUrl: baseUrl.replace(/\/$/, "") };
  } catch {
    return null;
  }
}

/** Schlüssel ausprobieren (vor dem Speichern). Gibt den Firmennamen aus Lexware zurück. */
export async function testLexwareKey(apiKey: string): Promise<string> {
  const baseUrl = (process.env.LEXWARE_BASE_URL || DEFAULT_BASE_URL).replace(/\/$/, "");
  const profile = await lexGet<{ companyName?: string }>({ apiKey, baseUrl }, "/profile");
  return profile.companyName ?? "Lexware";
}

// Lexware erlaubt 2 Anfragen pro Sekunde
let lastCallAt = 0;
async function throttle() {
  const wait = lastCallAt + 550 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCallAt = Date.now();
}

async function lexFetch(cfg: LexwareConfig, path: string, accept: string, jsonBody?: unknown): Promise<Response> {
  for (let attempt = 0; attempt < 4; attempt++) {
    await throttle();
    let res: Response;
    try {
      res = await fetch(cfg.baseUrl + path, {
        method: jsonBody === undefined ? "GET" : "POST",
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
          Accept: accept,
          ...(jsonBody === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: jsonBody === undefined ? undefined : JSON.stringify(jsonBody),
      });
    } catch {
      throw new AppError("Lexware ist nicht erreichbar – bitte später erneut versuchen.");
    }
    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, 1100));
      continue;
    }
    if (res.status === 401) throw new AppError("Lexware: API-Schlüssel ungültig oder abgelaufen (401). Bitte in den Einstellungen prüfen.");
    if (res.status === 403) throw new AppError("Lexware: Zugriff verweigert (403) – der API-Schlüssel hat nicht die nötigen Berechtigungen.");
    if (!res.ok) {
      // Bei Schreibzugriffen die Begründung von Lexware mitgeben (z. B. fehlendes Pflichtfeld)
      const detail = jsonBody === undefined ? "" : ` ${(await res.text().catch(() => "")).slice(0, 300)}`;
      throw new AppError(`Lexware-API-Fehler (HTTP ${res.status}) bei ${path.split("?")[0]}.${detail}`);
    }
    return res;
  }
  throw new AppError("Lexware: Anfragelimit erreicht – der nächste Abgleich holt den Rest.");
}

async function lexGet<T>(cfg: LexwareConfig, path: string): Promise<T> {
  const res = await lexFetch(cfg, path, "application/json");
  return (await res.json()) as T;
}

export type VoucherListEntry = {
  id: string;
  voucherType: string;
  voucherStatus: string;
  voucherNumber?: string;
  voucherDate?: string;
  contactId?: string | null;
  contactName?: string | null;
  totalAmount?: number;
};

/** Alle Belege eines Typs ab einem Datum (seitenweise). */
export async function listVouchers(
  cfg: LexwareConfig,
  params: { voucherType: string; voucherStatus: string; voucherDateFrom: string }
): Promise<VoucherListEntry[]> {
  const out: VoucherListEntry[] = [];
  for (let page = 0; page < 40; page++) {
    const q = new URLSearchParams({
      voucherType: params.voucherType,
      voucherStatus: params.voucherStatus,
      voucherDateFrom: params.voucherDateFrom,
      size: "250",
      page: String(page),
      sort: "voucherDate,ASC",
    });
    const data = await lexGet<{ content?: VoucherListEntry[]; last?: boolean; totalPages?: number }>(
      cfg,
      `/voucherlist?${q.toString()}`
    );
    const content = Array.isArray(data.content) ? data.content : [];
    out.push(...content.filter((v) => v?.id));
    if (data.last !== false || content.length === 0) break;
  }
  return out;
}

/** Verkaufsrechnung über die Rechnungsnummer suchen (z. B. aus einer Ausfuhranmeldung). */
export async function findSalesInvoicesByNumber(cfg: LexwareConfig, voucherNumber: string): Promise<VoucherListEntry[]> {
  const q = new URLSearchParams({
    voucherType: "invoice",
    voucherStatus: "open,paid,paidoff",
    voucherNumber,
    size: "25",
    page: "0",
  });
  const data = await lexGet<{ content?: VoucherListEntry[] }>(cfg, `/voucherlist?${q.toString()}`);
  return (Array.isArray(data.content) ? data.content : []).filter((v) => v?.id);
}

export type LexwareContact = {
  id: string;
  roles?: { customer?: { number?: number }; vendor?: { number?: number } };
  company?: { name?: string };
  person?: { firstName?: string; lastName?: string };
  addresses?: { billing?: Array<{ street?: string; zip?: string; city?: string; countryCode?: string }> };
  emailAddresses?: Record<string, string[] | undefined>;
  phoneNumbers?: Record<string, string[] | undefined>;
  archived?: boolean;
};

/** Anzeigename wie in Lexware: Firmenname oder „Vorname Nachname“. */
export function contactDisplayName(c: LexwareContact): string {
  const raw = c.company?.name || `${c.person?.firstName ?? ""} ${c.person?.lastName ?? ""}`;
  return raw.replace(/\s+/g, " ").trim();
}

/** Alle Kontakte mit Kundenrolle (seitenweise). */
export async function listCustomerContacts(cfg: LexwareConfig): Promise<LexwareContact[]> {
  const out: LexwareContact[] = [];
  for (let page = 0; page < 40; page++) {
    const data = await lexGet<{ content?: LexwareContact[]; last?: boolean }>(
      cfg,
      `/contacts?customer=true&size=250&page=${page}`
    );
    const content = Array.isArray(data.content) ? data.content : [];
    out.push(...content.filter((c) => c?.id));
    if (data.last !== false || content.length === 0) break;
  }
  return out;
}

export type LexwareInvoice = {
  id: string;
  voucherNumber?: string;
  voucherDate?: string;
  voucherStatus?: string;
  address?: { name?: string };
  lineItems?: Array<{
    type?: string;
    name?: string;
    quantity?: number;
    unitName?: string;
    unitPrice?: { netAmount?: number };
  }>;
};

export function getInvoice(cfg: LexwareConfig, id: string) {
  return lexGet<LexwareInvoice>(cfg, `/invoices/${encodeURIComponent(id)}`);
}

export type LexwareVoucher = {
  id: string;
  voucherNumber?: string;
  voucherDate?: string;
  voucherStatus?: string;
  contactName?: string;
  totalGrossAmount?: number;
  voucherItems?: Array<{ categoryId?: string }>;
  files?: string[];
};

export function getVoucher(cfg: LexwareConfig, id: string) {
  return lexGet<LexwareVoucher>(cfg, `/vouchers/${encodeURIComponent(id)}`);
}

/** Beleg-Datei (PDF oder Bild) als Buffer samt Dateityp. */
export async function getFile(cfg: LexwareConfig, fileId: string): Promise<{ data: Buffer; mediaType: string }> {
  const res = await lexFetch(cfg, `/files/${encodeURIComponent(fileId)}`, "*/*");
  const mediaType = (res.headers.get("content-type") ?? "application/pdf").split(";")[0].trim();
  return { data: Buffer.from(await res.arrayBuffer()), mediaType };
}

/**
 * Beleg-PDF in die Lexware-Belegübersicht hochladen (Richtung ERP → Lexware).
 * Rückgabe: Lexware-Datei-ID oder Fehlertext (nicht werfend – der Upload ins
 * ERP darf nicht daran scheitern, dass Lexware gerade nicht erreichbar ist).
 */
export async function uploadVoucherToLexware(
  pdf: Buffer,
  filename: string
): Promise<{ ok: true; fileId: string } | { ok: false; error: string }> {
  const cfg = await getLexwareConfig();
  if (!cfg) return { ok: false, error: "Lexware nicht konfiguriert" };
  try {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(pdf)], { type: "application/pdf" }), filename);
    form.append("type", "voucher");
    const res = await fetch(cfg.baseUrl + "/files", {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
      body: form,
    });
    if (!res.ok) return { ok: false, error: `Lexware-Upload fehlgeschlagen (HTTP ${res.status})` };
    const data = (await res.json()) as { id?: string };
    if (!data.id) return { ok: false, error: "Lexware-Upload: keine Datei-ID erhalten" };
    return { ok: true, fileId: data.id };
  } catch {
    return { ok: false, error: "Lexware nicht erreichbar" };
  }
}

// ---------- Schreibzugriffe für die Ausfuhr-Automatik ----------

export type LexwareAddress = {
  contactId?: string;
  name?: string;
  supplement?: string;
  street?: string;
  zip?: string;
  city?: string;
  countryCode?: string;
};

export type LexwareInvoiceDetail = LexwareInvoice & {
  address?: LexwareAddress;
  totalPrice?: { totalNetAmount?: number; totalGrossAmount?: number };
};

export type NewInvoiceLine = { name: string; quantity: number; unitName: string; netAmount: number };

/** Abgeschlossene Ausfuhr-Rechnung (steuerfrei, Drittland) anlegen. Rückgabe: Lexware-ID. */
export async function createExportInvoice(
  cfg: LexwareConfig,
  params: { contactId: string; date: Date; lines: NewInvoiceLine[] }
): Promise<string> {
  const d = params.date;
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const off = -d.getTimezoneOffset();
  const zone = `${off < 0 ? "-" : "+"}${String(Math.floor(Math.abs(off) / 60)).padStart(2, "0")}:${String(Math.abs(off) % 60).padStart(2, "0")}`;
  const body = {
    address: { contactId: params.contactId },
    voucherDate: `${day}T00:00:00.000${zone}`,
    title: "Rechnung",
    introduction: "Unsere Lieferungen/Leistungen stellen wir Ihnen wie folgt in Rechnung.",
    remark: "Vielen Dank für die gute Zusammenarbeit.",
    lineItems: params.lines.map((l) => ({
      type: "custom",
      name: l.name,
      quantity: l.quantity,
      unitName: l.unitName,
      unitPrice: { currency: "EUR", netAmount: l.netAmount, taxRatePercentage: 0 },
    })),
    totalPrice: { currency: "EUR" },
    taxConditions: { taxType: "thirdPartyCountryDelivery", taxTypeNote: "Steuerfreie Ausfuhrlieferung" },
    paymentConditions: { paymentTermLabel: "Payment right away", paymentTermDuration: 30 },
    shippingConditions: { shippingType: "none" },
  };
  const res = await lexFetch(cfg, "/invoices?finalize=true", "application/json", body);
  const data = (await res.json()) as { id?: string };
  if (!data.id) throw new AppError("Lexware hat die Rechnung angelegt, aber keine ID zurückgegeben – bitte in Lexware prüfen.");
  return data.id;
}

export function getInvoiceDetail(cfg: LexwareConfig, id: string) {
  return lexGet<LexwareInvoiceDetail>(cfg, `/invoices/${encodeURIComponent(id)}`);
}

/** PDF einer abgeschlossenen Rechnung. */
export async function getInvoicePdf(cfg: LexwareConfig, id: string): Promise<Buffer> {
  const doc = await lexGet<{ documentFileId?: string }>(cfg, `/invoices/${encodeURIComponent(id)}/document`);
  if (!doc.documentFileId) throw new AppError("Lexware hat kein Rechnungs-PDF geliefert.");
  const res = await lexFetch(cfg, `/files/${encodeURIComponent(doc.documentFileId)}`, "application/pdf");
  return Buffer.from(await res.arrayBuffer());
}

/** Rechnungen eines Kontakts ab einem Datum (für die Doppelt-Prüfung). */
export async function listInvoicesForContact(
  cfg: LexwareConfig,
  contactId: string,
  voucherDateFrom: string
): Promise<VoucherListEntry[]> {
  const q = new URLSearchParams({
    voucherType: "invoice",
    voucherStatus: "open,paid,paidoff",
    contactId,
    voucherDateFrom,
    size: "25",
    page: "0",
    sort: "voucherDate,DESC",
  });
  const data = await lexGet<{ content?: VoucherListEntry[] }>(cfg, `/voucherlist?${q.toString()}`);
  return (Array.isArray(data.content) ? data.content : []).filter((v) => v?.id);
}
