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
} from "@/server/actions/lexware";
import { getZoll24Folder } from "@/server/services/zoll24";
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
    orderBy: { date: "asc" },
  });
}

function QuestionCard({ doc, products }: { doc: DocWithLines; products: Array<{ id: string; name: string }> }) {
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
                <Field label="Menge im Lager (Cases)">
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
        {!isSale && doneLines.length === 0 && (
          <ActionButton action={retryLexwareDocAction} hiddenFields={{ docId: doc.id }}>
            Beleg neu einlesen
          </ActionButton>
        )}
      </div>
    </Card>
  );
}

export default async function LexwarePage() {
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
      where: { status: { in: ["DONE", "SKIPPED"] } },
      include: { lines: true },
      orderBy: { createdAt: "desc" },
      take: 30,
    }),
    db.productAlias.findMany({ orderBy: { updatedAt: "desc" } }),
    db.product.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  const productName = new Map(products.map((p) => [p.id, p.name]));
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

      {(!cfg || !aiKey) && (
        <Card title="Einrichtung">
          <ul className="flex flex-col gap-2 text-sm">
            {!cfg && (
              <li>
                ⚠️ <span className="font-medium">Lexware ist noch nicht verbunden.</span> In Lexware unter Einstellungen →
                Öffentliche API einen Schlüssel erstellen und hier eintragen:{" "}
                <Link href="/settings/integrations" className="text-accent hover:underline">
                  Einstellungen → Integrationen
                </Link>
              </li>
            )}
            {!aiKey && (
              <li>
                ⚠️ <span className="font-medium">KI-Schlüssel fehlt.</span> Ohne ihn können Eingangsrechnungen nicht
                ausgelesen werden (Verkäufe funktionieren trotzdem).{" "}
                <Link href="/settings/integrations" className="text-accent hover:underline">
                  Einstellungen → Integrationen
                </Link>
              </li>
            )}
          </ul>
        </Card>
      )}

      <Card title="Status">
        <div className="flex flex-wrap items-end gap-x-10 gap-y-3 text-sm">
          <div>
            <div className="text-ink-tertiary">Letzter Abgleich</div>
            <div className="font-medium">{running ? "läuft gerade …" : formatDateTime(lastSync)}</div>
          </div>
          <div>
            <div className="text-ink-tertiary">Automatisch</div>
            <div className="font-medium">alle 15 Minuten, solange das ERP läuft</div>
          </div>
          {user.role === "ADMIN" ? (
            <ActionForm action={saveSyncSinceAction} className="flex items-end gap-2">
              <Field label="Rechnungen berücksichtigen ab">
                <Input type="date" name="since" defaultValue={since} required />
              </Field>
              <SubmitButton size="sm">Speichern</SubmitButton>
            </ActionForm>
          ) : (
            <div>
              <div className="text-ink-tertiary">Rechnungen ab</div>
              <div className="font-medium">{formatDate(new Date(since))}</div>
            </div>
          )}
        </div>
        <p className="mt-3 text-xs text-ink-tertiary">
          Tipp: Das Datum auf den Tag deiner letzten Inventur setzen – ältere Rechnungen stecken dann schon im Bestand.
        </p>
      </Card>

      <section className="flex flex-col gap-4">
        <h2 className="text-sm font-semibold text-ink-secondary">
          Offene Fragen ({openDocs.length})
        </h2>
        {openDocs.length === 0 ? (
          <EmptyState title="Keine offenen Fragen" hint="Alles aus Lexware ist im Lager verbucht." />
        ) : (
          openDocs.map((doc) => <QuestionCard key={doc.id} doc={doc} products={products} />)
        )}
      </section>

      <Card title="Ausfuhranmeldungen (Zoll24)">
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
      </Card>

      <Card title="Zuletzt erledigt">
        {doneDocs.length === 0 ? (
          <p className="text-sm text-ink-tertiary">Noch nichts übernommen.</p>
        ) : (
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
        )}
      </Card>

      <Card title="Gelernte Zuordnungen">
        {aliases.length === 0 ? (
          <p className="text-sm text-ink-tertiary">Noch nichts gelernt – das passiert automatisch mit deinen Antworten.</p>
        ) : (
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
        )}
      </Card>
    </div>
  );
}
