import Decimal from 'decimal.js';
import { changeOrderInstallments } from '@/payment-plans/change-order-installments';
import { defaultPlan, planRows, type PlanSnapshot } from '@/payment-plans/payment-plan';
import { allocateProjectPrincipal, installmentBasis, priorityPolicy } from './priority-allocation';

const zero = { material: '0.00', installation: '0.00', permit: '0.00', city: '0.00', other: '0.00' };

function collect(due: typeof zero, payments: string[]) {
  const remaining = { ...due };
  const allocations = payments.map(amount => {
    const result = allocateProjectPrincipal(amount, Object.freeze({ ...remaining }));
    expect(result.allocationPending).toBeUndefined();
    for (const key of Object.keys(zero) as (keyof typeof zero)[]) {
      remaining[key] = new Decimal(remaining[key]).minus(result[key]).toFixed(2);
    }
    return result;
  });
  expect(remaining).toEqual(zero);
  return allocations;
}

describe('Project principal allocation', () => {
  const snapshot: PlanSnapshot = { version: 1, name: 'Custom', planId: 2, definition: { ...defaultPlan,
    withInstallation: [
      { milestone: 'ORDER', basis: 'MATERIAL', percent: 50 },
      { milestone: 'RELEASE', basis: 'MATERIAL', percent: 50 },
      { milestone: 'INSTALL', basis: 'INSTALLATION', percent: 100 },
    ],
  } };

  it('keeps the independently rounded cents of an approved increase on its original milestone', () => {
    const amounts = { material: '100.01', installation: '200.00', permit: '0.00', city: '0.00' };
    const locked = { at: '2026-10-01', amounts, rows: planRows(snapshot, amounts, true) };
    const current = { ...amounts, material: '100.02' };
    const adjustments = changeOrderInstallments(snapshot, amounts, current, true, 4, 1);
    const plan = { ...snapshot, locked, adjustments };
    expect(installmentBasis(plan, current, [], 4)).toMatchObject({ sequences: [1, 4], pool: { ...zero, material: '50.02' } });
    expect(installmentBasis(plan, current, [], 2).pool).toEqual({ ...zero, material: '50.00' });
    expect(installmentBasis(plan, current, [], 3).pool).toEqual({ ...zero, installation: '200.00' });
  });

  it('preserves existing projects and open sessions, including mismatched installation identities', () => {
    const payment = { type: 'INSTALLATION_DEPOSIT', sequence: 1, status: 'PAID', baseAmount: '250.00' };
    const marker = { allocationPolicy: 'MATERIAL_FIRST', allocationJobId: 10 };
    const marked = { ...payment, processingCostSnapshot: marker };
    expect(priorityPolicy(snapshot, 10, [], null)).toEqual(marker);
    expect(priorityPolicy(snapshot, 10, [marked], {})).toEqual(marker);
    expect(priorityPolicy(snapshot, 10, [payment], null)).toBeNull();
    expect(priorityPolicy(snapshot, 10, [{ ...payment, status: 'PENDING', stripeSessionId: 'checkout' }], null)).toBeNull();
    expect(priorityPolicy(snapshot, 10, [], {})).toBeNull();
    expect(priorityPolicy(snapshot, 11, [marked], null)).toBeNull();
    expect(priorityPolicy({ ...snapshot, installationCanceled: true }, 10, [marked], null)).toBeNull();
    expect(priorityPolicy(null, 10, [], null)).toBeNull();
  });

  it.each([
    { plan: '50/40/10', payments: ['9750', '8000', '2000'], split: [['9750.00', '0.00'], ['250.00', '7750.00'], ['0.00', '2000.00']] },
    { plan: '30/40/30', payments: ['5750', '8000', '6000'], split: [['5750.00', '0.00'], ['4250.00', '3750.00'], ['0.00', '6000.00']] },
    { plan: '70/30', payments: ['13750', '6000'], split: [['10000.00', '3750.00'], ['0.00', '6000.00']] },
    { plan: '100', payments: ['19750'], split: [['10000.00', '9750.00']] },
  ])('covers materials first after a $250 installation deposit under $plan', ({ payments, split }) => {
    const remaining = { ...zero, material: '10000.00', installation: new Decimal(10000).minus(250).toFixed(2) };
    expect(collect(remaining, payments)).toEqual(split.map(([material, installation]) => ({ ...zero, material, installation })));
  });

  it('leaves the full installation amount outstanding when the deposit was waived', () => {
    expect(collect({ ...zero, material: '10000.00', installation: '10000.00' }, ['10000', '8000', '2000'])).toEqual([
      { ...zero, material: '10000.00' },
      { ...zero, installation: '8000.00' },
      { ...zero, installation: '2000.00' },
    ]);
  });

  it('leaves material in the final installment if earlier receipts were insufficient', () => {
    expect(collect({ ...zero, material: '9500.00', installation: '250.00' }, ['4750', '4000', '1000'])).toEqual([
      { ...zero, material: '4750.00' },
      { ...zero, material: '4000.00' },
      { ...zero, material: '750.00', installation: '250.00' },
    ]);
  });

  it('applies split receipts to material, permit, city, installation and other in order without losing a cent', () => {
    const due = { material: '99.99', installation: '1.01', permit: '1.00', city: '2.02', other: '0.04' };
    expect(collect(due, ['0.00', '99.98', '0.02', '2.99', '1.00', '0.07'])).toEqual([
      zero,
      { ...zero, material: '99.98' },
      { ...zero, material: '0.01', permit: '0.01' },
      { ...zero, permit: '0.99', city: '2.00' },
      { ...zero, city: '0.02', installation: '0.98' },
      { ...zero, installation: '0.03', other: '0.04' },
    ]);
  });

  it.each(['0.99', '-0.01', '1.001', 'invalid'])('flags inadequate or invalid capacity %s for review', material => {
    expect(allocateProjectPrincipal('1.00', { ...zero, material }).allocationPending).toBe(true);
  });

  it('does not allocate an overpayment to an invented component', () => {
    const due = Object.freeze({ ...zero, material: '99.99', installation: '1.00' });
    expect(allocateProjectPrincipal('101.00', due).allocationPending).toBe(true);
  });
});
