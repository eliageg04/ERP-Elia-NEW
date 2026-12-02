import Link from "next/link";
import { getCurrentUser } from "@/server/auth";
import { PageHeader, Card } from "@/components/ui";
import { ActionButton } from "@/components/form";
import { backupNowAction, resetAllDataAction } from "@/server/actions/settings";
import { backupsSupported, lastBackupAt, listBackups } from "@/server/services/backup";
import { formatDateTime } from "@/lib/format";

export const dynamic = "force-dynamic";
export const metadata = { title: "Einstellungen" };

const SECTIONS = [
  { href: "/lexware", title: "Lexware", desc: "Verbindung, Abgleich, Zoll24-Ordner" },
  { href: "/settings/users", title: "Benutzer", desc: "Wer darf ins ERP (nur Admin)" },
  { href: "/settings/company", title: "Unternehmen", desc: "Firmenname, Währung" },
];

// Selten gebraucht – nicht im Menü, aber erreichbar
const MORE = [
  { href: "/products", label: "Produktliste" },
  { href: "/inventory/movements", label: "Alle Lagerbewegungen" },
  { href: "/imports", label: "Import (CSV/Excel)" },
  { href: "/customer-orders", label: "Kundenbestellungen" },
  { href: "/shipments", label: "Versand" },
  { href: "/settings/integrations", label: "Integrationen (UPS, KI)" },
  { href: "/settings/units", label: "Einheiten" },
  { href: "/settings/mappings", label: "Produkt-Zuordnungen" },
  { href: "/audit-log", label: "Änderungsprotokoll" },
];

export default async function SettingsPage() {
  const user = await getCurrentUser();
  const lastBackup = backupsSupported() ? await lastBackupAt() : null;
  const backupCount = backupsSupported() ? listBackups().length : 0;
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Einstellungen" />
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {SECTIONS.map((s) => (
          <Link key={s.href} href={s.href} className="rounded-lg border border-border bg-surface p-4 transition-colors hover:border-border-strong hover:bg-canvas">
            <h2 className="text-sm font-semibold">{s.title}</h2>
            <p className="mt-1 text-sm text-ink-secondary">{s.desc}</p>
          </Link>
        ))}
      </div>

      <Card title="Datenexport">
        <p className="mb-3 text-sm text-ink-secondary">
          Alle Kerndaten als CSV (Semikolon-getrennt, Excel-kompatibel):
        </p>
        <div className="flex flex-wrap gap-2">
          {[
            ["products", "Produkte"],
            ["inventory", "Bestand"],
            ["customers", "Kunden"],
            ["suppliers", "Großhändler"],
            ["invoices", "Rechnungen"],
            ["payments", "Zahlungen"],
          ].map(([type, label]) => (
            <a
              key={type}
              href={`/api/v1/export?type=${type}`}
              className="rounded-md border border-border-strong bg-surface px-3 py-1.5 text-sm font-medium hover:bg-canvas"
            >
              {label}
            </a>
          ))}
        </div>
      </Card>

      <Card title="Sicherung">
        {backupsSupported() ? (
          <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
            <p className="text-ink-secondary">
              Das ERP sichert sich jeden Tag automatisch (die letzten 30 Tage bleiben im Ordner{" "}
              <span className="font-mono text-xs">backups</span>).
              <br />
              Letzte Sicherung: <span className="font-medium text-ink">{lastBackup ? formatDateTime(lastBackup) : "noch keine"}</span>
              {backupCount > 0 && <span className="text-ink-tertiary"> · {backupCount} Sicherungen vorhanden</span>}
            </p>
            <ActionButton action={backupNowAction} size="md">
              Jetzt sichern
            </ActionButton>
          </div>
        ) : (
          <p className="text-sm text-ink-secondary">Die Online-Version wird vom Hoster gesichert.</p>
        )}
      </Card>

      <Card title="Weitere Bereiche">
        <div className="flex flex-wrap gap-2">
          {MORE.map((m) => (
            <Link
              key={m.href}
              href={m.href}
              className="rounded-full border border-border-strong px-3 py-1 text-sm text-ink-secondary hover:bg-canvas hover:text-ink"
            >
              {m.label}
            </Link>
          ))}
        </div>
      </Card>

      {user?.role === "ADMIN" && (
        <details className="rounded-xl border border-danger/30 bg-surface">
          <summary className="cursor-pointer select-none px-4 py-3 text-sm text-danger">Gefahrenbereich: alles auf null</summary>
          <div className="border-t border-border px-4 py-4">
          <p className="mb-3 text-sm text-ink-secondary">
            Löscht <strong>alle Produkte, Bestände, Vorbestellungen, Verkäufe, Rechnungen und Importe</strong> –
            für einen sauberen Neustart mit frischen Import-Dateien. Großhändler, Kunden, Benutzer und
            Einstellungen bleiben erhalten. Das kann nicht rückgängig gemacht werden.
          </p>
          <ActionButton
            action={resetAllDataAction}
            variant="danger"
            size="md"
            confirmMessage="Wirklich ALLE Produkte, Bestände, Bestellungen und Importe unwiderruflich löschen? Großhändler, Kunden und Benutzer bleiben erhalten."
          >
            Alle Daten löschen
          </ActionButton>
          <p className="mt-2 text-xs text-ink-tertiary">Vor dem Löschen wird automatisch eine Sicherung angelegt.</p>
          </div>
        </details>
      )}

      {user?.role !== "ADMIN" && (
        <p className="text-sm text-ink-tertiary">
          Hinweis: Benutzerverwaltung und Integrationen erfordern Admin-Rechte.
        </p>
      )}
    </div>
  );
}
