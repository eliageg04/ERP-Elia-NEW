"use client";

import { ActionForm, Field, Input, Select, SubmitButton, type FormAction } from "@/components/form";
import { toDateInputValue } from "@/lib/format";

type PoHeaderData = {
  id: string;
  supplierId: string;
  supplierOrderNumber: string | null;
  orderedAt: string | null;
};

/**
 * Kopf-Formular für Vorbestellungen (Anlegen + Bearbeiten).
 * Bewusst schlank: Einkauf erfolgt ausschließlich in EUR (EU/EWR),
 * daher keine Währungs-/Wechselkursfelder.
 */
export function PoForm({
  action,
  suppliers,
  po,
  defaultSupplierId,
}: {
  action: FormAction;
  suppliers: Array<{ id: string; name: string; currency: string }>;
  po?: PoHeaderData;
  defaultSupplierId?: string;
}) {
  const isEdit = Boolean(po);
  return (
    <ActionForm action={action} className="flex max-w-2xl flex-col gap-4">
      {po && <input type="hidden" name="id" value={po.id} />}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Großhändler" required className="sm:col-span-2">
          <Select name="supplierId" required defaultValue={po?.supplierId ?? defaultSupplierId ?? ""}>
            <option value="">– wählen –</option>
            {suppliers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Rechnungsnummer" hint="Nummer auf der Rechnung des Großhändlers (wie in Lexware)">
          <Input
            name="supplierOrderNumber"
            defaultValue={po?.supplierOrderNumber ?? ""}
            placeholder="z.B. ORD-2026-1234"
          />
        </Field>
        <Field label="Rechnungsdatum">
          <Input
            type="date"
            name="orderedAt"
            defaultValue={po ? toDateInputValue(po.orderedAt) : toDateInputValue(new Date())}
          />
        </Field>
      </div>
      <div>
        <SubmitButton>{isEdit ? "Speichern" : "Weiter zu den Positionen"}</SubmitButton>
      </div>
    </ActionForm>
  );
}
