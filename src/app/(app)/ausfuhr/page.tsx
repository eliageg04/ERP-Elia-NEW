import { requireUser } from "@/server/auth";
import { getLexwareConfig } from "@/server/services/lexware";
import { getAiApiKey } from "@/server/services/pdf-extract";
import { ausfuhrVerfuegbar, getEinstellungen, listeJobs, versandProtokoll } from "@/server/services/ausfuhr";
import { PageHeader, Card } from "@/components/ui";
import { AusfuhrPanel } from "./panels";

export const dynamic = "force-dynamic";
export const metadata = { title: "Ausfuhr" };

export default async function AusfuhrPage() {
  await requireUser();
  const fehlt: string[] = [];
  if (!ausfuhrVerfuegbar()) fehlt.push("Der Zoll24-Ordner mit den Vorlagen fehlt auf diesem Rechner (~/Zoll24/vorlagen). Die Ausfuhr-Automatik läuft nur auf dem Mac mit dem Versand-Dienst.");
  if (!(await getLexwareConfig())) fehlt.push("Lexware ist nicht verbunden (Einstellungen → Integrationen → Lexware).");
  if (!(await getAiApiKey())) fehlt.push("Für die Spracheingabe fehlt der Anthropic-API-Schlüssel (Einstellungen → Integrationen → KI).");
  const e = getEinstellungen();
  const jobs = listeJobs().slice(0, 15);
  const protokolle = Object.fromEntries(jobs.filter((j) => j.status === "GESENDET").map((j) => [j.id, versandProtokoll(j.rechnungsNr)]));

  return (
    <>
      <PageHeader
        title="Ausfuhr"
        subtitle="Ansagen, prüfen, erstellen – erst dein Klick schickt an Zoll24 und druckt."
      />
      {fehlt.length > 0 ? (
        <Card title="Noch nicht startklar">
          <ul className="list-disc space-y-1 pl-5 text-sm text-ink-secondary">
            {fehlt.map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
        </Card>
      ) : (
        <AusfuhrPanel jobs={jobs} protokolle={protokolle} kurs={e.kurs} kursStand={e.kursStand} />
      )}
    </>
  );
}
