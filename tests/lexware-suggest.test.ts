import { describe, it, expect } from "vitest";
import { suggestProduct } from "@/server/services/lexware-autopilot";

const products = [
  { id: "mid-case", name: "NFL Midnight 2026 Case" },
  { id: "ufc-mid", name: "UFC Midnight 2026 Case" },
  { id: "gilded", name: "Gilded Baseball Case" },
  { id: "inc-box", name: "NFL Inception Box" },
  { id: "inc-case", name: "NFL Inception Case" },
];

describe("Produktvorschlag für Lexware-Zeilen", () => {
  it("erkennt Lieferanten-Schreibweisen (NFL = Football)", () => {
    expect(suggestProduct("Topps 2026 Midnight Football Hobby Case", products)?.id).toBe("mid-case");
    expect(suggestProduct("Topps Gilded Collection Baseball Hobby Box 2026 (Case)", products)?.id).toBe("gilded");
  });
  it("bevorzugt die passende Einheit (Box vs. Case)", () => {
    expect(suggestProduct("Topps Inception Football 2025 Hobby Box", products)?.id).toBe("inc-box");
    expect(suggestProduct("Topps Inception Football Hobby Case", products)?.id).toBe("inc-case");
  });
  it("rät nicht bei anderem Jahrgang oder fremdem Produkt", () => {
    expect(suggestProduct("Topps 2024 UFC Midnight Hobby Box", products)).toBeNull();
    expect(suggestProduct("Topps 2026 WWE Stadium Club Hobby Box", products)).toBeNull();
  });
});
