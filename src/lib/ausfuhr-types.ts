// Gemeinsame Typen der Ausfuhr-Automatik (Server + Client).

export type AusfuhrPosition = {
  name: string;
  menge: number;
  einheit: string;
  /** Dollar je Einheit laut Ansage (null, wenn in Euro angesagt) */
  usdPreis: number | null;
  /** Euro je Einheit für die Rechnung */
  eurPreis: number;
  /** Netto-Gewicht je Einheit in kg */
  kgJeEinheit: number;
  /** ERP-Produkt, aus dem Lager ausgebucht wird; null = nicht aus dem Lager (Durchläufer) */
  productId?: string | null;
};

export type LagerOption = { id: string; name: string; onHand: number };

export type AusfuhrEntwurf = {
  /** Lexware-Kontakt; null = nicht eindeutig erkannt */
  contactId: string | null;
  kundeText: string;
  positionen: AusfuhrPosition[];
  bruttoKg: number;
  packstuecke: number;
  /** Ordnername unter dem AGV-Ordner */
  agvOrdner: string;
  /** Zusätzlich eine Handelsrechnung in Dollar erzeugen */
  usdHandelsrechnung: boolean;
  /** Hinweise der Erkennung (Annahmen, Unsicherheiten, mögliche Dopplung) */
  hinweise: string[];
};

export type KontaktOption = { id: string; name: string; ort: string };

export type AusfuhrVorschau = {
  entwuerfe: AusfuhrEntwurf[];
  kontakte: KontaktOption[];
  ordner: string[];
  kurs: number;
  /** Produkte mit Bestand – Auswahl „aus dem Lager“ */
  lager: LagerOption[];
};

export type AusfuhrJob = {
  id: string;
  erstelltAm: string;
  status: "ERSTELLT" | "GESENDET";
  rechnungsNr: string;
  lexwareId: string;
  kunde: string;
  summeEur: number;
  /** Wo die Dokumente abgelegt wurden */
  ablage: string;
  /** Hinweis, falls die Ablage im AGV-Ordner nicht geklappt hat */
  ablageHinweis: string | null;
  dateien: string[];
  gesendetAm: string | null;
  /** Was im ERP-Lager ausgebucht wurde (oder warum nicht) */
  lager?: string | null;
};

export type Antwort<T> = { ok: true; daten: T } | { ok: false; fehler: string };
