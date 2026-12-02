"use client";

import { ActionForm, Field, Input, MoneyInput, SubmitButton } from "@/components/form";
import { addOpeningStockAction } from "@/server/actions/products";

/**
 * Zugang erfassen: Produkt eintippen (Vorschläge aus dem Bestand, sonst
 * wird es neu angelegt), Menge und EK netto je Stück.
 */
export function OpeningStockForm({ products }: { products: Array<{ id: string; name: string }> }) {
  return (
    <details className="group rounded-full border border-border-strong bg-surface open:w-full open:rounded-xl">
      <summary className="cursor-pointer select-none list-none px-4 py-1.5 text-sm font-medium hover:text-accent group-open:border-b group-open:border-border group-open:py-3">
        + Zugang erfassen
      </summary>
      <div className="px-4 py-4">
        <ActionForm action={addOpeningStockAction} resetOnSuccess className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
          <Field label="Produkt" required hint="Vorhandenes wählen oder neuen Namen eintippen" className="sm:col-span-2 lg:col-span-3">
            <Input name="newProductName" list="produkte-liste" required autoComplete="off" placeholder="z. B. Gilded Baseball Case" />
            <datalist id="produkte-liste">
              {products.map((p) => (
                <option key={p.id} value={p.name} />
              ))}
            </datalist>
          </Field>
          <Field label="Menge" required>
            <Input type="number" name="qty" min={1} required placeholder="z. B. 3" />
          </Field>
          <Field label="EK netto je Stück" required>
            <MoneyInput name="unitCostCents" required placeholder="z. B. 4.200,00" />
          </Field>
          <Field label="Notiz">
            <Input name="note" placeholder="z. B. Lieferant, Rechnungsnr." />
          </Field>
          <div className="flex items-end lg:col-span-6">
            <SubmitButton size="md">Ins Lager buchen</SubmitButton>
          </div>
        </ActionForm>
      </div>
    </details>
  );
}
