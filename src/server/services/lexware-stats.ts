import { db } from "../db";
import { nextNumber } from "../numbering";
import {
  contactDisplayName,
  getLexwareConfig,
  listCustomerContacts,
  listVouchers,
  type VoucherListEntry,
} from "./lexware";

// ============================================================
// Umsätze aus Lexware: Einkauf je Großhändler und Umsatz je Kunde
// im laufenden Jahr. Läuft automatisch (alle 6 Stunden) über die
// Belegliste – kein Abruf einzelner Rechnungen nötig.
// Netto: Bei deutschen Kontakten wird 19 % USt herausgerechnet,
// sonst ist der Betrag bereits netto (EU/Export steuerfrei).
// ============================================================

const SETTING_STATS_AT = "lexwareStatsAt";
const STATS_INTERVAL_MS = 6 * 60 * 60 * 1000;
const SAMMEL = "Sammellieferant (Kleinlieferanten)";

/** Belege, die keine Ware sind (Versand, Zoll, Steuer, Software …). */
const EXCLUDE_KEYS = ["unitedparcel", "ups", "eigenbeleg", "autohaus", "zoll24", "finanzamt", "apple", "mediamarkt", "haufe", "eliagegner", "jumingo", "dhl", "telekom", "vodafone", "amazon", "google", "adobe", "karlpartner"];

export function nameKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/ä/g, "a")
    .replace(/ö/g, "o")
    .replace(/ü/g, "u")
    .replace(/ß/g, "s")
    .replace(/[^a-z0-9]/g, "");
}

function excluded(name: string) {
  const k = nameKey(name);
  return EXCLUDE_KEYS.some((p) => k === p || k.startsWith(p));
}

const net = (gross: number, country: string | null | undefined) => (country === "DE" ? gross / 1.19 : gross);

let running: Promise<void> | null = null;

/** Startet die Auswertung, wenn die letzte länger als 6 Stunden her ist. */
export async function maybeRefreshLexwareStats(force = false) {
  if (running) return running;
  const row = await db.setting.findUnique({ where: { key: SETTING_STATS_AT } });
  const last = row ? new Date(JSON.parse(row.value) as string).getTime() : 0;
  if (!force && Date.now() - last < STATS_INTERVAL_MS) return;
  running = refreshLexwareStats().finally(() => {
    running = null;
  });
  return running;
}

export async function refreshLexwareStats() {
  const cfg = await getLexwareConfig();
  if (!cfg) return;
  const year = new Date().getFullYear();
  const from = `${year}-01-01`;

  // ---------- Großhändler ----------
  const purchases = [
    ...(await listVouchers(cfg, { voucherType: "purchaseinvoice", voucherStatus: "open,paid,paidoff,transferred,sepadebit", voucherDateFrom: from })),
    ...(await listVouchers(cfg, { voucherType: "purchasecreditnote", voucherStatus: "open,paid,paidoff,transferred,sepadebit", voucherDateFrom: from })).map(
      (v) => ({ ...v, totalAmount: -(v.totalAmount ?? 0) })
    ),
  ];
  const suppliers = await db.supplier.findMany();
  const byKey = new Map<string, (typeof suppliers)[number]>();
  for (const s of suppliers) {
    byKey.set(nameKey(s.name), s);
    for (const alias of (s.aliases ?? "").split(/\n|,/)) {
      const k = nameKey(alias);
      if (k) byKey.set(k, s);
    }
  }
  const sammel = suppliers.find((s) => s.name === SAMMEL) ?? null;
  const supplierAgg = new Map<string, { gross: number; count: number }>();
  const seen = new Set<string>();
  for (const v of purchases) {
    const name = v.contactName ?? "";
    if (!name || excluded(name)) continue;
    const dedupe = `${nameKey(name)}|${(v.voucherNumber ?? "").trim()}|${(v.totalAmount ?? 0).toFixed(2)}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    const supplier = byKey.get(nameKey(name)) ?? sammel;
    if (!supplier) continue;
    const agg = supplierAgg.get(supplier.id) ?? { gross: 0, count: 0 };
    agg.gross += v.totalAmount ?? 0;
    agg.count += 1;
    supplierAgg.set(supplier.id, agg);
  }
  for (const s of suppliers) {
    const agg = supplierAgg.get(s.id) ?? { gross: 0, count: 0 };
    await db.supplier.update({
      where: { id: s.id },
      data: { legacyVolumeCents: Math.round(net(agg.gross, s.country) * 100), invoiceCount: agg.count },
    });
  }

  // ---------- Kunden ----------
  const contacts = await listCustomerContacts(cfg);
  const customers = await db.customer.findMany();
  const custByContact = new Map(customers.filter((c) => c.lexwareContactId).map((c) => [c.lexwareContactId!, c]));
  const custByKey = new Map(customers.map((c) => [nameKey(c.name), c]));
  const contactCountry = new Map<string, string | undefined>();
  for (const contact of contacts) {
    if (contact.archived) continue;
    const name = contactDisplayName(contact);
    if (!name || excluded(name)) continue;
    const billing = contact.addresses?.billing?.[0];
    contactCountry.set(contact.id, billing?.countryCode);
    if (custByContact.has(contact.id)) continue;
    const existing = custByKey.get(nameKey(name));
    if (existing && !existing.lexwareContactId) {
      const linked = await db.customer.update({ where: { id: existing.id }, data: { lexwareContactId: contact.id } });
      custByContact.set(contact.id, linked);
      continue;
    }
    // Neuer Kunde aus Lexware
    const created = await db.customer.create({
      data: {
        code: await nextNumber("KND"),
        name,
        email: Object.values(contact.emailAddresses ?? {}).flat().find(Boolean) ?? null,
        phone: Object.values(contact.phoneNumbers ?? {}).flat().find(Boolean) ?? null,
        billingStreet: billing?.street ?? null,
        billingZip: billing?.zip ?? null,
        billingCity: billing?.city ?? null,
        billingCountry: billing?.countryCode ?? undefined,
        shippingStreet: billing?.street ?? null,
        shippingZip: billing?.zip ?? null,
        shippingCity: billing?.city ?? null,
        shippingCountry: billing?.countryCode ?? undefined,
        lexwareContactId: contact.id,
      },
    });
    custByContact.set(contact.id, created);
  }

  const sales: VoucherListEntry[] = [
    ...(await listVouchers(cfg, { voucherType: "invoice", voucherStatus: "open,paid,paidoff", voucherDateFrom: from })),
    ...(await listVouchers(cfg, { voucherType: "creditnote", voucherStatus: "open,paid,paidoff", voucherDateFrom: from })).map(
      (v) => ({ ...v, totalAmount: -(v.totalAmount ?? 0) })
    ),
  ];
  const custAgg = new Map<string, { gross: number; count: number; last: string | null; country: string | undefined }>();
  for (const v of sales) {
    const customer =
      (v.contactId ? custByContact.get(v.contactId) : undefined) ?? (v.contactName ? custByKey.get(nameKey(v.contactName)) : undefined);
    if (!customer) continue;
    const agg = custAgg.get(customer.id) ?? {
      gross: 0,
      count: 0,
      last: null,
      country: (v.contactId ? contactCountry.get(v.contactId) : undefined) ?? customer.billingCountry ?? undefined,
    };
    agg.gross += v.totalAmount ?? 0;
    if ((v.totalAmount ?? 0) > 0) agg.count += 1;
    if (v.voucherDate && (!agg.last || v.voucherDate > agg.last)) agg.last = v.voucherDate;
    custAgg.set(customer.id, agg);
  }
  for (const c of await db.customer.findMany({ select: { id: true } })) {
    const agg = custAgg.get(c.id);
    await db.customer.update({
      where: { id: c.id },
      data: {
        revenueCents: agg ? Math.round(net(agg.gross, agg.country) * 100) : 0,
        invoiceCount: agg?.count ?? 0,
        lastInvoiceAt: agg?.last ? new Date(`${agg.last.slice(0, 10)}T12:00:00Z`) : null,
      },
    });
  }

  await db.setting.upsert({
    where: { key: SETTING_STATS_AT },
    create: { key: SETTING_STATS_AT, value: JSON.stringify(new Date().toISOString()) },
    update: { value: JSON.stringify(new Date().toISOString()) },
  });
}
