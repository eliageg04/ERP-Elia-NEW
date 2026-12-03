import Link from "next/link";
import { db } from "@/server/db";
import { requireUser } from "@/server/auth";
import { getLexwareConfig } from "@/server/services/lexware";
import { getAiApiKey } from "@/server/services/pdf-extract";
import {
  DECISION_LABELS,
  getLastSync,
  getSyncSince,
  isSyncRunning,
  maybeAutoSync,
  isCompleteSuggestion,
} from "@/server/services/lexware-autopilot";
import {
  deleteAliasAction,
  ignoreLexwareDocAction,
  resolveLexwareDocAction,
  retryLexwareDocAction,
  saveSyncSinceAction,
  syncLexwareAction,
  saveZoll24FolderAction,
  resolveExportAction,
  retryExportAction,
  connectLexwareAction,
  saveAiKeyAction,
  acceptAllSuggestionsAction,
} from "@/server/actions/lexware";
import { PurchaseLinesForm } from "./purchase-lines-form";
import { getZoll24Folder } from "@/server/services/zoll24";
import { getStockMap } from "@/server/services/inventory";
import { PageHeader, Card, Badge, Table, THead, Th, Td, Tr, EmptyState } from "@/components/ui";
import { ActionButton, ActionForm, Field, Input, Select, SubmitButton } from "@/components/form";
import { formatEur } from "@/lib/money";
import { formatDate } from "@/lib/format";

export const dynamic = "force-dynamic";
export const metadata = { title: "Lexware-Abgleich" };

const SALE_OPTIONS = ["FROM_STOCK", "PASSTHROUGH", "IGNORE"];
const PURCHASE_OPTIONS = ["STOCK", "PREORDER", "EXISTING_PO", "PASSTHROUGH", "IGNORE"];

function centsToInput(cents: number | null) {
  return cents == null ? "" : (cents / 100).toFixed(2).replace(".", ",");
}

function formatDateTime(iso: string | null) {
  if (!iso) return "noch nie";
  return new Date(iso).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" });
}

type DocWithLines = Awaited<ReturnType<typeof loadOpenDocs>>[number];

function loadOpenDocs() {
  return db.lexwareDoc.findMany({
    where: { status: "OPEN" },
    include: { lines: { orderBy: { position: "asc" } } },
    // Einkäufe vor Verkäufen: Ware muss erst im Lager sein, bevor sie verkauft wird
    orderBy: [{ date: "asc" }, { kind: "asc" }, { number: "asc" }],
  });
}

function QuestionCard({
  doc,
  products,
  aiEnabled,
  stock,
}: {
  doc: DocWithLines;
  products: Array<{ id: string; name: string }>;
  aiEnabled: boolean;
  stock: Map<string, number>;
}) {
  const isSale = doc.kind === "SALE";
  const options = isSale ? SALE_OPTIONS : PURCHASE_OPTIONS;
  const openLines = doc.lines.filter((l) => l.status === "OPEN");
  const doneLines = doc.lines.filter((l) => l.status !== "OPEN");
  return (
    <Card
      title={
        <span className="flex flex-wrap items-center gap-2">
          <Badge tone={isSale ? "green" : "blue"}>{isSale ? "Verkauf" : "Einkauf"}</Badge>
          <span>{doc.number ?? "ohne Nummer"}</span>
          <span className="font-normal text-ink-secondary">· {doc.contactName ?? "unbekannt"}</span>
          <span className="font-normal text-ink-tertiary">
            · {formatDate(doc.date)} · {formatEur(doc.totalCents)} {isSale ? "" : "brutto"}
          </span>
        </span>
      }
    >
      {doc.note && <p className="mb-3 rounded-md bg-warn-soft px-3 py-2 text-sm text-warn">{doc.note}</p>}
      {!isSale && (
        <p className="mb-3 text-sm">
          <a href={`/lexware/beleg/${doc.id}`} target="_blank" rel="noreferrer" className="font-medium text-accent hover:underline">
            Rechnung ansehen (PDF) ↗
          </a>
        </p>
      )}
      {!isSale && doc.lines.length === 0 && <PurchaseLinesForm docId={doc.id} products={products} />}

      {doneLines.length > 0 && (
        <ul className="mb-3 flex flex-col gap-1 text-sm text-ink-secondary">
          {doneLines.map((l) => (
            <li key={l.id}>
              ✓ {l.name} – {l.result}
            </li>
          ))}
        </ul>
      )}

      {openLines.length > 0 && (
        <ActionForm action={resolveLexwareDocAction} className="flex flex-col gap-4">
          <input type="hidden" name="docId" value={doc.id} />
          {openLines.map((l) => (
            <div key={l.id} className="rounded-lg border border-border bg-canvas/50 p-3">
              <input type="hidden" name="lineId" value={l.id} />
              <div className="mb-2 text-sm">
                <span className="font-medium text-ink">{l.name}</span>
                <span className="ml-2 text-ink-tertiary">
                  Rechnung: {l.qty} × {l.unit ?? "Stück"}
                  {l.unitNetCents != null && ` à ${formatEur(l.unitNetCents)} netto`}
                </span>
                {l.question && <p className="mt-1 text-warn">{l.question}</p>}
              </div>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                <Field label="Was ist das?">
                  <Select name={`decision:${l.id}`} defaultValue={l.decision ?? ""} required>
                    <option value="" disabled>
                      – bitte wählen –
                    </option>
                    {options.map((o) => (
                      <option key={o} value={o}>
                        {DECISION_LABELS[o]}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Produkt im Lager" className="lg:col-span-2">
                  <Select name={`product:${l.id}`} defaultValue={l.productId ?? ""}>
                    <option value="">– keins / neues unten eintragen –</option>
                    {products.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </Select>
                  <Input name={`newName:${l.id}`} placeholder="oder neuer Produktname" className="mt-1" />
                </Field>
                <Field
                  label={isSale ? "Davon aus dem Lager" : "Menge (Cases)"}
                  hint={isSale && l.productId ? `im Lager: ${stock.get(l.productId) ?? 0}` : undefined}
                >
                  <Input name={`cases:${l.id}`} inputMode="numeric" defaultValue={l.caseQty ?? ""} placeholder={`aus ${l.qty} ${l.unit ?? ""}`} />
                </Field>
                {isSale ? (
                  <Field label="Verkauf netto je Case">
                    <Input value={centsToInput(l.caseNetCents ?? l.unitNetCents)} readOnly className="text-ink-tertiary" />
                  </Field>
                ) : (
                  <Field label="EK netto je Case">
                    <Input name={`price:${l.id}`} inputMode="decimal" defaultValue={centsToInput(l.caseNetCents)} placeholder="z. B. 3900,00" />
                  </Field>
                )}
              </div>
            </div>
          ))}
          <div>
            <SubmitButton>Übernehmen</SubmitButton>
          </div>
        </ActionForm>
      )}

      <div className="mt-3 flex flex-wrap gap-2 border-t border-border pt-3">
        <ActionButton action={ignoreLexwareDocAction} hiddenFields={{ docId: doc.id }} confirmMessage="Diese Rechnung ignorieren? Es wird nichts gebucht.">
          Ignorieren
        </ActionButton>
        {!isSale && aiEnabled && doneLines.length === 0 && (
          <ActionButton action={retryLexwareDocAction} hiddenFields={{ docId: doc.id }}>
            Beleg neu einlesen
          </ActionButton>
        )}
      </div>
    </Card>
  );
}

export default async function LexwarePage({ searchParams }: { searchParams: Promise<{ ki?: string }> }) {
  const { ki } = await searchParams;
  const user = await requireUser();
  await maybeAutoSync();

  const [zollFolder, exports] = await Promise.all([
    getZoll24Folder(),
    db.exportDeclaration.findMany({ where: { status: { not: "IGNORED" } }, orderBy: [{ status: "asc" }, { createdAt: "desc" }], take: 40 }),
  ]);
  const [cfg, aiKey, since, lastSync, openDocs, doneDocs, aliases, products] = await Promise.all([
    getLexwareConfig(),
    getAiApiKey(),
    getSyncSince(),
    getLastSync(),
    loadOpenDocs(),
    db.lexwareDoc.findMany({
      where: { OR: [{ status: "DONE" }, { status: "SKIPPED", note: "Ignoriert" }] },
      include: { lines: true },
      orderBy: { createdAt: "desc" },
      take: 30,
    }),
    db.productAlias.findMany({ orderBy: { updatedAt: "desc" } }),
    db.product.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  const productName = new Map(products.map((p) => [p.id, p.name]));
  const stockByProduct = new Map([...(await getStockMap()).entries()].map(([id, st]) => [id, st.onHand]));
  // Rechnungen, bei denen jede offene Position einen vollständigen Vorschlag hat
  const readyCount = openDocs.filter(
    (d) =>
      d.lines.some((l) => l.status === "OPEN") &&
      d.lines
        .filter((l) => l.status === "OPEN")
        .every(
          (l) =>
            isCompleteSuggestion(d.kind, l) &&
            // Verkauf aus dem Lager nur, wenn genug da ist
            !(d.kind === "SALE" && l.decision === "FROM_STOCK" && (stockByProduct.get(l.productId ?? "") ?? 0) < (l.caseQty ?? 0))
        )
  ).length;
  const running = isSyncRunning();

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Lexware-Abgleich"
        subtitle="Das ERP liest deine Rechnungen aus Lexware, bucht Eindeutiges selbst und fragt dich nur bei Unklarem."
        actions={
          cfg ? (
            <ActionButton action={syncLexwareAction} variant="primary" size="md">
              Jetzt abgleichen
            </ActionButton>
          ) : undefined
        }
      />

      {!cfg && (
        <Card title="Lexware verbinden (einmalig, 2 Minuten)">
          <ol className="mb-4 list-decimal space-y-1 pl-5 text-sm text-ink-secondary">
            <li>
              In Lexware Office oben rechts auf dein Profil → <span className="text-ink">Einstellungen</span> →{" "}
              <span className="text-ink">Öffentliche API</span> (bzw. „Erweiterungen → Lexware API“).
            </li>
            <li>„Neuen Schlüssel erstellen“ klicken und den Schlüssel kopieren.</li>
            <li>Hier einfügen und „Verbinden“ klicken – das ERP prüft den Schlüssel sofort.</li>
          </ol>
          {user.role === "ADMIN" ? (
            <ActionForm action={connectLexwareAction} className="flex flex-wrap items-end gap-2">
              <Field label="API-Schlüssel aus Lexware" className="min-w-[280px] flex-1">
                <Input name="apiKey" type="password" autoComplete="off" required placeholder="Schlüssel einfügen" />
              </Field>
              <Field label="Rechnungen ab" hint="Ältere sind schon im Bestand">
                <Input type="date" name="since" defaultValue={since} required className="w-44" />
              </Field>
              <SubmitButton>Verbinden</SubmitButton>
            </ActionForm>
          ) : (
            <p className="text-sm text-ink-tertiary">Das kann nur ein Admin einrichten.</p>
          )}
        </Card>
      )}

      {cfg && (
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-xl border border-border bg-surface px-4 py-3 text-sm">
          <span>
            <span className="text-ink-tertiary">Letzter Abgleich: </span>
            <span className="font-medium">{running ? "läuft gerade …" : formatDateTime(lastSync)}</span>
          </span>
          <span className="text-ink-tertiary">automatisch alle 15 Minuten</span>
          {user.role === "ADMIN" && (
            <ActionForm action={saveSyncSinceAction} className="ml-auto flex items-center gap-2">
              <span className="text-ink-tertiary">Rechnungen ab</span>
              <Input type="date" name="since" defaultValue={since} required className="w-40" />
              <SubmitButton size="sm" variant="secondary">
                Speichern
              </SubmitButton>
            </ActionForm>
          )}
        </div>
      )}

      {cfg && !aiKey && user.role === "ADMIN" && (
        <details id="ki" open={ki === "1"} className="rounded-xl border border-border bg-surface">
          <summary className="cursor-pointer select-none px-4 py-3 text-sm text-ink-secondary hover:text-ink">
            KI-Schlüssel: für Spracheingabe, Ausfuhr und automatisches Lesen von Einkaufsrechnungen
          </summary>
          <div className="border-t border-border px-4 py-4 text-sm">
            <p className="mb-3 text-ink-secondary">
              Ohne KI-Schlüssel trägst du bei neuen Einkäufen kurz ein, was auf der Rechnung steht. Mit Schlüssel (von
              console.anthropic.com) liest das ERP die PDFs selbst und schlägt alles vor.
            </p>
            <ActionForm action={saveAiKeyAction} className="flex flex-wrap items-end gap-2">
              <Field label="KI-Schlüssel" className="min-w-[280px] flex-1">
                <Input name="apiKey" type="password" autoComplete="off" required placeholder="sk-ant-…" />
              </Field>
              <SubmitButton size="sm">Speichern</SubmitButton>
            </ActionForm>
          </div>
        </details>
      )}

      <section className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-ink-secondary">Offene Fragen ({openDocs.length})</h2>
          {readyCount > 1 && (
            <ActionButton
              action={acceptAllSuggestionsAction}
              variant="primary"
              size="md"
              confirmMessage={`${readyCount} Rechnungen mit dem Vorschlag übernehmen? Bitte vorher kurz drüberschauen.`}
            >
              Alle {readyCount} Vorschläge übernehmen
            </ActionButton>
          )}
        </div>
        {openDocs.length === 0 ? (
          <EmptyState title="Keine offenen Fragen" hint="Alles aus Lexware ist im Lager verbucht." />
        ) : (
          openDocs.map((doc) => <div key={doc.id} data-doc={doc.number ?? doc.id}>
              <QuestionCard doc={doc} products={products} aiEnabled={Boolean(aiKey)} stock={stockByProduct} />
            </div>)
        )}
      </section>

      <details className="rounded-xl border border-border bg-surface" open={Boolean(zollFolder) || exports.length > 0}>
        <summary className="cursor-pointer select-none px-4 py-3 text-sm font-semibold hover:bg-canvas/60">
          Ausfuhranmeldungen (Zoll24)
          {!zollFolder && <span className="ml-2 font-normal text-ink-tertiary">– noch nicht eingerichtet</span>}
        </summary>
        <div className="border-t border-border px-4 py-4">
        <p className="mb-3 text-sm text-ink-secondary">
          Das ERP liest die Ausfuhranmeldungen aus dem Ordner, in dem dein Zoll24-Chat sie ablegt, und gleicht sie mit
          der Lexware-Rechnung ab. Passt etwas nicht, steht es hier.
        </p>
        {user.role === "ADMIN" && (
          <ActionForm action={saveZoll24FolderAction} className="mb-4 flex flex-wrap items-end gap-2">
            <Field label="Ordner auf dem Mac" className="min-w-[280px] flex-1">
              <Input name="folder" defaultValue={zollFolder ?? ""} placeholder="z. B. ~/Desktop/Ausfuhranmeldungen" />
            </Field>
            <SubmitButton size="sm">Speichern</SubmitButton>
          </ActionForm>
        )}
        {exports.length === 0 ? (
          <p className="text-sm text-ink-tertiary">
            {zollFolder ? "Noch keine Ausfuhranmeldungen seit dem Stichtag gefunden." : "Noch kein Ordner eingestellt."}
          </p>
        ) : (
          <Table>
            <THead>
              <tr>
                <Th>Datum</Th>
                <Th>MRN</Th>
                <Th>Rechnung</Th>
                <Th>Empfänger</Th>
                <Th align="right">Wert</Th>
                <Th>Status</Th>
                <Th></Th>
              </tr>
            </THead>
            <tbody>
              {exports.map((e) => (
                <Tr key={e.id}>
                  <Td>{formatDate(e.declaredAt ?? e.createdAt)}</Td>
                  <Td className="font-mono text-xs">{e.mrn ?? e.fileName}</Td>
                  <Td>{e.invoiceNumbers ?? "–"}</Td>
                  <Td className="text-ink-secondary">
                    {e.consignee ?? "–"}
                    {e.country && <span className="text-ink-tertiary"> · {e.country}</span>}
                  </Td>
                  <Td align="right">{e.valueCents ? formatEur(e.valueCents) : "–"}</Td>
                  <Td>
                    {e.status === "OK" ? (
                      <Badge tone="green">passt</Badge>
                    ) : (
                      <span>
                        <Badge tone={e.status === "ERROR" ? "red" : "amber"}>{e.status === "ERROR" ? "Fehler" : "prüfen"}</Badge>
                        {e.note && <span className="mt-1 block text-xs text-warn">{e.note}</span>}
                      </span>
                    )}
                  </Td>
                  <Td align="right">
                    {e.status !== "OK" && (
                      <span className="flex justify-end gap-1">
                        <ActionButton action={resolveExportAction} hiddenFields={{ id: e.id }}>
                          Passt
                        </ActionButton>
                        <ActionButton action={retryExportAction} hiddenFields={{ id: e.id }} variant="ghost">
                          Neu prüfen
                        </ActionButton>
                      </span>
                    )}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        )}
        </div>
      </details>

      {doneDocs.length > 0 && (
      <Card title="Zuletzt erledigt">
          <Table>
            <THead>
              <tr>
                <Th>Datum</Th>
                <Th>Rechnung</Th>
                <Th>Kunde / Lieferant</Th>
                <Th>Ergebnis</Th>
              </tr>
            </THead>
            <tbody>
              {doneDocs.map((d) => (
                <Tr key={d.id}>
                  <Td>{formatDate(d.date)}</Td>
                  <Td>
                    <Badge tone={d.kind === "SALE" ? "green" : "blue"}>{d.kind === "SALE" ? "Verkauf" : "Einkauf"}</Badge>{" "}
                    {d.number}
                  </Td>
                  <Td>{d.contactName}</Td>
                  <Td className="text-ink-secondary">
                    {d.status === "SKIPPED"
                      ? d.note ?? "übersprungen"
                      : d.lines.map((l) => `${l.name}: ${l.result ?? DECISION_LABELS[l.decision ?? ""] ?? ""}`).join(" · ")}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
      </Card>
      )}

      {aliases.length > 0 && (
      <details className="rounded-xl border border-border bg-surface">
        <summary className="cursor-pointer select-none px-4 py-3 text-sm font-semibold hover:bg-canvas/60">
          Gelernte Zuordnungen <span className="font-normal text-ink-tertiary">({aliases.length})</span>
        </summary>
        <div className="border-t border-border px-4 py-4">
          <Table>
            <THead>
              <tr>
                <Th>Bezeichnung auf Rechnungen</Th>
                <Th>Gehört zu</Th>
                <Th>Einheit</Th>
                <Th></Th>
              </tr>
            </THead>
            <tbody>
              {aliases.map((a) => (
                <Tr key={a.id}>
                  <Td>{a.label}</Td>
                  <Td>{a.passthrough ? <Badge>Durchläufer</Badge> : productName.get(a.productId ?? "") ?? "–"}</Td>
                  <Td className="text-ink-secondary">{a.unitsPerCase && a.unitsPerCase > 1 ? `${a.unitsPerCase} = 1 Case` : "1:1"}</Td>
                  <Td align="right">
                    <ActionButton action={deleteAliasAction} hiddenFields={{ aliasId: a.id }} variant="ghost">
                      Vergessen
                    </ActionButton>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </div>
      </details>
      )}
    </div>
  );
}
