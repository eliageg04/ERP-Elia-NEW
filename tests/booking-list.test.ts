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
    // Unbekannter Großhändler: wird beim Buchen angelegt (in der Vorschau als „neu“ markiert)
    expect(rows[3]).toMatchObject({ error: null, supplierId: null, supplierName: "Niemand", newSupplier: true });
  });

  it("liest den Namen eines neuen Großhändlers ohne Rechnungsnummer und Zusatz", async () => {
    const { supplierNameFromNote } = await import("@/lib/booking-list");
    expect(supplierNameFromNote("kommt · Andreas Heinrichs RE-202612158 (12 Boxen)")).toBe("Andreas Heinrichs");
    expect(supplierNameFromNote("kommt · Neu Trading 25343")).toBe("Neu Trading");
    expect(supplierNameFromNote("kommt · RE-55")).toBeNull(); // nur eine Nummer → Fehler wie bisher
    const rows = resolveBookings("Gilded Baseball Case; +1; 100; kommt · RE-55", products, new Set(), suppliers);
    expect(rows[0].error).toMatch(/Großhändler/);
  });

  it("sperrt dieselbe Zeile einer vorhandenen Vorbestellung, erlaubt aber Nachträge zur Rechnung", () => {
    const refs = new Set(["R-55", "R-55|p3"]); // Vorbestellung R-55 enthält schon das Gilded Case
    const rows = resolveBookings(
      "Gilded Baseball Case; +1; 100; kommt · Alpha R-55\nNFL Chrome Hobby Case; +2; 4.000; kommt · Alpha R-55",
      products,
      new Set(),
      suppliers,
      refs
    );
    expect(rows[0].error).toMatch(/gibt es schon/);
    expect(rows[1].error).toBeNull(); // anderes Produkt → wird der Vorbestellung hinzugefügt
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

describe("Lieferung angekommen", () => {
  const suppliers = [
    { id: "s1", name: "Lieferant Alpha GmbH", aliases: "Alpha Cards" },
    { id: "s2", name: "Beta Trading Cards", aliases: null },
  ];
  const open = [
    { lineId: "l1", purchaseOrderId: "po1", supplierId: "s1", ref: "R-10", productId: "p4", open: 1, orderedAt: "2026-11-20" },
    { lineId: "l2", purchaseOrderId: "po2", supplierId: "s1", ref: "R-11", productId: "p4", open: 6, orderedAt: "2026-11-24" },
    { lineId: "l3", purchaseOrderId: "po3", supplierId: "s2", ref: "B-1", productId: "p4", open: 2, orderedAt: "2026-11-19" },
  ];
  it("hakt ohne Rechnungsnummer die ältesten offenen Vorbestellungen ab und zählt sie zum Bestand", () => {
    const rows = resolveBookings(
      "NFL Chrome Hobby Case; +5; ; angekommen · Alpha\nNFL Chrome Hobby Case; -5; ; Verkauf RE1005",
      products,
      new Set(),
      suppliers,
      new Set(["R-10", "R-11", "B-1", "R-10|p4", "R-11|p4", "B-1|p4"]),
      open
    );
    expect(rows[0].error).toBeNull();
    expect(rows[0].arrival).toEqual([
      { lineId: "l1", purchaseOrderId: "po1", qty: 1, ref: "R-10" },
      { lineId: "l2", purchaseOrderId: "po2", qty: 4, ref: "R-11" },
    ]);
    expect(rows[1].error).toBeNull(); // Verkauf aus der gerade angekommenen Ware
  });

  it("prüft Rechnungsnummer und offene Menge", () => {
    const rows = resolveBookings(
      "NFL Chrome Hobby Case; +2; ; angekommen · Alpha R-10\nNFL Chrome Hobby Case; +2; ; angekommen · Beta B-1\nNFL Chrome Hobby Case; +1; ; angekommen · Beta",
      products,
      new Set(),
      suppliers,
      new Set(),
      open
    );
    expect(rows[0].error).toMatch(/nur noch 1 offen/);
    expect(rows[1].error).toBeNull();
    expect(rows[2].error).toMatch(/Keine offene Vorbestellung/); // B-1 ist durch Zeile 2 erledigt
  });

  it("sperrt „Einkauf“ zu einer Rechnung, die schon Vorbestellung ist", () => {
    const refs = new Set(["R-11", "R-11|p4"]);
    const rows = resolveBookings(
      "NFL Chrome Hobby Case; +2; 4.000; Einkauf Alpha R-11\nGilded Baseball Case; +1; 100; Einkauf Alpha R-11",
      products,
      new Set(),
      suppliers,
      refs,
      open
    );
    expect(rows[0].error).toMatch(/angekommen/);
    expect(rows[1].error).toBeNull(); // Produkt steht nicht in der Vorbestellung → normaler Einkauf
  });
});

describe("Großhändler mit Zahl im Namen", () => {
  it("findet „Lieferant9 S.L.“ auch ohne die Zahl", async () => {
    const { matchSupplier } = await import("@/lib/booking-list");
    const s = [{ id: "d", name: "Gamma9 S.L.", aliases: null }, { id: "e", name: "Delta Cards", aliases: null }];
    expect(matchSupplier("kommt · Gamma DZ9-1", s)?.id).toBe("d");
    expect(matchSupplier("kommt · Gamma9", s)?.id).toBe("d");
  });
});

describe("Großhändler mit kurzem Namen", () => {
  it("findet „Q's Cards“ am ganzen Namen, aber nicht bei Mehrdeutigkeit", async () => {
    const { matchSupplier } = await import("@/lib/booking-list");
    const s = [
      { id: "q", name: "Q's Cards", aliases: null },
      { id: "b", name: "BIG CARDS sp. z o.o.", aliases: "Big Cards" },
    ];
    expect(matchSupplier("kommt · Q's Cards 25343", s)?.id).toBe("q");
    expect(matchSupplier("kommt · Qs Cards 25343", s)?.id).toBe("q");
    expect(matchSupplier("kommt · Big Cards", s)?.id).toBe("b"); // Wortvergleich wie bisher
    expect(matchSupplier("kommt · Cards", s)).toBeNull();
  });
});

describe("Teilbuchungen einer Rechnung", () => {
  it("erlaubt „(2 von 3)“ neben „(1 von 3)“, sperrt aber dieselbe Teilzeile und Zeilen ohne Zusatz", () => {
    const booked = new Set(["p1|RE1001", "p1|RE1001|2/3"]);
    const rows = resolveBookings(
      "Flagship Football 2026 Case; -1; ; Verkauf RE1001 (1 von 3)\nFlagship Football 2026 Case; -2; ; Verkauf RE1001 (2 von 3)\nFlagship Football 2026 Case; -1; ; Verkauf RE1001",
      products,
      booked
    );
    expect(rows[0].error).toBeNull();
    expect(rows[1].error).toMatch(/Schon gebucht/);
    expect(rows[2].error).toMatch(/Schon gebucht/);
  });
});

describe("Neues Produkt in derselben Liste verkaufen", () => {
  it("erlaubt Zugang und Verkauf eines neuen Produkts in einer Liste", () => {
    const rows = resolveBookings("Ganz Neu Case; +2; 400; Einkauf R-9\nGanz Neu Case; -2; 500; Verkauf RE1009\nGanz Neu Case; -1; ; Verkauf RE1010", products);
    expect(rows[0]).toMatchObject({ isNew: true, error: null });
    expect(rows[1].error).toBeNull();
    expect(rows[2].error).toMatch(/nicht im ERP/);
  });
});

describe("Schlüssel vorhandener Vorbestellungen", () => {
  it("liefert Rechnung und Rechnung je Produkt, groß geschrieben", async () => {
    const { orderRefKeys } = await import("@/lib/booking-list");
    const keys = orderRefKeys([
      { supplierOrderNumber: " fac-1 ", lines: [{ productId: "a" }, { productId: "b" }] },
      { supplierOrderNumber: null, lines: [{ productId: "c" }] },
    ]);
    expect([...keys].sort()).toEqual(["FAC-1", "FAC-1|a", "FAC-1|b"]);
  });
});
