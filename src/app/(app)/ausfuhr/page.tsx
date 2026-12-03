import Link from "next/link";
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
  const [lexware, aiKey] = await Promise.all([getLexwareConfig(), getAiApiKey()]);
  const vorlagen = ausfuhrVerfuegbar();
  const fehlt: Array<{ text: string; href?: string; link?: string }> = [];
  if (!lexware) fehlt.push({ text: "Lexware ist noch nicht verbunden.", href: "/lexware", link: "Lexware verbinden" });
  if (!aiKey)
    fehlt.push({
      text: "Für Vorschau und Spracheingabe braucht das ERP den KI-Schlüssel.",
      href: lexware ? "/lexware?ki=1#ki" : "/lexware",
      link: lexware ? "KI-Schlüssel eintragen" : "erst Lexware verbinden",
    });
  if (!vorlagen)
    fehlt.push({
      text: "Auf diesem Rechner fehlt der Zoll24-Ordner mit den Vorlagen (~/Zoll24/vorlagen). Ohne ihn geht die Vorschau, aber noch nicht „Erstellen“ – der Ordner kommt vom Zoll24-Versand-Dienst.",
    });
  const e = getEinstellungen();
  const jobs = listeJobs().slice(0, 15);
  const protokolle = Object.fromEntries(jobs.filter((j) => j.status === "GESENDET").map((j) => [j.id, versandProtokoll(j.rechnungsNr)]));

  return (
    <>
      <PageHeader title="Ausfuhr" subtitle="Sagen, welche Cases an welchen Kunden gehen – prüfen – erst dein Klick schickt an Zoll24." />
      {fehlt.length > 0 && (
        <Card title="Noch einzurichten" className="mb-4">
          <ul className="flex flex-col gap-2 text-sm text-ink-secondary">
            {fehlt.map((f) => (
              <li key={f.text} className="flex flex-wrap items-center gap-x-2">
                <span>{f.text}</span>
                {f.href && (
                  <Link href={f.href} className="font-medium text-accent hover:underline">
                    {f.link} →
                  </Link>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}
      <AusfuhrPanel
        jobs={jobs}
        protokolle={protokolle}
        kurs={e.kurs}
        kursStand={e.kursStand}
        bereit={Boolean(lexware && aiKey)}
      />
    </>
  );
}
