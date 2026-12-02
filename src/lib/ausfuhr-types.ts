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
};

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
};

export type Antwort<T> = { ok: true; daten: T } | { ok: false; fehler: string };
