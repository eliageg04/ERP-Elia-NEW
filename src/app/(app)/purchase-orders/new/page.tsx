import { db } from "@/server/db";
import { PageHeader } from "@/components/ui";
import { createPurchaseOrderAction } from "@/server/actions/purchase-orders";
import { PoForm } from "../po-form";

export const dynamic = "force-dynamic";
export const metadata = { title: "Neue Vorbestellung" };

export default async function NewPurchaseOrderPage({
  searchParams,
}: {
  searchParams: Promise<{ supplierId?: string }>;
}) {
  const { supplierId } = await searchParams;
  const suppliers = await db.supplier.findMany({
    where: { active: true },
    orderBy: { name: "asc" },
    select: { id: true, name: true, currency: true },
  });
  return (
    <div>
      <PageHeader
        title="Neue Vorbestellung"
        subtitle="Erst Großhändler und Rechnung – danach trägst du die Positionen ein."
      />
      <PoForm action={createPurchaseOrderAction} suppliers={suppliers} defaultSupplierId={supplierId} />
    </div>
  );
}
