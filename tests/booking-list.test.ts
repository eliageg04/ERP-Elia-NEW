import { describe, expect, it } from "vitest";
import { parseAmount, parseBookingText, resolveBookings } from "@/lib/booking-list";

const products = [
  { id: "p1", name: "Flagship Football 2026 Case", onHand: 4 },
  { id: "p2", name: "Chrome Boxing 2024 Case", onHand: 2 },
  { id: "p3", name: "Gilded Baseball Case", onHand: 1 },
  { id: "p4", name: "NFL Chrome Hobby Case", onHand: 0 },
];

describe("parseAmount", () => {
  it("versteht deutsche und englische Schreibweise", () => {
    expect(parseAmount("3.647,06 €")).toBe(3647.06);
    expect(parseAmount("474,79")).toBe(474.79);
    expect(parseAmount("4200")).toBe(4200);
    expect(parseAmount("4.200")).toBe(4200);
    expect(parseAmount("4,200.50")).toBe(4200.5);
    expect(parseAmount("Verkauf")).toBeNull();
  });
});

describe("parseBookingText", () => {
  it("liest Semikolon-, Tabellen- und Freitextzeilen", () => {
    const rows = parseBookingText(
      [
        "Produkt;Menge;EK;Grund",
        "Flagship Football 2026 Case; -4; ; Verkauf RE1001 Kunde A",
        "| Chrome Boxing 2024 Case | −2 | Verkauf RE1002 |",
        "|---|---:|---|",
        "Museum Baseball Box\t+4 à 474,79 €\tEinkauf Lieferant X",
        "Gilded Baseball Case +3 à 4.200 Lieferant Y R-77",
        "",
        "# Kommentar",
      ].join("\n")
    );
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({ name: "Flagship Football 2026 Case", qty: -4, unitCostCents: null, note: "Verkauf RE1001 Kunde A" });
    expect(rows[1]).toMatchObject({ name: "Chrome Boxing 2024 Case", qty: -2, note: "Verkauf RE1002" });
    expect(rows[2]).toMatchObject({ name: "Museum Baseball Box", qty: 4, unitCostCents: 47479, note: "Einkauf Lieferant X" });
    expect(rows[3]).toMatchObject({ name: "Gilded Baseball Case", qty: 3, unitCostCents: 420000, note: "Lieferant Y R-77" });
    expect(rows.every((r) => r.error === null)).toBe(true);
  });

  it("erkennt die Richtung ohne Vorzeichen aus dem Text oder fragt nach", () => {
    const rows = parseBookingText("Flagship Football 2026 Case;4;;Verkauf RE1001\nGilded Baseball Case;2\nNFL Chrome Hobby Case;1;4440");
    expect(rows[0].qty).toBe(-4);
    expect(rows[1].error).toMatch(/\+/);
    expect(rows[2]).toMatchObject({ qty: 1, unitCostCents: 444000, error: null });
  });
});

describe("resolveBookings", () => {
  it("ordnet Produkte zu und prüft den Bestand", () => {
    const rows = resolveBookings(
      [
        "flagship football 2026 case; -3",
        "Flagship Football 2026 Case; -2",
        "Boxing 2024; -1",
        "NFL Chrome Hobby Case; +1; 4440; Lieferant Z",
        "NFL Chrome Hobby Case; -1; ; Verkauf RE1003",
        "Gänzlich neues Produkt; +2",
        "Gänzlich neues Produkt 2; +2; 100",
        "Unbekannt; -1",
      ].join("\n"),
      products
    );
    expect(rows[0]).toMatchObject({ productId: "p1", error: null });
    expect(rows[1].error).toMatch(/Nur 1 im Lager/);
    expect(rows[2]).toMatchObject({ productId: "p2", productName: "Chrome Boxing 2024 Case", error: null });
    expect(rows[3]).toMatchObject({ productId: "p4", error: null });
    expect(rows[4]).toMatchObject({ productId: "p4", error: null }); // Zugang davor zählt mit
    expect(rows[5]).toMatchObject({ isNew: true });
    expect(rows[5].error).toMatch(/EK/);
    expect(rows[6]).toMatchObject({ isNew: true, error: null });
    expect(rows[7].error).toMatch(/nicht im ERP/);
  });
});

describe("Schutz vor Doppelbuchung", () => {
  it("findet Belegnummern in Notizen", async () => {
    const { refTokens } = await import("@/lib/booking-list");
    expect(refTokens("Verkauf RE1061 an Kunde A (Lexware)")).toEqual(["RE1061"]);
    expect(refTokens("Einkauf Lieferant 29879, RE-77/2026")).toEqual(["29879", "RE-77/2026"]);
    expect(refTokens("Anfangsbestand zum 2026-12-02")).toEqual([]);
  });

  it("sperrt Zeilen, deren Beleg beim selben Produkt schon gebucht ist", () => {
    const rows = resolveBookings(
      "Flagship Football 2026 Case; -1; ; Verkauf RE1001\nChrome Boxing 2024 Case; -1; ; Verkauf RE1001",
      products,
      new Set(["p1|RE1001"])
    );
    expect(rows[0].error).toMatch(/Schon gebucht \(RE1001\)/);
    expect(rows[1].error).toBeNull(); // anderes Produkt, gleiche Rechnung → erlaubt
  });
});

describe("Ware unterwegs („kommt“)", () => {
  const suppliers = [
    { id: "s1", name: "Lieferant Alpha GmbH", aliases: "Alpha Cards" },
    { id: "s2", name: "Beta Trading Cards", aliases: null },
  ];
  it("erkennt Großhändler und legt Vorbestellungen statt Zugängen an", async () => {
    const { matchSupplier } = await import("@/lib/booking-list");
    expect(matchSupplier("kommt · Alpha R-55", suppliers)?.id).toBe("s1");
    expect(matchSupplier("kommt · Beta 12345", suppliers)?.id).toBe("s2");
    expect(matchSupplier("kommt · Unbekannt", suppliers)).toBeNull();
    const rows = resolveBookings(
      "NFL Chrome Hobby Case; +2; 4.415,88; kommt · Alpha R-55\nNFL Chrome Hobby Case; -1; ; Verkauf RE1004\nGilded Baseball Case; +1; ; kommt · Beta\nGilded Baseball Case; +1; 100; kommt · Niemand",
      products,
      new Set(),
      suppliers
    );
    expect(rows[0]).toMatchObject({ incoming: true, supplierId: "s1", error: null });
    expect(rows[1].error).toMatch(/Nur 0 im Lager/); // unterwegs zählt nicht als Bestand
    expect(rows[2].error).toMatch(/EK/);
    expect(rows[3].error).toMatch(/Großhändler/);
  });

  it("sperrt Vorbestellungen, deren Rechnungsnummer es schon gibt", () => {
    const rows = resolveBookings("Gilded Baseball Case; +1; 100; kommt · Alpha R-55", products, new Set(), suppliers, new Set(["R-55"]));
    expect(rows[0].error).toMatch(/gibt es schon/);
  });
});

describe("Produkt aus freiem Text raten", () => {
  it("findet das passende Produkt, Case und Box getrennt, nur eindeutig", async () => {
    const { guessProduct } = await import("@/lib/booking-list");
    const list = [
      { id: "a", name: "NFL Chrome Hobby Case" },
      { id: "b", name: "NFL Chrome Jumbo Case" },
      { id: "c", name: "NFL Midnight 2026 Case" },
      { id: "d", name: "NFL Midnight 2026 Box" },
    ];
    expect(guessProduct("Topps Chrome Football NFL Hobby Case 2025", list)?.id).toBe("a");
    expect(guessProduct("Topps Midnight NFL Hobby Box", list)?.id).toBe("d");
    expect(guessProduct("Topps Midnight NFL Case", list)?.id).toBe("c");
    expect(guessProduct("NFL Chrome Case", list)).toBeNull(); // Hobby oder Jumbo?
    expect(guessProduct("Pokemon Booster", list)).toBeNull();
  });
});
