"use client";

import { ActionForm, ActionButton, Field, Input, Select, SubmitButton } from "@/components/form";
import { addPoTrackingAction, markPoDeliveredAction, markPoLineDeliveredAction, markPoPaidAction } from "@/server/actions/purchase-orders";
import { CARRIERS, label } from "@/lib/constants";

/** Step 2: Rechnung wirklich bezahlt (Klick auf den Badge nimmt es zurück). */
export function PoPaidButton({ poId, paid }: { poId: string; paid: boolean }) {
  return (
    <ActionButton
      action={markPoPaidAction}
      variant={paid ? "ghost" : "secondary"}
      size="sm"
      hiddenFields={{ id: poId }}
      confirmMessage={paid ? "Bezahlt-Markierung zurücknehmen?" : undefined}
    >
      {paid ? "✓ Bezahlt" : "Als bezahlt markieren"}
    </ActionButton>
  );
}

/** Tracking erfassen → alle offenen Mengen gelten als versendet. */
export function PoTrackingForm({ poId }: { poId: string }) {
  return (
    <ActionForm action={addPoTrackingAction} className="flex flex-wrap items-end gap-2">
      <input type="hidden" name="id" value={poId} />
      <Field label="Versanddienstleister" className="w-36">
        <Select name="carrier" defaultValue="UPS">
          {CARRIERS.map((c) => (
            <option key={c} value={c}>{label(c)}</option>
          ))}
        </Select>
      </Field>
      <Field label="Sendungsnummer" className="min-w-[220px] flex-1">
        <Input name="trackingNumber" placeholder="z.B. 1Z999AA10123456784" />
      </Field>
      <SubmitButton size="md">Tracking hinzufügen → versendet</SubmitButton>
    </ActionForm>
  );
}

/** Zustellung bestätigen → Ware wird automatisch in den Bestand gebucht. */
export function PoDeliveredButton({
  poId,
  label: text = "✓ Angekommen – ins Lager",
  size = "md",
}: {
  poId: string;
  label?: string;
  size?: "sm" | "md";
}) {
  return (
    <ActionButton
      action={markPoDeliveredAction}
      variant="primary"
      size={size}
      hiddenFields={{ id: poId }}
      confirmMessage="Ware angekommen? Alle offenen Mengen werden ins Lager gebucht."
    >
      {text}
    </ActionButton>
  );
}

/** Eine Position abhaken: Menge (Standard: alles Offene) kommt ins Lager. */
export function PoLineArrival({ lineId, open, ordered }: { lineId: string; open: number; ordered: number }) {
  if (open <= 0) {
    return <span className="text-xs font-medium text-ok">✓ angekommen</span>;
  }
  return (
    <ActionForm action={markPoLineDeliveredAction} className="flex items-center justify-end gap-1.5">
      <input type="hidden" name="lineId" value={lineId} />
      {ordered > 1 && (
        <input
          type="number"
          name="qty"
          min={1}
          max={open}
          defaultValue={open}
          aria-label="Angekommene Menge"
          className="w-14 rounded-md border border-border-strong bg-surface px-1.5 py-1 text-right text-sm"
        />
      )}
      <SubmitButton size="sm">✓ angekommen</SubmitButton>
    </ActionForm>
  );
}
