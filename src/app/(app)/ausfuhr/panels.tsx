"use client";

import { useEffect, useRef, useState } from "react";
import { Mic, Square } from "lucide-react";
import type { AusfuhrEntwurf, AusfuhrJob, AusfuhrPosition, AusfuhrVorschau } from "@/lib/ausfuhr-types";
import {
  ausfuhrErstellenAction,
  ausfuhrKursAction,
  ausfuhrProtokollAction,
  ausfuhrSendenAction,
  ausfuhrVerstehenAction,
} from "@/server/actions/ausfuhr";
import { Badge, Card, buttonClass } from "@/components/ui";
import { Field, Input, Select, Textarea } from "@/components/form";
import { cn } from "@/lib/format";

const euro = (v: number) => v.toLocaleString("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " €";
const zahl = (s: string) => {
  const v = Number(s.replace(/\./g, "").replace(",", "."));
  return Number.isFinite(v) ? v : 0;
};
const rund2 = (v: number) => Math.round(v * 100) / 100;

function Fehler({ text }: { text: string | null }) {
  if (!text) return null;
  return <div className="mb-3 rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-sm text-danger">{text}</div>;
}

/** Diktat über das Mikrofon des Browsers (wo vorhanden), sonst Tastatur-Diktat des Geräts. */
function useDiktat(anhaengen: (t: string) => void) {
  const [laeuft, setLaeuft] = useState(false);
  const [moeglich, setMoeglich] = useState(false);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rec = useRef<any>(null);
  useEffect(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const w = window as any;
    setMoeglich(Boolean(w.SpeechRecognition || w.webkitSpeechRecognition) && window.isSecureContext);
  }, []);
  const start = () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const w = window as any;
    const R = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!R) return;
    const r = new R();
    r.lang = "de-DE";
    r.continuous = true;
    r.interimResults = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    r.onresult = (ev: any) => {
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        if (ev.results[i].isFinal) anhaengen(String(ev.results[i][0].transcript).trim());
      }
    };
    r.onend = () => setLaeuft(false);
    r.onerror = () => setLaeuft(false);
    rec.current = r;
    r.start();
    setLaeuft(true);
  };
  const stopp = () => rec.current?.stop();
  return { laeuft, moeglich, start, stopp };
}

function Sendung({
  start,
  vorschau,
  onJob,
}: {
  start: AusfuhrEntwurf;
  vorschau: AusfuhrVorschau;
  onJob: (j: AusfuhrJob) => void;
}) {
  const [en, setEn] = useState(start);
  const [job, setJob] = useState<AusfuhrJob | null>(null);
  const [arbeitet, setArbeitet] = useState(false);
  const [fehler, setFehler] = useState<string | null>(null);
  const [bruttoFest, setBruttoFest] = useState(false);

  const netto = rund2(en.positionen.reduce((a, p) => a + p.menge * p.kgJeEinheit, 0));
  const summe = en.positionen.reduce((a, p) => a + p.menge * p.eurPreis, 0);
  const summeUsd = en.positionen.every((p) => p.usdPreis !== null)
    ? en.positionen.reduce((a, p) => a + p.menge * (p.usdPreis ?? 0), 0)
    : null;

  const setPos = (i: number, teil: Partial<AusfuhrPosition>) =>
    setEn((alt) => {
      const positionen = alt.positionen.map((p, j) => (j === i ? { ...p, ...teil } : p));
      const neuNetto = rund2(positionen.reduce((a, p) => a + p.menge * p.kgJeEinheit, 0));
      return { ...alt, positionen, bruttoKg: bruttoFest ? alt.bruttoKg : rund2(neuNetto + 1) };
    });

  const erstellen = async () => {
    if (!window.confirm(`Rechnung über ${euro(summe)} jetzt in Lexware abschließen und Dokumente ablegen?`)) return;
    setArbeitet(true);
    setFehler(null);
    const r = await ausfuhrErstellenAction(en);
    setArbeitet(false);
    if (!r.ok) return setFehler(r.fehler);
    setJob(r.daten);
    onJob(r.daten);
  };

  if (job) return <Erstellt job={job} />;

  return (
    <Card title={`Sendung an ${vorschau.kontakte.find((k) => k.id === en.contactId)?.name ?? en.kundeText}`}>
      <Fehler text={fehler} />
      {en.hinweise.length > 0 && (
        <ul className="mb-4 list-disc space-y-1 rounded-md border border-warn/20 bg-warn-soft px-3 py-2 pl-7 text-sm text-warn">
          {en.hinweise.map((h, i) => (
            <li key={i}>{h}</li>
          ))}
        </ul>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Kunde (Lexware)" required>
          <Select value={en.contactId ?? ""} onChange={(e) => setEn({ ...en, contactId: e.target.value || null })}>
            <option value="">– bitte wählen –</option>
            {vorschau.kontakte.map((k) => (
              <option key={k.id} value={k.id}>
                {k.name}
                {k.ort ? ` · ${k.ort}` : ""}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="AGV-Ordner" required hint="Wird für diesen Kunden gemerkt.">
          <Input list="agv-ordner" value={en.agvOrdner} onChange={(e) => setEn({ ...en, agvOrdner: e.target.value })} />
        </Field>
      </div>
      <datalist id="agv-ordner">
        {vorschau.ordner.map((o) => (
          <option key={o} value={o} />
        ))}
      </datalist>

      <div className="mt-4 space-y-3">
        {en.positionen.map((p, i) => (
          <div key={i} className="rounded-lg border border-border p-3">
            <Field label={`Position ${i + 1} – Bezeichnung wie auf der Rechnung`}>
              <Input value={p.name} onChange={(e) => setPos(i, { name: e.target.value })} />
            </Field>
            <div className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-5">
              <Field label="Menge">
                <Input inputMode="decimal" defaultValue={String(p.menge)} onChange={(e) => setPos(i, { menge: zahl(e.target.value) })} />
              </Field>
              <Field label="Einheit">
                <Input value={p.einheit} onChange={(e) => setPos(i, { einheit: e.target.value })} />
              </Field>
              <Field label="Dollar je Einheit">
                <Input value={p.usdPreis === null ? "–" : p.usdPreis.toLocaleString("de-DE")} disabled />
              </Field>
              <Field label="Euro je Einheit">
                <Input
                  inputMode="decimal"
                  defaultValue={p.eurPreis.toLocaleString("de-DE")}
                  onChange={(e) => setPos(i, { eurPreis: zahl(e.target.value) })}
                />
              </Field>
              <Field label="kg je Einheit">
                <Input
                  inputMode="decimal"
                  defaultValue={p.kgJeEinheit ? String(p.kgJeEinheit).replace(".", ",") : ""}
                  onChange={(e) => setPos(i, { kgJeEinheit: zahl(e.target.value) })}
                />
              </Field>
            </div>
            <div className="mt-2 flex flex-wrap items-end justify-between gap-3">
              <Field label="Aus dem Lager" className="min-w-[260px] flex-1">
                <Select value={p.productId ?? ""} onChange={(e) => setPos(i, { productId: e.target.value || null })}>
                  <option value="">– nicht aus dem Lager (Durchläufer) –</option>
                  {vorschau.lager.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name} (im Lager: {l.onHand})
                    </option>
                  ))}
                </Select>
              </Field>
              <div className="pb-2 text-right text-sm text-ink-secondary">{euro(p.menge * p.eurPreis)}</div>
            </div>
            {(() => {
              const l = vorschau.lager.find((x) => x.id === p.productId);
              return l && l.onHand < p.menge ? (
                <p className="mt-1 text-xs text-danger">Nur {l.onHand} im Lager – Menge prüfen oder „nicht aus dem Lager“ wählen.</p>
              ) : null;
            })()}
          </div>
        ))}
      </div>

      <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Field label="Netto gesamt">
          <Input value={`${String(netto).replace(".", ",")} kg`} disabled />
        </Field>
        <Field label="Brutto gesamt (kg)">
          <Input
            inputMode="decimal"
            key={bruttoFest ? "fest" : String(en.bruttoKg)}
            defaultValue={String(en.bruttoKg).replace(".", ",")}
            onChange={(e) => {
              setBruttoFest(true);
              setEn({ ...en, bruttoKg: zahl(e.target.value) });
            }}
          />
        </Field>
        <Field label="Packstücke">
          <Input inputMode="numeric" defaultValue={String(en.packstuecke)} onChange={(e) => setEn({ ...en, packstuecke: Math.round(zahl(e.target.value)) })} />
        </Field>
        <label className="flex items-end gap-2 pb-2 text-sm">
          <input
            type="checkbox"
            checked={en.usdHandelsrechnung}
            disabled={summeUsd === null}
            onChange={(e) => setEn({ ...en, usdHandelsrechnung: e.target.checked })}
          />
          Handelsrechnung auch in Dollar
        </label>
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
        <div className="text-sm">
          <span className="text-lg font-semibold">{euro(summe)}</span>
          {summeUsd !== null && <span className="ml-2 text-ink-secondary">für {summeUsd.toLocaleString("de-DE")} $</span>}
        </div>
        <button type="button" disabled={arbeitet} onClick={erstellen} className={cn(buttonClass("primary"), arbeitet && "cursor-wait opacity-60")}>
          {arbeitet ? "Wird erstellt…" : "Rechnung erstellen + ablegen"}
        </button>
      </div>
    </Card>
  );
}

function Erstellt({ job: start, startProtokoll = [] }: { job: AusfuhrJob; startProtokoll?: string[] }) {
  const [job, setJob] = useState(start);
  const [arbeitet, setArbeitet] = useState(false);
  const [fehler, setFehler] = useState<string | null>(null);
  const [protokoll, setProtokoll] = useState<string[]>(startProtokoll);
  const [beobachten, setBeobachten] = useState(false);

  useEffect(() => {
    if (!beobachten) return;
    let n = 0;
    const t = setInterval(async () => {
      n++;
      const r = await ausfuhrProtokollAction(job.rechnungsNr);
      if (r.ok) setProtokoll(r.daten);
      if (n >= 24 || (r.ok && r.daten.some((z) => z.includes("GESENDET") || z.includes("FEHLER")))) {
        clearInterval(t);
        setBeobachten(false);
      }
    }, 5000);
    return () => clearInterval(t);
  }, [beobachten, job.rechnungsNr]);

  const senden = async () => {
    if (!window.confirm(`${job.rechnungsNr} jetzt an Zoll24 schicken und drucken?`)) return;
    setArbeitet(true);
    setFehler(null);
    const r = await ausfuhrSendenAction(job.id);
    setArbeitet(false);
    if (!r.ok) return setFehler(r.fehler);
    setJob(r.daten);
    setBeobachten(true);
  };

  const gesendet = protokoll.some((z) => z.includes("GESENDET"));
  const versandFehler = protokoll.find((z) => z.includes("FEHLER"));

  return (
    <Card
      title={
        <span className="flex flex-wrap items-center gap-2">
          {job.rechnungsNr} · {job.kunde}
          <Badge tone={job.status === "GESENDET" ? "green" : "amber"}>{job.status === "GESENDET" ? "abgeschickt" : "erstellt, nicht abgeschickt"}</Badge>
        </span>
      }
    >
      <Fehler text={fehler} />
      <div className="text-sm text-ink-secondary">
        {euro(job.summeEur)} · abgelegt in <span className="break-all text-ink">{job.ablage}</span>
      </div>
      {job.ablageHinweis && <div className="mt-2 text-sm text-warn">{job.ablageHinweis}</div>}
      {job.lager && (
        <div className={cn("mt-2 text-sm", job.lager.startsWith("Lager NICHT") ? "text-danger" : "text-ok")}>{job.lager}</div>
      )}
      <div className="mt-1 text-xs text-ink-tertiary">{job.dateien.join(" · ")}</div>
      {job.status === "ERSTELLT" ? (
        <div className="mt-3">
          <button type="button" disabled={arbeitet} onClick={senden} className={cn(buttonClass("primary"), arbeitet && "cursor-wait opacity-60")}>
            {arbeitet ? "Bitte warten…" : "An Zoll24 abschicken + drucken"}
          </button>
        </div>
      ) : (
        <div className="mt-3 text-sm">
          {versandFehler ? (
            <span className="text-danger">Versand fehlgeschlagen: {versandFehler}</span>
          ) : gesendet ? (
            <span className="text-ok">Mail an Zoll24 ist raus, Ausdrucke laufen.</span>
          ) : beobachten ? (
            <span className="text-ink-secondary">Im Postausgang – der Versand-Dienst schickt gleich ab…</span>
          ) : (
            <span className="text-ink-secondary">Im Postausgang abgelegt – noch keine Bestätigung vom Versand-Dienst.</span>
          )}
          {protokoll.length > 0 && (
            <ul className="mt-2 space-y-0.5 text-xs text-ink-tertiary">
              {protokoll.map((z, i) => (
                <li key={i}>{z}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Card>
  );
}

export function AusfuhrPanel({
  jobs,
  protokolle,
  kurs,
  kursStand,
  bereit = true,
}: {
  jobs: AusfuhrJob[];
  protokolle: Record<string, string[]>;
  kurs: number;
  kursStand: string;
  bereit?: boolean; // Lexware + KI-Schlüssel vorhanden
}) {
  const [text, setText] = useState("");
  const [arbeitet, setArbeitet] = useState(false);
  const [fehler, setFehler] = useState<string | null>(null);
  const [vorschau, setVorschau] = useState<AusfuhrVorschau | null>(null);
  const [lauf, setLauf] = useState(0);
  const [neu, setNeu] = useState<string[]>([]);
  const [kursText, setKursText] = useState(String(kurs).replace(".", ","));
  const [kursInfo, setKursInfo] = useState(`Stand ${kursStand}`);
  const diktat = useDiktat((t) => setText((alt) => (alt ? `${alt} ${t}` : t)));

  const verstehen = async () => {
    setArbeitet(true);
    setFehler(null);
    const r = await ausfuhrVerstehenAction(text);
    setArbeitet(false);
    if (!r.ok) return setFehler(r.fehler);
    setVorschau(r.daten);
    setLauf((n) => n + 1);
  };

  const kursSpeichern = async () => {
    const r = await ausfuhrKursAction(zahl(kursText));
    setKursInfo(r.ok ? "gespeichert – gilt ab der nächsten Ansage" : r.fehler);
  };

  return (
    <div className="space-y-4">
      <Card title="Ansage: welche Cases an welchen Kunden">
        <Fehler text={fehler} />
        {diktat.moeglich && (
          <button
            type="button"
            onClick={diktat.laeuft ? diktat.stopp : diktat.start}
            className={cn(
              "mb-3 flex w-full items-center justify-center gap-2 rounded-xl border px-4 py-4 text-base font-semibold transition-colors",
              diktat.laeuft
                ? "animate-pulse border-danger bg-danger-soft text-danger"
                : "border-accent/40 bg-accent-soft text-accent hover:bg-accent/15"
            )}
          >
            {diktat.laeuft ? <Square className="h-5 w-5" /> : <Mic className="h-5 w-5" />}
            {diktat.laeuft ? "Ich höre zu … zum Beenden tippen" : "Mikrofon: Ausfuhr ansagen"}
          </button>
        )}
        <Textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={4}
          placeholder="z. B.: An Kunde A 4 Cases NFL Chrome Hobby, 5.585 Dollar das Case. An Kunde B 2 Cases Disney Mint zu 3.900 Euro."
          className="min-h-[110px] text-base"
        />
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={arbeitet || !text.trim() || !bereit}
            onClick={verstehen}
            className={cn(buttonClass("primary"), (arbeitet || !text.trim() || !bereit) && "opacity-60")}
          >
            {arbeitet ? "Wird verstanden…" : "Vorschau"}
          </button>
          {text && (
            <button type="button" onClick={() => { setText(""); setVorschau(null); setFehler(null); }} className={buttonClass("ghost")}>
              Leeren
            </button>
          )}
        </div>
        {!bereit && <p className="mt-2 text-xs text-warn">Für die Vorschau zuerst oben Lexware und den KI-Schlüssel einrichten.</p>}
        {!diktat.moeglich && (
          <p className="mt-2 text-xs text-ink-tertiary">
            Das Mikrofon-Feld gibt es nur, wenn das ERP am Mac über http://localhost:3999 geöffnet ist (Chrome oder
            Safari). Am Handy: ins Textfeld tippen und das Mikrofon der Tastatur benutzen.
          </p>
        )}
        <div className="mt-4 flex flex-wrap items-end gap-2 border-t border-border pt-3">
          <Field label="Kurs: 1 € = … $" className="w-40">
            <Input inputMode="decimal" value={kursText} onChange={(e) => setKursText(e.target.value)} />
          </Field>
          <button type="button" onClick={kursSpeichern} className={buttonClass("secondary")}>
            Kurs speichern
          </button>
          <span className="pb-2 text-xs text-ink-tertiary">{kursInfo}</span>
        </div>
      </Card>

      {vorschau?.entwuerfe.map((en, i) => (
        <Sendung key={`${lauf}-${i}`} start={en} vorschau={vorschau} onJob={(j) => setNeu((alt) => [...alt, j.id])} />
      ))}

      {jobs.filter((j) => !neu.includes(j.id)).length > 0 && (
        <div className="space-y-3">
          <h2 className="pt-2 text-sm font-medium text-ink-secondary">Letzte Ausfuhren</h2>
          {jobs
            .filter((j) => !neu.includes(j.id))
            .map((j) => (
              <Erstellt key={j.id} job={j} startProtokoll={protokolle[j.id] ?? []} />
            ))}
        </div>
      )}
    </div>
  );
}
