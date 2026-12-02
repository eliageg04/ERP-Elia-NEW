"use client";

const inputClass =
  "w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-sm text-ink " +
  "placeholder:text-ink-tertiary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20 sm:w-72";

/** Sofort-Suche in einer Tabelle: blendet Zeilen aus, deren data-search nicht passt. */
export function TableSearch({ targetId, placeholder = "Produkt suchen…" }: { targetId: string; placeholder?: string }) {
  return (
    <input
      type="search"
      placeholder={placeholder}
      onChange={(e) => {
        // Jedes Wort muss vorkommen, Reihenfolge egal („midnight nfl“ findet „NFL Midnight 2026 Case“)
        const words = e.target.value.toLowerCase().split(/\s+/).filter(Boolean);
        const table = document.getElementById(targetId);
        if (!table) return;
        table.querySelectorAll<HTMLElement>("[data-search]").forEach((row) => {
          const text = row.dataset.search ?? "";
          row.style.display = words.every((w) => text.includes(w)) ? "" : "none";
        });
      }}
      className={inputClass}
    />
  );
}
