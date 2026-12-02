import { describe, expect, it } from "vitest";
import { datumDe, emlBauen, landName, plzOrt, usdZuEur } from "@/server/services/ausfuhr-regeln";

const KURS = 1.090464;

describe("Ausfuhr: Dollar → Euro", () => {
  it("rundet ab 1.000 € auf volle 5 € ab", () => {
    expect(usdZuEur(5050, KURS)).toBe(4600);
    expect(usdZuEur(5585, KURS)).toBe(5085);
    expect(usdZuEur(4450, KURS)).toBe(4050);
    expect(usdZuEur(8650, KURS)).toBe(7875);
  });
  it("rundet kleine Preise auf volle Euro ab", () => {
    expect(usdZuEur(300, KURS)).toBe(273);
    expect(usdZuEur(195.5, KURS)).toBe(178);
  });
});

describe("Ausfuhr: Adresse", () => {
  it("setzt den Bundesstaat hinter den Ort", () => {
    expect(plzOrt("61554 IL", "Pekin")).toBe("61554 Pekin, IL");
    expect(plzOrt("NV 89103", "Las vegas")).toBe("89103 Las vegas, NV");
    expect(plzOrt(" 92118 CA", "Coronado")).toBe("92118 Coronado, CA");
  });
  it("lässt Postleitzahlen ohne Bundesstaat unverändert", () => {
    expect(plzOrt("33442", "Deerfield Beach")).toBe("33442 Deerfield Beach");
    expect(plzOrt("SN10 4RU", "Urchfont")).toBe("SN10 4RU Urchfont");
  });
  it("kennt die Ländernamen der Formulare", () => {
    expect(landName("US", "de")).toBe("Vereinigte Staaten von Amerika");
    expect(landName("US", "en")).toBe("United States");
    expect(landName("JP", "en")).toBe("Japan");
  });
  it("formatiert das Datum deutsch", () => {
    expect(datumDe(new Date(2026, 11, 2))).toBe("02.12.2026");
  });
});

describe("Ausfuhr: Mail", () => {
  const eml = emlBauen({
    von: "Elia Gegner <a@example.com>",
    an: "b@example.com",
    betreff: "Ausfuhr",
    text: "Grüße",
    anhaenge: [{ name: "Rechnung_RE1.pdf", daten: Buffer.alloc(5000, 7) }],
  }).toString("utf8");
  it("hat nur CRLF-Zeilenenden und keine überlangen Zeilen", () => {
    expect(eml.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
    expect(Math.max(...eml.split("\r\n").map((z) => z.length))).toBeLessThanOrEqual(78);
  });
  it("enthält Anhang und Empfänger", () => {
    expect(eml).toContain('filename="Rechnung_RE1.pdf"');
    expect(eml).toContain("To: b@example.com");
  });
});
