---
name: lager-abgleich
description: Elias Lagerbestand im ERP aktuell halten. Verwenden, wenn Elia "Lager abgleichen" sagt, Verkäufe/Einkäufe/Ausfuhranmeldungen erwähnt oder fragt, was im Lager ist. Liest Lexware-Rechnungen, fragt bei Unklarem nach und liefert eine fertige Buchungsliste fürs ERP.
---

# Lager-Abgleich (Elia)

Ziel: Elia behält jederzeit den Überblick über sein Lager. Keine Bilanz, keine Performance-Auswertung.

## Bei jeder Ausfuhranmeldung (Pflicht)
Wenn Elia eine Ausfuhranmeldung macht oder erwähnt, frag für JEDE Position:
1. Welches Produkt genau? (Name wie im ERP-Bestand, z. B. „NFL Midnight 2026 Case“) und welche Menge?
2. Kommt die Ware aus seinem Lager (= Lagerabgang) oder ist es ein Durchläufer / externer Zukauf (= kein Lagerabgang)?
3. Nur bei Durchläufern: Einkaufspreis netto und Lieferant (zur Info).
Danach eine kurze Buchungsliste ausgeben: Produkt | Menge (z. B. −2) | Begründung „Verkauf <Kunde>“.

## „Lager abgleichen“
1. Lexware (MCP) lesen: Verkaufsrechnungen (`invoice`) und Einkaufsbelege (`purchaseinvoice`) seit dem letzten Abgleich (Stand unten).
   Positionen der Verkaufsrechnungen mit `get_invoice`; Einkaufsbelege haben keine Positionen → bei Bedarf PDF über `download_document` (bookkeeping_voucher, File-ID) lesen.
2. Jede verkaufte Position zuordnen: aus dem Lager oder Durchläufer? Im Zweifel Elia fragen, nicht raten.
3. Buchungsliste liefern:
   - Abgänge: im ERP unter Bestand → Produkt → „Bestandskorrektur“ (Menge negativ, Begründung „Verkauf“).
   - Zugänge: CSV `Bezeichnung;Menge;Einzelpreis` (netto, Komma) für Import → Art „Anfangsbestand“, oder „+ Bestand erfassen“.

## Regeln
- Alle Preise netto. Deutsche Lieferanten: brutto ÷ 1,19. EU-/Drittland-Lieferanten: ohne USt.
- Bei Abgängen gelten die TEUERSTEN Cases eines Produkts als zuerst verkauft. Das ERP zieht bei Korrekturen sonst die ältesten ab → wenn das die Bewertung verfälscht: komplette Menge ausbuchen und den Rest mit den richtigen (günstigsten) Preisen neu erfassen.
- Durchläufer (direkt weiterverkauft, z. B. Presale zum Einstandspreis) werden NICHT im Lager gebucht.
- Das ERP läuft lokal auf Elias Mac mini (http://localhost:3999). Aus der Cloud kein Zugriff → Elia bucht selbst, Claude liefert die fertige Liste.

## Stand letzter Abgleich
01.12.2026, 16:30 – Verkäufe bis RE1057, Einkäufe bis Darizard DZ9-26171 (alle bis 01.12. 16:07 eingebucht).
Automatischer Check: täglich 12:47 und 20:47 (Europe/Berlin), Ergebnis im Chat.

## Wissen zu Lieferanten
- Soccer Cards United Ltd = Atlantic Collectibles (Rechnungsnummern „-AC“), Irland, ohne USt.
- Tabak → seit Juni VT Breaks GmbH.
- Einkaufsbelege in Lexware enthalten keine Positionen → immer das PDF lesen (bei Scans als Bild).
