import { BadRequestException, ConflictException } from '@nestjs/common';
import { type Order, Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import { assertBalances } from './warehouse-parts';
import { applyPartMovement, partTracking } from './warehouse-part-tracking';
import { externalProductFamily } from './external-po/external-po-parser';

const warehouseConflicts = {
  RECEIVE: 'No parts were received. Change the fulfillment method on the order before receiving parts at the warehouse.',
  COUNT_INCREASE: 'This count cannot add warehouse stock for this unit. Review the count or change the pickup method on the order.',
  REOPEN: 'Change the pickup method on the order before reopening this pickup run.',
  RELEASE: 'Review the pickup method before releasing parts from the warehouse.',
};

export function isCompletedDirectFactoryPickup(
  order: (Pick<Order, 'fulfillmentMethod' | 'pickupCompletedAt'> & { status: { name: string } }) | null | undefined,
) {
  return order?.fulfillmentMethod === 'FACTORY_PICKUP' &&
    (order.pickupCompletedAt != null || order.status.name === 'Picked up');
}

// External POs have no portal order. Direct customer pickup is recorded by recordDirectFactoryPickup.
export function assertWarehouseFulfillment(
  order: Pick<Order, 'fulfillmentMethod' | 'poNumber'> | null | undefined,
  operation: 'COLLECT' | keyof typeof warehouseConflicts,
  lineNumber?: string,
) {
  if (order?.fulfillmentMethod !== 'FACTORY_PICKUP') return;
  if (operation === 'COLLECT')
    throw new BadRequestException(
      'This order is assigned to direct factory pickup. It cannot be collected for the warehouse.',
    );
  const subject = lineNumber ? `Unit I${lineNumber}` : order.poNumber ? `PO ${order.poNumber}` : 'This order';
  throw new ConflictException(`${subject} is assigned to direct factory pickup. ${warehouseConflicts[operation]}`);
}

export async function assertDirectFactoryPickup(
  tx: Prisma.TransactionClient,
  orderId: number,
  estimateId: number,
) {
  if (await tx.factoryPickupRunOrder.findFirst({ where: { orderId, activeSlot: 1 } }))
    throw new ConflictException('Finish the active factory pickup run before selecting or completing direct factory pickup.');
  const stocks = await tx.warehouseStock.findMany({
    where: { unit: { piece: { idEst: estimateId } } },
    orderBy: { lineNumber: 'asc' },
    include: { storeBalances: true, unit: { include: { piece: { select: { prod: { select: { diagramFamily: true, kind: true } } } } } } },
  });
  if (stocks.some(stock => stock.inTransit > 0 || stock.onHand > 0 || stock.released > 0))
    throw new ConflictException(
      'This order has parts already collected or released by the company. Resolve its warehouse movements before direct factory pickup.',
    );
  return stocks;
}

// Se ejecuta dentro de la misma transacción que completa la orden.
export async function recordDirectFactoryPickup(
  tx: Prisma.TransactionClient,
  orderId: number,
  estimateId: number,
  actorId: number,
) {
  const stocks = await assertDirectFactoryPickup(tx, orderId, estimateId);
  if (!stocks.length) return; // Órdenes anteriores sin unidades importadas.
  if (await tx.warehouseCount.findUnique({ where: { activeSlot: 1 } }))
    throw new ConflictException('Finish or cancel the physical count before completing factory pickup.');
  for (const stock of stocks) {
    assertBalances({ ...stock, released: stock.expectedParts });
    const quantity = stock.expectedParts!;
    const family = stock.unit.piece?.prod.diagramFamily ?? externalProductFamily(stock.unit.description ?? '');
    const separateFrame = stock.unit.piece?.prod.kind !== 'LINEAR_MATERIAL' &&
      (family === 'FRENCH_DOOR' || family === 'SLIDING_DOOR');
    const typed = applyPartMovement(stock, quantity, separateFrame, {
      quantity, releasedDelta: quantity, partQuantities: partTracking(stock, quantity, separateFrame).expected,
    });
    const changed = await tx.warehouseStock.updateMany({
      where: { lineNumber: stock.lineNumber, version: stock.version },
      data: { released: quantity, partBalances: typed.partBalances as Prisma.InputJsonValue, version: { increment: 1 } },
    });
    if (changed.count !== 1)
      throw new ConflictException('Factory stock changed. Refresh the order before completing pickup.');
    const lineHash = createHash('sha256').update(stock.lineNumber).digest('hex');
    await tx.warehouseMovement.create({
      data: {
        lineNumber: stock.lineNumber,
        type: 'FACTORY_RELEASE',
        actorId,
        quantity,
        partDetails: typed.partDetails as Prisma.InputJsonValue,
        releasedDelta: quantity,
        transitAfter: 0,
        onHandAfter: 0,
        releasedAfter: quantity,
        expectedPartsBefore: quantity,
        expectedPartsAfter: quantity,
        stockVersionAfter: stock.version + 1,
        requestKey: `factory-pickup:${orderId}:${lineHash.slice(0, 32)}`,
        requestHash: createHash('sha256').update(JSON.stringify([orderId, stock.lineNumber, quantity])).digest('hex'),
        reason: 'Customer pickup completed directly at factory.',
      },
    });
  }
}
