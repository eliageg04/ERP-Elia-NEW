import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod/v4";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { db } from "../db";
import { AppError } from "../errors";

// ============================================================
// KI-Rechnungserkennung: liest eine Rechnungs-PDF mit Claude
// aus und liefert strukturierte Positionsdaten (Lieferant,
// Rechnungsnummer, Artikel, Mengen, Preise). Erfordert einen
// Anthropic-API-Schlüssel (Einstellungen → Integrationen oder
// Umgebungsvariable ANTHROPIC_API_KEY).
// ============================================================

const InvoiceSchema = z.object({
  supplierName: z.string().nullable().describe("Name des Lieferanten/Rechnungsstellers"),
  invoiceNumber: z.string().nullable().describe("Rechnungsnummer"),
  invoiceDate: z.string().nullable().describe("Rechnungsdatum im Format JJJJ-MM-TT"),
  currency: z.string().nullable().describe("Währung als ISO-Code, z.B. EUR, USD, GBP"),
  items: z
    .array(
      z.object({
        description: z.string().describe("Artikelbezeichnung wie auf der Rechnung"),
        sku: z.string().nullable().describe("Artikelnummer des Lieferanten, falls angegeben"),
        quantity: z.number().describe("Menge"),
        unit: z.string().nullable().describe("Einheit wie angegeben, z.B. Stück, Display, Case"),
        unitPrice: z
          .number()
          .nullable()
          .describe("Einzelpreis NETTO ohne Umsatzsteuer. Zeigt die Rechnung nur Bruttopreise, auf netto umrechnen."),
        totalPrice: z.number().nullable().describe("Zeilensumme"),
      })
    )
    .describe("Alle Artikelpositionen der Rechnung (keine Versand-/Gebührenzeilen)"),
  shippingCost: z.number().nullable().describe("Versandkosten, falls ausgewiesen"),
  taxAmount: z.number().nullable().describe("Steuerbetrag gesamt (MwSt/USt)"),
  totalGross: z.number().nullable().describe("Rechnungsbetrag brutto gesamt"),
});

export type ExtractedInvoice = z.infer<typeof InvoiceSchema>;

/** API-Schlüssel: Integrations-Einstellung hat Vorrang, sonst Umgebungsvariable. */
export async function getAiApiKey(): Promise<string | null> {
  const cfg = await db.integrationConfig.findUnique({ where: { provider: "AI" } });
  if (cfg?.enabled && cfg.config) {
    try {
      const parsed = JSON.parse(cfg.config) as { apiKey?: string };
      if (parsed.apiKey) return parsed.apiKey;
    } catch {
      // ignorieren, Fallback auf Env
    }
  }
  return process.env.ANTHROPIC_API_KEY ?? null;
}

/**
 * Beleg (PDF oder Bild) mit Claude lesen und als strukturierte Daten nach
 * `schema` zurückgeben. Wird für Rechnungen und Ausfuhranmeldungen genutzt.
 */
export async function readDocumentWithClaude<S extends z.ZodType>(
  file: Buffer,
  mediaType: string,
  schema: S,
  instruction: string
): Promise<z.infer<S>> {
  const apiKey = await getAiApiKey();
  if (!apiKey) {
    throw new AppError(
      "Für die Belegerkennung wird ein Anthropic-API-Schlüssel benötigt. " +
        "Bitte unter Einstellungen → Integrationen → KI-Rechnungserkennung hinterlegen (console.anthropic.com)."
    );
  }
  const client = new Anthropic({ apiKey, timeout: 55_000, maxRetries: 1 });

  const imageTypes = ["image/jpeg", "image/png", "image/gif", "image/webp"] as const;
  const imageType = imageTypes.find((t) => t === mediaType);
  const source: Anthropic.Beta.BetaContentBlockParam = imageType
    ? { type: "image", source: { type: "base64", media_type: imageType, data: file.toString("base64") } }
    : { type: "document", source: { type: "base64", media_type: "application/pdf", data: file.toString("base64") } };

  let response;
  try {
    response = await client.beta.messages.parse({
      model: "claude-opus-5-5",
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { format: betaZodOutputFormat(schema) },
      messages: [{ role: "user", content: [source, { type: "text", text: instruction }] }],
    });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) {
      throw new AppError("KI-Belegerkennung: Der Anthropic-API-Schlüssel ist ungültig.");
    }
    if (err instanceof Anthropic.RateLimitError) {
      throw new AppError("KI-Belegerkennung: Anfragelimit erreicht – bitte kurz warten und erneut versuchen.");
    }
    if (err instanceof Anthropic.APIError) {
      throw new AppError(`KI-Belegerkennung fehlgeschlagen (${err.status ?? "API-Fehler"}).`);
    }
    throw new AppError("KI-Belegerkennung: Zeitüberschreitung oder Netzwerkfehler – bitte erneut versuchen.");
  }

  if (response.stop_reason === "refusal" || !response.parsed_output) {
    throw new AppError("Der Beleg konnte nicht ausgelesen werden (unleserlich oder unbekanntes Format).");
  }
  return response.parsed_output as z.infer<S>;
}

export function extractInvoiceFromPdf(pdf: Buffer, mediaType = "application/pdf"): Promise<ExtractedInvoice> {
  return readDocumentWithClaude(
    pdf,
    mediaType,
    InvoiceSchema,
    "Extrahiere die Daten dieser Lieferantenrechnung. " +
      "Übernimm Artikelbezeichnungen exakt wie gedruckt. " +
      "Versand-, Zoll- und Gebührenzeilen gehören NICHT in items, " +
      "sondern in shippingCost bzw. bleiben unberücksichtigt. " +
      "Einzelpreise immer netto (ohne Umsatzsteuer). " +
      "Beträge als Dezimalzahlen in der Rechnungswährung. " +
      "Nicht erkennbare Felder auf null setzen – nichts erfinden."
  );
}

/**
 * Freien Text (z. B. eine diktierte Anweisung) mit Claude in strukturierte
 * Daten nach `schema` übersetzen. Gleiche Fehlerbehandlung wie beim Beleg-Lesen.
 */
export async function understandTextWithClaude<S extends z.ZodType>(
  schema: S,
  instruction: string,
  text: string
): Promise<z.infer<S>> {
  const apiKey = await getAiApiKey();
  if (!apiKey) {
    throw new AppError(
      "Für die Spracheingabe wird ein Anthropic-API-Schlüssel benötigt. " +
        "Bitte unter Einstellungen → Integrationen → KI-Rechnungserkennung hinterlegen (console.anthropic.com)."
    );
  }
  const client = new Anthropic({ apiKey, timeout: 55_000, maxRetries: 1 });
  let response;
  try {
    response = await client.beta.messages.parse({
      model: "claude-opus-5-5",
      max_tokens: 8000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { format: betaZodOutputFormat(schema) },
      system: instruction,
      messages: [{ role: "user", content: [{ type: "text", text }] }],
    });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) throw new AppError("KI: Der Anthropic-API-Schlüssel ist ungültig.");
    if (err instanceof Anthropic.RateLimitError) throw new AppError("KI: Anfragelimit erreicht – bitte kurz warten und erneut versuchen.");
    if (err instanceof Anthropic.APIError) throw new AppError(`KI-Anfrage fehlgeschlagen (${err.status ?? "API-Fehler"}).`);
    throw new AppError("KI: Zeitüberschreitung oder Netzwerkfehler – bitte erneut versuchen.");
  }
  if (response.stop_reason === "refusal" || !response.parsed_output) {
    throw new AppError("Die Anweisung konnte nicht verstanden werden – bitte anders formulieren.");
  }
  return response.parsed_output as z.infer<S>;
}
