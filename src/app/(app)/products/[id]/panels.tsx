"use client";

import { useActionState, useEffect, useState } from "react";
import { Card, buttonClass } from "@/components/ui";
import { ActionForm, ActionButton, Field, Input, Select, SubmitButton } from "@/components/form";
import { archiveProductAction, mergeProductAction, renameProductAction, updateLotCostAction } from "@/server/actions/products";
import { formatEur } from "@/lib/money";

/** EK einer Charge anzeigen; mit „ändern“ direkt korrigieren. */
export function LotCost({ lotId, cents }: { lotId: string; cents: number }) {
  const [edit, setEdit] = useState(false);
  const [state, action, pending] = useActionState(updateLotCostAction, null);
  useEffect(() => {
    if (state?.ok) setEdit(false);
  }, [state]);
  if (!edit) {
    return (
      <span className="inline-flex items-center gap-2">
        {formatEur(cents)}
        <button type="button" onClick={() => setEdit(true)} className="text-xs text-ink-tertiary hover:text-accent">
          ändern
        </button>
      </span>
    );
  }
  return (
    <form action={action} className="inline-flex flex-wrap items-center justify-end gap-1.5">
      <input type="hidden" name="lotId" value={lotId} />
      <input
        name="cost"
        autoFocus
        inputMode="decimal"
        defaultValue={(cents / 100).toLocaleString("de-DE", { minimumFractionDigits: 2 })}
        aria-label="EK netto je Stück"
        className="w-28 rounded-md border border-border-strong bg-surface px-2 py-1 text-right text-sm"
      />
      <button type="submit" disabled={pending} className={buttonClass("primary", "sm")}>
        Speichern
      </button>
      <button type="button" onClick={() => setEdit(false)} className="text-xs text-ink-tertiary hover:text-ink">
        Abbrechen
      </button>
      {state?.error && <span className="w-full text-right text-xs text-danger">{state.error}</span>}
    </form>
  );
}

/** Name ändern, Duplikat zusammenführen, archivieren – eingeklappt, weil selten gebraucht. */
export function ProductSettings({
  product,
  onHand,
  otherProducts,
}: {
  product: { id: string; name: string; active: boolean };
  onHand: number;
  otherProducts: Array<{ id: string; name: string }>;
}) {
  return (
    <Card title="Produkt bearbeiten">
      <div className="flex flex-col gap-5">
        <ActionForm action={renameProductAction} className="flex flex-col gap-2">
          <input type="hidden" name="id" value={product.id} />
          <Field label="Name">
            <Input name="name" defaultValue={product.name} required />
          </Field>
          <div>
            <SubmitButton variant="secondary" size="sm">
              Namen speichern
            </SubmitButton>
          </div>
        </ActionForm>

        <details className="border-t border-border pt-4">
          <summary className="cursor-pointer text-sm font-medium text-ink-secondary hover:text-ink">
            Doppeltes Produkt zusammenführen
          </summary>
          <ActionForm action={mergeProductAction} className="mt-3 flex flex-col gap-2">
            <input type="hidden" name="id" value={product.id} />
            <p className="text-xs text-ink-tertiary">
              Ist dieses Produkt dasselbe wie ein anderes? Dann wandern Bestand (mit EK), Vorbestellungen und Verlauf
              dorthin, und dieses hier wird archiviert.
            </p>
            <Field label="Zusammenführen in">
              <Select name="targetId" required defaultValue="">
                <option value="">– Produkt wählen –</option>
                {otherProducts.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
            </Field>
            <div>
              <SubmitButton
                variant="secondary"
                size="sm"
                confirmMessage={`„${product.name}“ wirklich in das gewählte Produkt zusammenführen?`}
              >
                Zusammenführen
              </SubmitButton>
            </div>
          </ActionForm>
        </details>

        {onHand === 0 && (
          <div className="border-t border-border pt-4">
            <ActionButton action={archiveProductAction} hiddenFields={{ id: product.id }} variant="ghost">
              {product.active ? "Produkt archivieren" : "Wieder aktivieren"}
            </ActionButton>
            {product.active && (
              <p className="mt-1 text-xs text-ink-tertiary">Archivierte Produkte tauchen in Listen nicht mehr auf.</p>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}
