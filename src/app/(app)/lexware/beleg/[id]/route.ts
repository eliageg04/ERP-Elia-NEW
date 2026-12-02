import { db } from "@/server/db";
import { getCurrentUser } from "@/server/auth";
import { getFile, getLexwareConfig, getVoucher } from "@/server/services/lexware";

/** Beleg-PDF einer Eingangsrechnung aus Lexware anzeigen (zum Abtippen der Positionen). */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user) return new Response("Nicht angemeldet", { status: 401 });
  const { id } = await params;
  const doc = await db.lexwareDoc.findUnique({ where: { id } });
  const cfg = await getLexwareConfig();
  if (!doc || !cfg) return new Response("Beleg nicht gefunden", { status: 404 });
  try {
    const voucher = await getVoucher(cfg, doc.lexwareId);
    const fileId = voucher.files?.[0];
    if (!fileId) return new Response("In Lexware ist kein Beleg angehängt.", { status: 404 });
    const file = await getFile(cfg, fileId);
    return new Response(new Uint8Array(file.data), {
      headers: {
        "Content-Type": file.mediaType,
        "Content-Disposition": `inline; filename="${(doc.number ?? "beleg").replace(/[^\w.-]/g, "_")}.pdf"`,
        "Cache-Control": "private, max-age=300",
      },
    });
  } catch (err) {
    return new Response(err instanceof Error ? err.message : "Beleg konnte nicht geladen werden", { status: 502 });
  }
}
