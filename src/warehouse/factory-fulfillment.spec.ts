import { randomUUID } from 'crypto';
import { DeliveriesService } from '../deliveries/deliveries.service';
import { assertScheduleMilestone } from '../payment-plans/payment-schedule';
import { warehouseFixture } from '../../test/warehouse-fixture';
import { WarehouseController } from './warehouse.controller';
import { WarehouseService } from './warehouse.service';

jest.mock('../payment-plans/payment-schedule', () => ({
  ...jest.requireActual('../payment-plans/payment-schedule'),
  assertScheduleMilestone: jest.fn(),
}));
const admin = { id: 1, role: { name: 'admin' as const } };
const operator = { id: 2, role: { name: 'operator' as const } };
const tech = { id: 3, role: { name: 'technician' as const } };
const request = () => ({ requestKey: randomUUID() });
const receipt = () => ({ ...request(), action: 'RECEIVE' as const, barcode: '1096240', storeId: 1 });
const directPickupConflict = (operation: Promise<unknown>) =>
  expect(operation).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/direct factory pickup/i) });

function fixture() {
  const f = warehouseFixture();
  const notifications = { createAndSend: jest.fn() };
  f.db.orderStatus = { findUnique: async () => ({ id: 9, name: 'Picked up' }) };
  f.db.order.update = jest.fn(async ({ data }) => {
    Object.assign(f.order, data);
    if (data.statusId === 9) f.order.status.name = 'Picked up';
    return structuredClone(f.order);
  });
  return {
    ...f, notifications,
    warehouse: new WarehouseService(f.db),
    deliveries: new DeliveriesService(f.db, null as any, null as any, notifications as any, { log: jest.fn() } as any, null as any),
  };
}

describe('Internal collection and direct customer factory pickup', () => {
  beforeEach(() => jest.mocked(assertScheduleMilestone).mockReset());

  it('collects and receives unpaid material without changing the order or notifying its owner', async () => {
    const f = fixture();
    f.order.status.name = 'Awaiting release';
    f.order.payment.status = 'PENDING';
    jest.mocked(assertScheduleMilestone).mockRejectedValue(new Error('Release unpaid'));
    const pickup = await f.warehouse.startFactoryPickup({ poNumbers: ['281374'], technicianIds: [3] }, admin);
    await f.warehouse.factoryPickupScan(pickup.id, { ...request(), barcode: '1096240' }, tech);
    await f.warehouse.receive({ ...request(), storeId: 2, items: [
      { barcode: '1096240', quantity: 1, version: f.stocks[3].version },
    ] }, tech);
    expect(f.stocks[3]).toMatchObject({ onHand: 1, inTransit: 0, released: 0 });
    expect(f.order.status.name).toBe('Awaiting release');
    expect(assertScheduleMilestone).not.toHaveBeenCalled();
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
  });

  it.each([admin, operator, tech])('blocks a direct receipt by $role.name before any warehouse movement', async actor => {
    const f = fixture();
    f.order.status.name = 'Preparing for pickup';
    await f.deliveries.selectFactoryPickup(f.order.id, admin);
    const before = structuredClone(f.stocks);
    await directPickupConflict(actor.role.name === 'technician'
      ? f.warehouse.technicianScan(receipt(), actor)
      : f.warehouse.scan(receipt(), actor));
    expect(f.stocks).toEqual(before);
    expect(f.movements).toHaveLength(0);
    expect(f.balances).toHaveLength(0);
    expect(f.order.fulfillmentMethod).toBe('FACTORY_PICKUP');
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
  });

  it('allows receipt after staff explicitly changes the ready order to customer pickup', async () => {
    const f = fixture();
    await f.deliveries.selectFactoryPickup(f.order.id, admin);
    const dto = receipt();
    await directPickupConflict(f.warehouse.scan(dto, operator));
    await f.deliveries.selectPickup(f.order.id, operator);
    await f.warehouse.scan(dto, operator);
    expect(f.order).toMatchObject({ fulfillmentMethod: 'CUSTOMER_PICKUP', status: { name: 'Ready to pick up' } });
    expect(f.movements.map(m => m.type)).toEqual(['RECEIVE']);
    expect(f.stocks[3]).toMatchObject({ inTransit: 0, onHand: 1, released: 0 });
  });

  it('rolls back a mixed receipt when the second order has conflicting transit stock', async () => {
    const f = fixture();
    const secondOrder = { ...f.order, id: 2, idEst: 8, number: '1002', poNumber: '293600' };
    f.orders.push(secondOrder);
    f.pieces[3].idEst = secondOrder.idEst;
    f.pieces[3].estim.order = secondOrder;
    const lines = f.stocks.slice(2);
    for (const stock of lines) await f.warehouse.scan({ ...request(), barcode: stock.lineNumber, action: 'COLLECT' }, admin);
    const items = lines.map(s => ({ barcode: s.lineNumber, quantity: 1, version: s.version }));
    // Simulate a pre-existing inconsistency that normal selection already prevents.
    secondOrder.fulfillmentMethod = 'FACTORY_PICKUP';
    const before = structuredClone(f.stocks);
    await directPickupConflict(f.warehouse.receive({ ...request(), storeId: 1, items }, tech));
    expect(f.stocks).toEqual(before);
    expect(f.movements.map(m => m.type)).toEqual(['COLLECT', 'COLLECT']);
    expect(f.balances).toHaveLength(0);
  });

  it('blocks ordinary release of old conflicting stock but preserves receipt replay and correction', async () => {
    const f = fixture(), dto = receipt();
    const received = await f.warehouse.technicianScan(dto, tech);
    f.order.fulfillmentMethod = 'FACTORY_PICKUP';
    await directPickupConflict(f.warehouse.scan({ ...dto, ...request(), action: 'RELEASE' }, operator));
    await expect(f.warehouse.technicianScan(dto, tech)).resolves.toMatchObject({ replayed: true });
    expect(f.movements.map(m => m.type)).toEqual(['RECEIVE']);
    expect(f.stocks[3]).toMatchObject({ onHand: 1, released: 0 });
    await f.warehouse.undo(received.movement.id, request(), admin);
    await f.deliveries.completePickup(f.order.id, admin);
    expect(f.order.status.name).toBe('Picked up');
    expect(f.movements.filter(m => m.lineNumber === dto.barcode).map(m => m.type))
      .toEqual(['RECEIVE', 'UNDO', 'FACTORY_RELEASE']);
  });

  it('records customer factory fulfillment without a fictitious store receipt and prevents recollection', async () => {
    const f = fixture();
    f.order.fulfillmentMethod = 'FACTORY_PICKUP';
    await f.deliveries.completePickup(f.order.id, admin);
    expect(assertScheduleMilestone).toHaveBeenCalledWith(f.db, f.order.idEst, 'RELEASE');
    expect(f.order.status.name).toBe('Picked up');
    expect(f.stocks.every(s => s.released === s.expectedParts && s.inTransit === 0 && s.onHand === 0)).toBe(true);
    expect(f.balances).toHaveLength(0);
    expect(f.movements).toHaveLength(4);
    expect(f.movements.every(m => m.type === 'FACTORY_RELEASE' && m.actorId === admin.id)).toBe(true);
    await expect(f.warehouse.startFactoryPickup({ poNumbers: ['281374'], technicianIds: [3] }, admin)).rejects.toThrow('direct factory pickup');
    await expect(f.warehouse.scan({ ...request(), barcode: '1096240', action: 'COLLECT' }, admin)).rejects.toThrow('direct factory pickup');
  });

  it('blocks new expected parts after direct pickup and preserves earlier edits and retries', async () => {
    const f = fixture(), line = f.stocks[3].lineNumber;
    const controller = new WarehouseController(f.warehouse);
    const edit = (expectedParts: number, version: number, key = request()) => controller.parts(
      line, { ...key, expectedParts, version, reason: 'Verified packaging' }, { user: admin } as never,
    );
    f.order.fulfillmentMethod = 'FACTORY_PICKUP';
    const key = request();
    await edit(2, 0, key);
    await f.deliveries.completePickup(f.order.id, admin);
    const before = structuredClone(f.stocks);
    await expect(edit(2, 0, key)).resolves.toMatchObject({ replayed: true });
    await expect(edit(3, 1)).rejects.toThrow('This unit changed');
    await directPickupConflict(edit(3, 2));
    await expect(edit(1, 2)).rejects.toThrow('already accounted for');
    expect(f.stocks).toEqual(before);
    expect(f.movements.filter(m => m.lineNumber === line).map(m => m.type)).toEqual(['PARTS', 'FACTORY_RELEASE']);
    await expect(edit(2, 2)).resolves.toMatchObject({ stock: { expectedParts: 2, released: 2, pending: 0 } });
  });

  it.each(['status', 'timestamp'])('uses the recorded direct pickup %s even when the other marker is missing', async marker => {
    const f = fixture();
    f.order.fulfillmentMethod = 'FACTORY_PICKUP';
    if (marker === 'status') f.order.status.name = 'Picked up';
    else Object.assign(f.order, { pickupCompletedAt: new Date() });
    await directPickupConflict(f.warehouse.setParts(f.stocks[3].lineNumber, {
      ...request(), expectedParts: 2, version: 0, reason: 'Recount',
    }, admin));
    expect(f.movements).toHaveLength(0);
  });

  it('preserves part corrections on a completed ordinary pickup and unrelated external PO', async () => {
    const f = fixture();
    await f.deliveries.completePickup(f.order.id, admin);
    f.externalPos.push({ id: 1, poNumber: 'EX100', orderId: null });
    f.stocks.push({ ...f.stocks[3], lineNumber: '880001', pieceId: null, externalPoId: 1, description: 'Fixed Window' });
    for (const line of [f.stocks[3].lineNumber, '880001']) {
      await expect(f.warehouse.setParts(line, {
        ...request(), expectedParts: 2, version: 0, reason: 'Recount',
      }, admin)).resolves.toMatchObject({ stock: { expectedParts: 2 } });
    }
  });

  it.each(['undo', 'parts review'])('keeps the saved part profile after %s and a later catalog family edit', async (setup) => {
    const f = fixture(), line = f.stocks[0].lineNumber;
    if (setup === 'undo') {
      const received = await f.warehouse.scan({
        ...request(), barcode: `${line}-FRAME`, action: 'RECEIVE', storeId: 1,
      }, admin);
      await f.warehouse.undo(received.movement.id, request(), admin);
    } else {
      await f.warehouse.setParts(line, {
        ...request(), expectedParts: 3, version: 0, reason: 'Verified the existing physical part count',
      }, admin);
    }
    const previousMovements = structuredClone(f.movements);
    f.pieces[0].prod.diagramFamily = 'HORIZONTAL_SLIDER';
    f.order.fulfillmentMethod = 'FACTORY_PICKUP';
    await f.deliveries.completePickup(f.order.id, admin);
    expect(f.stocks[0]).toMatchObject({ expectedParts: 3, released: 3, inTransit: 0, onHand: 0 });
    expect((await f.warehouse.unit(line, admin)).partTracking).toMatchObject({
      expected: { DOOR: 2, FRAME: 1 }, released: { DOOR: 2, FRAME: 1 },
    });
    expect(f.movements.slice(0, previousMovements.length)).toEqual(previousMovements);
  });

  it('still requires Release payment for direct customer pickup', async () => {
    const f = fixture(); f.order.fulfillmentMethod = 'FACTORY_PICKUP';
    jest.mocked(assertScheduleMilestone).mockRejectedValue(new Error('Release unpaid'));
    await expect(f.deliveries.completePickup(f.order.id, admin)).rejects.toThrow('Release unpaid');
    expect(f.movements).toHaveLength(0);
    expect(f.db.order.update).not.toHaveBeenCalled();
  });

  it('does not change warehouse stock when completing ordinary customer pickup', async () => {
    const f = fixture(), before = structuredClone(f.stocks);
    await f.deliveries.completePickup(f.order.id, admin);
    expect(f.stocks).toEqual(before);
    expect(f.movements).toHaveLength(0);
  });

  it.each(['run', 'inTransit', 'onHand', 'released', 'count', 'unknownParts'])(
    'rejects inconsistent direct pickup atomically: %s', async (conflict) => {
      const f = fixture();
      if (conflict === 'run') await f.warehouse.startFactoryPickup({ poNumbers: ['281374'], technicianIds: [3] }, admin);
      else if (conflict === 'count') await f.warehouse.startCount({ ...request(), scope: 'ALL' }, admin);
      else if (conflict === 'unknownParts') f.stocks[3].expectedParts = null;
      else f.stocks[0][conflict] = 1;
      f.order.fulfillmentMethod = 'FACTORY_PICKUP';
      const before = structuredClone(f.stocks);
      await expect(f.deliveries.completePickup(f.order.id, admin)).rejects.toThrow();
      expect(f.stocks).toEqual(before);
      expect(f.movements).toHaveLength(0);
      expect(f.db.order.update).not.toHaveBeenCalled();
      expect(f.notifications.createAndSend).not.toHaveBeenCalled();
    },
  );
});
