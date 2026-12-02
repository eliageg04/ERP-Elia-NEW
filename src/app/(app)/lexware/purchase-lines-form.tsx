"use client";

import { useState } from "react";
import { ActionForm, SubmitButton } from "@/components/form";
import { addPurchaseLinesAction } from "@/server/actions/lexware";

const inputClass =
  "w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-sm text-ink " +
  "placeholder:text-ink-tertiary focus:border-accent focus:outline-none";

/** Einkaufsrechnung von Hand erfassen: je Zeile Produkt, Menge, EK netto, Ziel. */
export function PurchaseLinesForm({ docId, products }: { docId: string; products: Array<{ id: string; name: string }> }) {
  const [rows, setRows] = useState(1);
  const listId = `produkte-${docId}`;
  return (
    <ActionForm action={addPurchaseLinesAction} className="flex flex-col gap-2">
      <input type="hidden" name="docId" value={docId} />
      <datalist id={listId}>
        {products.map((p) => (
          <option key={p.id} value={p.name} />
        ))}
      </datalist>
      <div className="hidden grid-cols-[1fr_5rem_8rem_11rem] gap-2 text-xs text-ink-tertiary sm:grid">
        <span>Produkt (wie im Bestand oder neu)</span>
        <span>Menge</span>
        <span>EK netto je Stück</span>
        <span>Was passiert damit?</span>
      </div>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="grid gap-2 sm:grid-cols-[1fr_5rem_8rem_11rem]">
          <input name="name" list={listId} autoComplete="off" placeholder="z. B. Gilded Baseball Case" className={inputClass} required={i === 0} />
          <input name="qty" type="number" min={1} placeholder="Menge" className={inputClass} required={i === 0} />
          <input name="cost" inputMode="decimal" placeholder="z. B. 4.200,00" className={inputClass} />
          <select name="decision" defaultValue="STOCK" className={inputClass}>
            <option value="STOCK">Ins Lager (ist da)</option>
            <option value="PREORDER">Vorbestellung (kommt noch)</option>
            <option value="EXISTING_PO">Gehört zu bestehender Vorbestellung</option>
            <option value="PASSTHROUGH">Durchläufer (nicht ins Lager)</option>
          </select>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-3 pt-1">
        <SubmitButton>Übernehmen</SubmitButton>
        <button type="button" onClick={() => setRows(rows + 1)} className="text-sm text-accent hover:underline">
          + weitere Zeile
        </button>
      </div>
    </ActionForm>
  );
}
