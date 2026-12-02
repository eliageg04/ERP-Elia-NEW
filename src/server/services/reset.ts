import type { Prisma } from "@prisma/client";

/**
 * Löscht alle Geschäftsdaten (Produkte, Bestände, Bestellungen, Verkäufe,
 * Rechnungen, Importe, Lexware-Abgleich). Kunden, Lieferanten, Benutzer
 * und Einstellungen bleiben erhalten.
 */
export async function wipeBusinessData(tx: Prisma.TransactionClient) {
  // Reihenfolge: erst Kind-Tabellen, dann Eltern (Fremdschlüssel)
  await tx.trackingEvent.deleteMany();
  await tx.lotConsumption.deleteMany();
  await tx.allocation.deleteMany();
  await tx.payment.deleteMany();
  await tx.invoiceLine.deleteMany();
  await tx.invoice.deleteMany();
  await tx.cost.deleteMany();
  await tx.customerShipmentItem.deleteMany();
  await tx.customerShipment.deleteMany();
  await tx.inventoryTransaction.deleteMany();
  await tx.purchaseLot.deleteMany();
  await tx.goodsReceiptItem.deleteMany();
  await tx.goodsReceipt.deleteMany();
  await tx.inboundShipmentItem.deleteMany();
  await tx.inboundShipment.deleteMany();
  await tx.customerOrderLine.deleteMany();
  await tx.customerOrder.deleteMany();
  await tx.purchaseOrderLine.deleteMany();
  await tx.purchaseOrder.deleteMany();
  await tx.importItem.deleteMany();
  await tx.importBatch.deleteMany();
  await tx.supplierProductMapping.deleteMany();
  await tx.unitConversion.deleteMany();
  await tx.note.deleteMany();
  await tx.activityEvent.deleteMany();
  await tx.exportDeclaration.deleteMany();
  await tx.lexwareLine.deleteMany();
  await tx.lexwareDoc.deleteMany();
  await tx.productAlias.deleteMany();
  await tx.product.deleteMany();
}
