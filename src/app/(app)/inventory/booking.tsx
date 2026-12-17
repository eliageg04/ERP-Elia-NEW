"use client";

import { useActionState, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { createPortal } from "react-dom";
import { useFormStatus } from "react-dom";
import { cn } from "@/lib/format";
import { buttonClass } from "@/components/ui";
import { MoneyInput } from "@/components/form";
import { resolveBookings, type BookingProduct, type BookingSupplier, type OpenOrderLine } from "@/lib/booking-list";
import { bookListAction, quickBookAction, speechToBookingsAction } from "@/server/actions/stock";
import { useDiktat } from "@/components/use-diktat";

const inputClass =
  "w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-sm text-ink " +
  "placeholder:text-ink-tertiary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20";

function Submit({ children, disabled, variant = "primary" }: { children: React.ReactNode; disabled?: boolean; variant?: "primary" | "secondary" }) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending || disabled}
      className={cn(buttonClass(variant, "md"), (pending || disabled) && "cursor-not-allowed opacity-50")}
    >
      {pending ? "Wird gebucht…" : children}
    </button>
  );
}

const eur = (cents: number) =>
  (cents / 100).toLocaleString("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " €";

/** Sprechen statt tippen: Ansage → KI macht Buchungszeilen → landen in der Liste. */
function SpeechBox({ aiEnabled, onLines }: { aiEnabled: boolean; onLines: (text: string) => void }) {
  const [ansage, setAnsage] = useState("");
  const [hinweise, setHinweise] = useState<string[]>([]);
  const [fehler, setFehler] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const diktat = useDiktat((t) => setAnsage((a) => (a ? `${a} ${t}` : t)));

  const umwandeln = () => {
    setFehler(null);
    setHinweise([]);
    startTransition(async () => {
      const r = await speechToBookingsAction(ansage);
      if (r.error) {
        setFehler(r.error);
        return;
      }
      if (r.text) onLines(r.text);
      setHinweise(r.hinweise ?? []);
      if (!r.text && !(r.hinweise ?? []).length) setFehler("Keine Buchung erkannt – bitte genauer sagen, was rein- oder rausgeht.");
      else setAnsage("");
    });
  };

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border bg-canvas/50 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">Sprechen statt tippen</span>
        {diktat.moeglich ? (
          <button
            type="button"
            onClick={diktat.laeuft ? diktat.stopp : diktat.start}
            className={cn(buttonClass(diktat.laeuft ? "danger" : "secondary", "sm"), "whitespace-nowrap")}
          >
            {diktat.laeuft ? "■ Stopp" : "🎤 Mikrofon an"}
          </button>
        ) : (
          <span className="text-xs text-ink-tertiary">Ins Feld tippen oder Mac-Diktat (2× Fn-Taste) benutzen.</span>
        )}
      </div>
      <textarea
        value={ansage}
        onChange={(e) => setAnsage(e.target.value)}
        rows={3}
        placeholder="z. B.: Heute raus 2 Disney Mint an Kunde X, Rechnung RE1001. Rein 4 Bowman Chrome Hobby Case von Lieferant Y zu 5040."
        className={inputClass}
      />
      {!aiEnabled && (
        <p className="text-xs text-warn">
          Für die Spracheingabe braucht das ERP einen KI-Schlüssel (Lexware-Abgleich → „Optional: KI-Schlüssel“).
        </p>
      )}
      {fehler && <p className="text-sm text-danger">{fehler}</p>}
      {hinweise.length > 0 && (
        <ul className="list-disc space-y-0.5 pl-5 text-sm text-warn">
          {hinweise.map((h) => (
            <li key={h}>{h}</li>
          ))}
        </ul>
      )}
      <div>
        <button
          type="button"
          onClick={umwandeln}
          disabled={!ansage.trim() || pending || !aiEnabled}
          className={cn(buttonClass("secondary", "md"), (!ansage.trim() || pending || !aiEnabled) && "cursor-not-allowed opacity-50")}
        >
          {pending ? "Wird verstanden…" : "In Buchungszeilen umwandeln"}
        </button>
      </div>
    </div>
  );
}

/**
 * Buchungsliste einfügen: Text aus dem Chat (oder selbst getippt) →
 * Vorschau mit Prüfung → ein Klick bucht alles.
 */
export function BookingListPanel({
  products,
  booked,
  suppliers = [],
  orderRefs = [],
  openLines = [],
  aiEnabled = false,
  open: initiallyOpen = false,
}: {
  products: BookingProduct[];
  booked: string[];
  suppliers?: BookingSupplier[];
  orderRefs?: string[];
  openLines?: OpenOrderLine[];
  aiEnabled?: boolean;
  open?: boolean;
}) {
  const bookedSet = useMemo(() => new Set(booked), [booked]);
  const orderRefSet = useMemo(() => new Set(orderRefs), [orderRefs]);
  const [open, setOpen] = useState(initiallyOpen);
  const [text, setText] = useState("");
  const [done, setDone] = useState<number | null>(null);
  const [state, action] = useActionState(bookListAction, null);
  const lastState = useRef(state);
  const rows = useMemo(
    () => resolveBookings(text, products, bookedSet, suppliers, orderRefSet, openLines),
    [text, products, bookedSet, suppliers, orderRefSet, openLines]
  );
  const errors = rows.filter((r) => r.error).length;
  // Zeilen, die schon im ERP stehen (gleicher Beleg beim selben Produkt / Vorbestellung gibt es schon)
  const duplicates = rows.filter((r) => r.error && /^(Schon gebucht|Vorbestellung .* gibt es schon)/.test(r.error));
  function dropDuplicates() {
    const drop = new Set(duplicates.map((r) => r.line - 1));
    setText((t) =>
      t
        .replace(/\r/g, "")
        .split("\n")
        .filter((_, i) => !drop.has(i))
        .join("\n")
    );
  }

  useEffect(() => {
    if (state !== lastState.current) {
      lastState.current = state;
      if (state?.ok) {
        setDone(rows.length);
        setText("");
      }
    }
  }, [state, rows.length]);

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className={buttonClass("primary", "md")}>
        Buchen (Liste oder Sprache)
      </button>
    );
  }

  return (
    <div className="mb-6 w-full rounded-xl border border-accent/40 bg-surface">
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <h2 className="text-sm font-semibold">Buchen</h2>
        <button type="button" onClick={() => setOpen(false)} className="text-sm text-ink-tertiary hover:text-ink">
          Schließen
        </button>
      </div>
      <form action={action} className="flex flex-col gap-3 px-4 py-4">
        <SpeechBox
          aiEnabled={aiEnabled}
          onLines={(lines) => {
            setText((t) => (t.trim() ? `${t.trim()}\n${lines}` : lines));
            setDone(null);
          }}
        />
        <p className="text-sm text-ink-secondary">
          Eine Zeile pro Buchung: <span className="font-mono text-xs">Produkt; Menge; Preis netto; Notiz</span>. Minus =
          Verkauf (Preis = VK, optional), Plus = Zugang (Preis = EK), „kommt“ in der Notiz = noch unterwegs (wird
          Vorbestellung), „angekommen · Großhändler“ = Vorbestellung abhaken. Die Liste aus dem Chat kannst du direkt
          hineinkopieren.
        </p>
        <textarea
          name="text"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setDone(null);
          }}
          rows={6}
          placeholder={"Flagship Football 2026 Case; -4; 5.100,00; Verkauf RE1001\nMuseum Baseball Box; +4; 474,79; Einkauf Lieferant X"}
          className={cn(inputClass, "font-mono text-xs leading-relaxed")}
        />
        {state?.error && (
          <div className="rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-sm text-danger">{state.error}</div>
        )}
        {done !== null && (
          <div className="rounded-md border border-ok/30 bg-ok-soft px-3 py-2 text-sm text-ok">
            ✓ {done} {done === 1 ? "Buchung" : "Buchungen"} gebucht. Der Bestand ist aktualisiert.
          </div>
        )}
        {rows.length > 0 && (
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-sm">
              <thead className="bg-canvas text-left text-xs text-ink-tertiary">
                <tr>
                  <th className="px-3 py-2 font-medium">Produkt</th>
                  <th className="px-3 py-2 text-right font-medium">Menge</th>
                  <th className="px-3 py-2 text-right font-medium">Preis netto</th>
                  <th className="px-3 py-2 font-medium">Notiz</th>
                  <th className="px-3 py-2 font-medium"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {rows.map((r) => (
                  <tr key={r.line} className={r.error ? "bg-danger-soft/40" : undefined}>
                    <td className="px-3 py-2">
                      <span className="font-medium">{r.productName ?? r.name}</span>
                      {r.isNew && <span className="ml-2 rounded bg-accent-soft px-1.5 py-0.5 text-[11px] text-accent">neues Produkt</span>}
                      {r.incoming && (
                        <span className="ml-2 rounded bg-info-soft px-1.5 py-0.5 text-[11px] text-info">
                          kommt noch{r.supplierName ? ` · ${r.supplierName}` : ""}
                          {r.newSupplier && " (neuer Großhändler)"}
                        </span>
                      )}
                      {r.arrival && (
                        <span className="ml-2 rounded bg-ok-soft px-1.5 py-0.5 text-[11px] text-ok">
                          angekommen · {r.supplierName} ({r.arrival.map((a) => `${a.qty}× ${a.ref ?? "ohne Nr."}`).join(", ")})
                        </span>
                      )}
                      {r.productName && r.productName !== r.name && (
                        <span className="block text-xs text-ink-tertiary">eingegeben: {r.name}</span>
                      )}
                    </td>
                    <td className={cn("tnum px-3 py-2 text-right font-semibold", r.qty < 0 ? "text-danger" : "text-ok")}>
                      {r.qty > 0 ? `+${r.qty}` : r.qty}
                    </td>
                    <td className="tnum px-3 py-2 text-right text-ink-secondary">
                      {r.unitCostCents !== null ? eur(r.unitCostCents) : r.arrival ? "EK der Vorbestellung" : r.qty > 0 ? "Ø EK" : "–"}
                    </td>
                    <td className="px-3 py-2 text-ink-secondary">{r.note || (r.qty < 0 ? "Verkauf" : "Zugang")}</td>
                    <td className="px-3 py-2 text-xs">
                      {r.error ? <span className="text-danger">{r.error}</span> : <span className="text-ok">✓</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Submit disabled={rows.length === 0 || errors > 0}>
            {rows.length === 0 ? "Alles buchen" : `${rows.length} ${rows.length === 1 ? "Buchung" : "Buchungen"} buchen`}
          </Submit>
          {errors > 0 && (
            <span className="text-sm text-danger">
              {errors} {errors === 1 ? "Zeile ist" : "Zeilen sind"} noch nicht in Ordnung (rot markiert).
            </span>
          )}
          {duplicates.length > 0 && (
            <button type="button" onClick={dropDuplicates} className={buttonClass("secondary", "md")}>
              {duplicates.length === 1 ? "Schon gebuchte Zeile weglassen" : `${duplicates.length} schon gebuchte Zeilen weglassen`}
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

/** Kleiner Knopf in der Bestandszeile: Verkauf (−) oder Zugang (+) direkt buchen. */
export function QuickBook({
  productId,
  productName,
  onHand,
  direction = "out",
  label,
}: {
  productId: string;
  productName: string;
  onHand: number;
  direction?: "out" | "in";
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [state, action] = useActionState(quickBookAction, null);
  const lastState = useRef(state);

  useEffect(() => {
    if (state !== lastState.current) {
      lastState.current = state;
      if (state?.ok) setOpen(false);
    }
  }, [state]);

  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [open]);

  const isOut = direction === "out";
  return (
    <div className="inline-block text-left">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className={cn(buttonClass("secondary", "sm"), "whitespace-nowrap")}
        title={isOut ? "Verkauf / Abgang buchen" : "Zugang buchen"}
      >
        {label ?? (isOut ? "− Verkauf" : "+ Zugang")}
      </button>
      {open &&
        createPortal(
        <div
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 p-4 pt-[15vh] backdrop-blur-sm"
          onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}
        >
        <div role="dialog" aria-label={isOut ? "Verkauf buchen" : "Zugang buchen"} className="w-full max-w-sm rounded-xl border border-border-strong bg-surface p-4 shadow-2xl">
          <form action={action} className="flex flex-col gap-2">
            <input type="hidden" name="productId" value={productId} />
            <input type="hidden" name="direction" value={direction} />
            <p className="text-sm font-medium leading-snug">{productName}</p>
            <p className="text-xs text-ink-tertiary">
              {isOut ? `Im Lager: ${onHand} – die teuersten gehen zuerst raus.` : "Zugang ins Lager (EK netto je Stück)."}
            </p>
            <label className="text-xs text-ink-secondary">
              Menge
              <input
                type="number"
                name="qty"
                min={1}
                max={isOut ? Math.max(1, onHand) : undefined}
                defaultValue={1}
                required
                autoFocus
                className={cn(inputClass, "mt-1")}
              />
            </label>
            <label className="text-xs text-ink-secondary">
              {isOut ? "VK netto je Stück (optional, für die Marge)" : "EK netto je Stück"}
              <div className="mt-1">
                <MoneyInput name="unitCostCents" required={!isOut} placeholder={isOut ? "z. B. 4.885,00" : "z. B. 4.200,00"} />
              </div>
            </label>
            <label className="text-xs text-ink-secondary">
              Notiz (optional)
              <input
                name="note"
                placeholder={isOut ? "z. B. Rechnungsnr., Kunde" : "z. B. Lieferant, Rechnungsnr."}
                className={cn(inputClass, "mt-1")}
              />
            </label>
            {state?.error && <p className="text-xs text-danger">{state.error}</p>}
            <div className="mt-1 flex items-center gap-3">
              <Submit>{isOut ? "Ausbuchen" : "Einbuchen"}</Submit>
              <button type="button" onClick={() => setOpen(false)} className="text-sm text-ink-tertiary hover:text-ink">
                Abbrechen
              </button>
            </div>
          </form>
        </div>
        </div>,
          document.body
        )}
    </div>
  );
}
