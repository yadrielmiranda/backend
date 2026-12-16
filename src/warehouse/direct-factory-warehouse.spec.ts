import { randomUUID } from 'crypto';
import { warehouseFixture } from '../../test/warehouse-fixture';
import { WarehouseService } from './warehouse.service';

const admin = { id: 1, role: { name: 'admin' as const } };
const operator = { id: 2, role: { name: 'operator' as const } };
const request = () => ({ requestKey: randomUUID() });
const directPickupConflict = { status: 409, message: expect.stringMatching(/direct factory pickup/i) };

function fixture() {
  const f = warehouseFixture();
  const service = new WarehouseService(f.db);
  const door = f.stocks[0].lineNumber + '-DOOR';
  const start = () => service.startCount({ ...request(), scope: 'STORE', storeId: 1 }, operator);
  const scan = (id: number) => service.countScan(id, { ...request(), barcode: door }, operator);
  const close = async (id: number) => {
    const { revision } = await service.count(id, {}, admin);
    return service.closeCount(id, { action: 'COMPLETE', revision, reason: 'Physical count verified' }, admin);
  };
  // Simulate an existing inconsistent balance without depending on a new direct pickup receipt.
  const oldReceipt = async () => {
    await service.scan({ ...request(), barcode: door, action: 'RECEIVE', storeId: 1 }, admin);
    f.order.fulfillmentMethod = 'FACTORY_PICKUP';
  };
  return { ...f, service, door, start, scan, close, oldReceipt };
}

describe('Direct factory pickup and warehouse operations', () => {
  it.each(['ALL', 'UNASSIGNED', 'STORE'] as const)('prevents %s counts from adding direct pickup stock', async scope => {
    const f = fixture();
    f.order.fulfillmentMethod = 'FACTORY_PICKUP';
    const { id } = await f.service.startCount({ ...request(), scope, storeId: scope === 'STORE' ? 1 : null }, operator);
    await expect(f.scan(id)).rejects.toMatchObject(directPickupConflict);
    expect(f.countLines).toHaveLength(0);
    expect(f.movements).toHaveLength(0);
  });

  it('allows counting and reducing existing stock, but not adding another part', async () => {
    const f = fixture();
    await f.oldReceipt();
    const first = await f.start();
    await f.scan(first.id);
    await expect(f.scan(first.id)).rejects.toMatchObject(directPickupConflict);
    await f.close(first.id);
    expect(f.stocks[0].onHand).toBe(1);
    const second = await f.start();
    await f.close(second.id);
    expect(f.stocks[0].onHand).toBe(0);
    expect(f.movements.filter(m => m.type === 'ADJUST')).toEqual([expect.objectContaining({ onHandDelta: -1 })]);
  });

  it('rechecks the order at count closure and leaves the count open for correction', async () => {
    const f = fixture();
    const { id } = await f.start();
    const reading = await f.scan(id);
    f.order.fulfillmentMethod = 'FACTORY_PICKUP';
    await expect(f.close(id)).rejects.toMatchObject(directPickupConflict);
    expect(f.counts[0].status).toBe('OPEN');
    expect(f.stocks[0].onHand).toBe(0);
    expect(f.movements.map(m => m.type)).toEqual(['COUNT']);
    await f.service.undo(reading.movement.id, request(), operator);
    await expect(f.close(id)).resolves.toMatchObject({ status: 'COMPLETED' });
  });

  it('keeps a mixed pickup run closed if one PO has switched to direct pickup', async () => {
    const f = fixture();
    const second = { ...f.order, id: 2, idEst: 8, number: '1002', poNumber: '293600' };
    f.orders.push(second);
    f.pieces[3].idEst = second.idEst;
    f.pieces[3].estim.order = second;
    const run = await f.service.startFactoryPickup({ poNumbers: [f.order.poNumber, second.poNumber], technicianIds: [3] }, admin);
    await f.service.finishFactoryPickup(run.id, { cycle: 0, partialReason: 'NOT_READY_AT_FACTORY' }, admin);
    second.fulfillmentMethod = 'FACTORY_PICKUP';
    await expect(f.service.reopenFactoryPickup(run.id, { cycle: 0 }, admin)).rejects.toMatchObject(directPickupConflict);
    expect(f.pickupRuns[0]).toMatchObject({ status: 'PARTIAL', cycle: 0, activeSlot: null });
    expect(f.pickupRunOrders.map(po => po.activeSlot)).toEqual([null, null]);
    expect(f.pickupRunEvents.map(event => event.status)).toEqual(['PARTIAL']);
  });

  it('prevents a signed warehouse delivery from existing direct pickup stock even when paid', async () => {
    const f = fixture();
    await f.oldReceipt();
    const createReceipt = jest.spyOn(f.db.warehouseCustomerDelivery, 'create');
    await expect(f.service.deliverToCustomer({
      ...request(), source: 'WAREHOUSE', storeId: 1, firstName: 'Test', lastName: 'Recipient',
      signatureStrokes: [[{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.3 }, { x: 0.3, y: 0.1 }, { x: 0.4, y: 0.3 }, { x: 0.5, y: 0.1 }]],
      items: [{ barcode: f.door, quantity: 1, version: f.stocks[0].version }],
    }, admin)).rejects.toMatchObject(directPickupConflict);
    expect(createReceipt).not.toHaveBeenCalled();
    expect(f.customerDeliveries).toHaveLength(0);
    expect(f.stocks[0]).toMatchObject({ onHand: 1, released: 0 });
    expect(f.movements.map(m => m.type)).toEqual(['RECEIVE']);
  });
});
