import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, WarehouseMovementType, WarehouseCustomerDelivery, WarehouseCustomerDeliveryRun } from '@prisma/client';
import { createHash } from 'crypto';
import { PrismaService } from '@/prisma/prisma.service';
import type { AuthUser } from '@/auth/types/auth-user.type';
import {
  barcodeLine,
  PANEL_LABEL_SERIES,
  parseFactoryBarcode,
  type FactoryBarcode,
  expectedPhysicalParts,
  assertBalances,
} from './warehouse-parts';
import { applyPartMovement, partTracking, resolvePartQuantities, reconcilePartCount } from './warehouse-part-tracking';
import { externalProductFamily, isPanelLabelDescription } from './external-po/external-po-parser';
import { assertWarehouseRelease } from './warehouse-release';
import { customerDeliverySignature } from './customer-delivery-signature';
import { assertWarehouseFulfillment, isCompletedDirectFactoryPickup } from './factory-fulfillment';
import { installationDestination, installationDestinationSelect } from './warehouse-installation';
import {
  WarehouseScanDto,
  WarehouseRequestDto,
  WarehousePartsDto,
  WarehouseCountScanDto,
  WarehouseCountCloseDto,
  WarehouseCountStartDto,
  WarehouseReceiptDto,
  WarehouseReleaseDto,
  WarehousePoReleaseDto,
  WarehouseCustomerDeliveryDto,
  WarehouseInstallationDeliveryDto,
  WarehouseTransferDto,
  WarehouseStoreCreateDto,
  WarehouseStoreUpdateDto,
  FactoryPickupRunCreateDto,
  FactoryPickupRunPosDto,
  FactoryPickupAssignmentsDto,
  FactoryPickupRunCycleDto,
  FactoryPickupRunScanDto,
  FactoryPickupRunFinishDto,
  CustomerDeliveryRunCreateDto,
  CustomerDeliveryRunManualDto,
  CustomerDeliveryRunPosDto,
  CustomerDeliveryRunRemovePoDto,
  CustomerDeliveryRunScanDto,
  CustomerDeliveryRunCloseDto,
  isCustomerDeliveryPoKey,
} from './warehouse.dto';

const actorSelect = {
  id: true,
  firstName: true,
  lastName: true,
} satisfies Prisma.UserSelect;
const storeSelect = { id: true, name: true, isActive: true } satisfies Prisma.WarehouseStoreSelect;
const poEstimateSelect = {
  name: true, customerFirstName: true, customerLastName: true, user: { select: actorSelect },
} satisfies Prisma.EstimateSelect;
const poOrderSelect = {
  id: true, number: true, poNumber: true, estimate: { select: poEstimateSelect },
} satisfies Prisma.OrderSelect;
const poStockSelect = {
  unit: { select: {
    externalPo: { select: { id: true, orderName: true, poNumber: true } },
    piece: { select: { estim: { select: {
      ...poEstimateSelect, order: { select: { id: true, number: true, poNumber: true } },
    } } } },
  } },
} satisfies Prisma.WarehouseStockSelect;
const stockInclude = {
  storeBalances: { include: { store: { select: storeSelect } } },
  unit: {
    include: {
      externalPo: true,
      piece: {
        select: {
          id: true,
          idEst: true,
          mark: true,
          panelCount: true,
          width: true,
          height: true,
          heightLeft: true,
          heightRight: true,
          legHeight: true,
          sashHeight: true,
          windowHeight: true,
          doorWidth: true,
          doorHeight: true,
          leftSideliteWidth: true,
          rightSideliteWidth: true,
          prod: { select: { name: true, kind: true, diagramFamily: true } },
          conf: { select: { conf: true, fixedPanelCount: true } },
          syst: { select: { name: true } },
          estim: {
            select: {
              name: true,
              customerFirstName: true,
              customerLastName: true,
              user: { select: actorSelect },
              order: { select: { id: true, number: true, poNumber: true, fulfillmentMethod: true } },
              installationJob: { select: installationDestinationSelect },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.WarehouseStockInclude;
const movementInclude = {
  stock: { select: poStockSelect },
  fromStore: { select: storeSelect },
  toStore: { select: storeSelect },
  actor: { select: actorSelect },
  reversal: { select: { id: true } },
} satisfies Prisma.WarehouseMovementInclude;
type Stock = Prisma.WarehouseStockGetPayload<{ include: typeof stockInclude }>;
type Movement = Prisma.WarehouseMovementGetPayload<{
  include: typeof movementInclude;
}>;
type Tx = Prisma.TransactionClient;
type Query = Record<string, string | undefined>;
const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const name = (user: { firstName: string; lastName: string }) =>
  `${user.firstName} ${user.lastName}`.trim();
function poDisplay(
  estimate: { name: string | null; customerFirstName: string | null; customerLastName: string | null;
    user: { firstName: string; lastName: string } } | null | undefined,
  external: { orderName: string | null } | null | undefined,
) {
  const customer = estimate ? [estimate.customerFirstName, estimate.customerLastName].filter(Boolean).join(' ') || name(estimate.user) : '';
  const project = external?.orderName ?? estimate?.name ?? '';
  return { customer, project, poName: customer || project };
}
const partTypes = ['DOOR', 'FRAME', 'WINDOW', 'UNKNOWN'] as const;
type PartType = typeof partTypes[number];
type PartQuantities = Partial<Record<PartType, number>>;
const zeroParts = (): Record<PartType, number> => ({ DOOR: 0, FRAME: 0, WINDOW: 0, UNKNOWN: 0 });
function addParts(target: PartQuantities, source: PartQuantities) {
  for (const type of partTypes) target[type] = (target[type] ?? 0) + (source[type] ?? 0);
  return target;
}
function partMap(value: unknown, legacyQuantity = 0): Record<PartType, number> {
  const result = zeroParts();
  if (value && typeof value === 'object' && !Array.isArray(value))
    for (const type of partTypes) result[type] = Number((value as PartQuantities)[type] ?? 0);
  else result.UNKNOWN = legacyQuantity;
  return result;
}
function locationParts(stock: Stock, storeId: number | null) {
  const detail = tracking(stock);
  return storeId === null ? detail.unassigned : detail.stores.find(store => store.id === storeId)?.parts ?? zeroParts();
}
type CountPartLine = { expected: number; counted: number; partDetails?: unknown };
function countParts(line: CountPartLine) {
  const detail = line.partDetails as { expected?: PartQuantities; counted?: PartQuantities } | null;
  return { v: 1 as const, expected: partMap(detail?.expected, line.expected), counted: partMap(detail?.counted, line.counted) };
}
function countHasDifference(line: CountPartLine) {
  const detail = countParts(line);
  return line.expected !== line.counted || partTypes.some(type => detail.expected[type] !== detail.counted[type]);
}
function countLocationParts(stock: Stock, count: { scope: string; storeId: number | null }) {
  return count.scope === 'ALL' ? tracking(stock).onHand : locationParts(stock, count.storeId);
}

function requestedPartType(barcode: string, explicit?: string) {
  const parsed = parseFactoryBarcode(barcode);
  if (explicit !== undefined && !['DOOR', 'FRAME', 'WINDOW'].includes(explicit))
    throw new BadRequestException('Choose a valid physical part type.');
  if (parsed.partType && explicit && parsed.partType !== explicit)
    throw new BadRequestException('The selected part type does not match this barcode.');
  const partType = parsed.partType ?? explicit as FactoryBarcode['partType'];
  // A replay of a WINDOW request cannot stand in for a series-restricted PANEL label.
  return { ...parsed, partType, hashPartType: parsed.panelLabel ? 'PANEL' : partType };
}
function requestedParts(item: { barcode: string; quantity: number; version?: number; parts?: PartQuantities }) {
  const parsed = parseFactoryBarcode(item.barcode);
  let selected = item.parts;
  if (selected !== undefined) {
    if (!selected || typeof selected !== 'object' || Array.isArray(selected) ||
        Object.keys(selected).some(key => !partTypes.includes(key as PartType)) ||
        Object.values(selected).some(value => !Number.isInteger(value) || value < 0 || value > 200))
      throw new BadRequestException('Enter valid quantities for each physical part type.');
    selected = Object.fromEntries(partTypes.filter(type => (selected![type] ?? 0) > 0).map(type => [type, selected![type]!]));
    if (Object.values(selected).reduce((sum, value) => sum + value, 0) !== item.quantity)
      throw new BadRequestException('The part type quantities must equal the selected quantity.');
  }
  if (parsed.partType) {
    if (selected && ((selected[parsed.partType] ?? 0) !== item.quantity || Object.keys(selected).length !== 1))
      throw new BadRequestException('The selected part quantities do not match this barcode.');
    selected = { [parsed.partType]: item.quantity };
  }
  return {
    lineNumber: parsed.lineNumber,
    ...(parsed.panelLabel ? { panelLabel: parsed.panelLabel } : {}),
    quantity: item.quantity,
    ...(item.version === undefined ? {} : { version: item.version }),
    ...(selected === undefined ? {} : { parts: selected }),
  };
}
function separateFrame(stock: Stock) {
  if (stock.unit.piece?.prod.kind === 'LINEAR_MATERIAL') return false;
  const family = stock.unit.piece?.prod.diagramFamily ?? externalProductFamily(stock.unit.description ?? '');
  return family === 'FRENCH_DOOR' || family === 'SLIDING_DOOR';
}
function tracking(stock: Stock) {
  return partTracking(stock, parts(stock), separateFrame(stock));
}

function parts(stock: Stock) {
  const p = stock.unit.piece;
  if (!p) return stock.expectedParts;
  return (
    stock.expectedParts ??
    expectedPhysicalParts({
      family:
        p.prod.kind === 'LINEAR_MATERIAL'
          ? 'LINEAR_MATERIAL'
          : p.prod.diagramFamily,
      panelCount: p.panelCount,
      fixedPanelCount: p.conf.fixedPanelCount,
    })
  );
}
function presentStock(stock: Stock) {
  const p = stock.unit.piece,
    e = p?.estim,
    external = stock.unit.externalPo,
    expected = parts(stock);
  return {
    source: external ? 'EXTERNAL' as const : 'ORDER' as const,
    externalPoId: external?.id ?? null,
    description: external ? stock.unit.description ?? '' : [p?.prod.name, p?.syst.name, p?.conf.conf].filter(Boolean).join(' · '),
    supplierName: external?.supplierName ?? '',
    lineNumber: stock.lineNumber,
    barcode: `I${stock.lineNumber}`,
    pieceId: p?.id ?? null,
    mark: p?.mark ?? stock.unit.mark ?? '',
    product: p?.prod.name ?? stock.unit.description?.split(/\r?\n/)[0] ?? '',
    system: p?.syst.name ?? '',
    configuration: p?.conf.conf ?? '',
    dimensions: p && !external ? {
      width: p.width?.toString() ?? null,
      height: p.height?.toString() ?? null,
      heightLeft: p.heightLeft?.toString() ?? null,
      heightRight: p.heightRight?.toString() ?? null,
      legHeight: p.legHeight?.toString() ?? null,
      sashHeight: p.sashHeight?.toString() ?? null,
      windowHeight: p.windowHeight?.toString() ?? null,
      doorWidth: p.doorWidth?.toString() ?? null,
      doorHeight: p.doorHeight?.toString() ?? null,
      leftSideliteWidth: p.leftSideliteWidth?.toString() ?? null,
      rightSideliteWidth: p.rightSideliteWidth?.toString() ?? null,
    } : null,
    orderId: e?.order?.id ?? null,
    orderNumber: e?.order?.number ?? '',
    poNumber: external?.poNumber ?? e?.order?.poNumber ?? '',
    ...poDisplay(e, external),
    installation: e && ['INSTALLATION_DELIVERY', 'COMPANY_DELIVERY'].includes(e.order?.fulfillmentMethod ?? '')
      ? installationDestination(e.installationJob) : null,
    expectedParts: expected,
    partTracking: tracking(stock),
    inTransit: stock.inTransit,
    onHand: stock.onHand,
    unassigned: stock.unassigned,
    stores: stock.storeBalances
      .filter((b) => b.onHand > 0)
      .map((b) => ({ ...b.store, onHand: b.onHand }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    released: stock.released,
    pending:
      expected === null
        ? null
        : expected - stock.inTransit - stock.onHand - stock.released,
    version: stock.version,
    updatedAt: stock.updatedAt,
    state:
      expected === null
        ? 'NEEDS_PARTS'
        : stock.onHand === expected
          ? 'COMPLETE'
          : stock.onHand > 0
            ? 'PARTIAL'
            : stock.inTransit > 0
              ? 'IN_TRANSIT'
              : stock.released === expected
                ? 'RELEASED'
                : 'PENDING',
  };
}
function presentMovement(m: Movement) {
  const estimate = m.stock.unit.piece?.estim, external = m.stock.unit.externalPo;
  return {
    id: m.id,
    customerDeliveryId: m.customerDeliveryId ?? null,
    lineNumber: m.lineNumber,
    source: external ? 'EXTERNAL' as const : 'ORDER' as const,
    orderNumber: estimate?.order?.number ?? '',
    poNumber: external?.poNumber ?? estimate?.order?.poNumber ?? '',
    poName: poDisplay(estimate, external).poName,
    type: m.type,
    quantity: m.quantity,
    partDetails: m.partDetails ?? null,
    fromStore: m.fromStore,
    toStore: m.toStore,
    installation: m.installationJobId == null ? null : {
      id: m.installationJobId, address: m.installationAddress ?? '',
    },
    transitDelta: m.transitDelta,
    onHandDelta: m.onHandDelta,
    releasedDelta: m.releasedDelta,
    transitAfter: m.transitAfter,
    onHandAfter: m.onHandAfter,
    releasedAfter: m.releasedAfter,
    expectedPartsBefore: m.expectedPartsBefore,
    expectedPartsAfter: m.expectedPartsAfter,
    actor: name(m.actor),
    actorId: m.actorId,
    reason: m.reason,
    reversalOfId: m.reversalOfId,
    reversed: Boolean(m.reversal),
    countId: m.countId,
    countDelta: m.countDelta,
    createdAt: m.createdAt,
  };
}
function presentCustomerDelivery(delivery: WarehouseCustomerDelivery) {
  return {
    id: delivery.id, source: delivery.source, storeId: delivery.storeId,
    storeName: delivery.storeName, firstName: delivery.firstName, lastName: delivery.lastName,
    signatureStrokes: delivery.signatureStrokes, items: delivery.items,
    totalPieces: delivery.totalPieces, totalParts: delivery.totalParts,
    actor: delivery.actorName, createdAt: delivery.createdAt,
    ...(delivery.pendingItems == null ? {} : { pendingItems: delivery.pendingItems }),
    ...(delivery.orders == null ? {} : { orders: delivery.orders }),
  };
}

type DeliveryRunOrder = ReturnType<typeof pickupSource>;
type DeliveryRunLine = { lineNumber: string; quantity: number; parts: PartQuantities; storeId?: number | null; storeName?: string };
type DeliveryRunAllocation = DeliveryRunLine & { storeId: number | null; storeName: string };
type DeliveryRunOrigin = { storeId: number | null; storeName: string; quantity: number; parts: PartQuantities };
function deliveryRunAllocations(run: WarehouseCustomerDeliveryRun): DeliveryRunAllocation[] {
  return (run.items as DeliveryRunLine[]).map(line => ({
    ...line, parts: { ...line.parts },
    storeId: line.storeId === undefined ? run.storeId : line.storeId,
    storeName: line.storeName ?? run.storeName,
  }));
}
function deliveryRunAggregates(allocations: DeliveryRunAllocation[]) {
  const grouped = new Map<string, { lineNumber: string; quantity: number; parts: PartQuantities; origins: DeliveryRunOrigin[] }>();
  for (const allocation of allocations) {
    const line = grouped.get(allocation.lineNumber) ?? { lineNumber: allocation.lineNumber, quantity: 0, parts: {}, origins: [] };
    line.quantity += allocation.quantity; addParts(line.parts, allocation.parts);
    line.origins.push({ storeId: allocation.storeId, storeName: allocation.storeName, quantity: allocation.quantity, parts: allocation.parts });
    grouped.set(allocation.lineNumber, line);
  }
  return [...grouped.values()];
}
function validDeliveryStore(value: unknown): value is number | null {
  return value === null || (Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= 2147483647);
}
// Simulate every source for one physical piece, so unclassified legacy balances
// cannot be used twice or refined into too many panels/frames across locations.
function validateDeliveryAllocations(stock: Stock, allocations: DeliveryRunAllocation[]) {
  assertWarehouseFulfillment(stock.unit.piece?.estim.order, 'RELEASE', stock.lineNumber);
  const simulated = { ...stock, storeBalances: stock.storeBalances.map(balance => ({ ...balance })) };
  for (const line of allocations) {
    if (line.quantity > storeQuantity(simulated, line.storeId)) throw new BadRequestException('No more parts of this piece are available at the selected location.');
    const moved = applyPartMovement(simulated, parts(simulated), separateFrame(simulated), {
      quantity: line.quantity, onHandDelta: -line.quantity, releasedDelta: line.quantity,
      fromStoreId: line.storeId, partQuantities: line.parts,
    });
    simulated.partBalances = moved.partBalances as unknown as Prisma.JsonObject;
    simulated.onHand -= line.quantity; simulated.released += line.quantity;
    if (line.storeId === null) simulated.unassigned -= line.quantity;
    else simulated.storeBalances.find(balance => balance.storeId === line.storeId)!.onHand -= line.quantity;
  }
  return simulated;
}
function deliveryRunKey(value: string) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))
    throw new BadRequestException('A valid request identifier is required.');
}
function deliveryRunItem(stock: Stock, quantity: number, selectedParts: PartQuantities, unknownQuantity = false, origins?: DeliveryRunOrigin[]) {
  const unit = presentStock(stock);
  return {
    lineNumber: unit.lineNumber, barcode: unit.barcode, poNumber: unit.poNumber, poName: unit.poName,
    source: unit.source, orderNumber: unit.orderNumber, mark: unit.mark,
    description: unit.description, product: unit.product, system: unit.system,
    configuration: unit.configuration, quantity, parts: selectedParts,
    ...(unknownQuantity ? { unknownQuantity: true } : {}),
    ...(origins ? { origins } : {}),
  };
}
function storeQuantity(stock: Stock, storeId: number | null): number {
  return storeId === null
    ? stock.unassigned
    : stock.storeBalances.find((b) => b.storeId === storeId)?.onHand ?? 0;
}
function countQuantity(
  stock: Stock,
  count: { scope: string; storeId: number | null },
) {
  return count.scope === 'ALL'
    ? stock.onHand
    : storeQuantity(stock, count.storeId);
}
function storeName(value: string) {
  const clean = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (!clean || clean.length > 80 || clean.toLowerCase() === 'unassigned')
    throw new BadRequestException('Enter a store name (1–80 characters). Unassigned is reserved.');
  return clean;
}
function countRevision(
  id: number,
  lines: Array<{
    lineNumber: string;
    expected: number;
    counted: number;
    stockVersion: number;
    partDetails?: unknown;
  }>,
) {
  return hash([
    id,
    [...lines]
      .sort((a, b) => a.lineNumber.localeCompare(b.lineNumber))
      .map((l) => [l.lineNumber, l.expected, l.counted, l.stockVersion, ...(l.partDetails == null ? [] : [l.partDetails])]),
  ]);
}
function paging(query: Query) {
  const page = Number(query.page ?? 1),
    pageSize = Number(query.pageSize ?? 50);
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > 100000 ||
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 100
  )
    throw new BadRequestException('Invalid page.');
  return { page, pageSize, skip: (page - 1) * pageSize, take: pageSize };
}
function stockSearch(
  search: string | undefined,
): Prisma.WarehouseStockWhereInput {
  if (search !== undefined && typeof search !== 'string')
    throw new BadRequestException('Invalid search.');
  const q = search?.trim() ?? '';
  if (q.length > 150)
    throw new BadRequestException('Search must be 150 characters or fewer.');
  if (!q) return {};
  const contains = { contains: q };
  let lineSearch = q.replace(/^I(?=\d)/i, '');
  try { lineSearch = parseFactoryBarcode(q).lineNumber; } catch { /* Free-text searches remain valid. */ }
  return {
    OR: [
      { lineNumber: { contains: lineSearch } },
      { unit: { OR: [
        { mark: contains }, { description: contains },
        { externalPo: { OR: [{ poNumber: contains }, { orderName: contains }, { supplierName: contains }] } },
      ] } },
      {
        unit: {
          piece: {
            OR: [
              { mark: contains },
              { prod: { name: contains } },
              {
                estim: {
                  OR: [
                    { name: contains },
                    { customerFirstName: contains },
                    { customerLastName: contains },
                    {
                      user: {
                        OR: [{ firstName: contains }, { lastName: contains }],
                      },
                    },
                    {
                      order: {
                        OR: [{ number: contains }, { poNumber: contains }],
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    ],
  };
}

function pickupSource(stock: Stock) {
  const order = stock.unit.piece?.estim.order;
  const external = stock.unit.externalPo;
  if (external) return {
    key: `external:${external.id}`, source: 'EXTERNAL' as const,
    orderId: null, externalPoId: external.id, orderNumber: '', poNumber: external.poNumber,
    poName: poDisplay(undefined, external).poName,
  };
  if (!order) throw new BadRequestException('This factory unit has no inventory source.');
  return {
    key: `order:${order.id}`, source: 'ORDER' as const,
    orderId: order.id, externalPoId: null, orderNumber: order.number, poNumber: order.poNumber ?? '',
    poName: poDisplay(stock.unit.piece?.estim, undefined).poName,
  };
}

function pickupSourceWhere(source: { orderId: number | null; externalPoId: number | null }) {
  return source.externalPoId !== null ? { externalPoId: source.externalPoId } : { orderId: source.orderId! };
}

function pickupPoNumber(value: unknown) {
  if (typeof value !== 'string')
    throw new BadRequestException('Enter a factory PO number.');
  const clean = value.trim();
  if (!clean || clean.length > 50)
    throw new BadRequestException('Enter a factory PO number (1–50 characters).');
  return clean;
}

@Injectable()
export class WarehouseService {
  constructor(private readonly prisma: PrismaService) {}

  private staff(actor: AuthUser, admin = false) {
    if (
      !actor ||
      (admin
        ? actor.role?.name !== 'admin'
        : !['admin', 'operator'].includes(actor.role?.name ?? ''))
    )
      throw new ForbiddenException(
        'Warehouse is available to authorized staff only.',
      );
  }
  private receivingStaff(actor: AuthUser) {
    if (actor?.role?.name !== 'technician') this.staff(actor);
  }

  private technician(actor: AuthUser) {
    if (actor?.role?.name !== 'technician')
      throw new ForbiddenException('Use an internal technician account.');
  }
  private factoryPickupStaff(actor: AuthUser) {
    if (actor?.role?.name === 'technician') return;
    this.staff(actor, true);
  }

  private pickupAccess(actor: AuthUser): Prisma.FactoryPickupRunWhereInput {
    return actor.role.name === 'admin' ? {} : { technicians: { some: { technicianId: actor.id } } };
  }

  // Nombre del PO para identificarlo, sin contactos, precios ni enlaces a órdenes.
  private technicianStock(stock: ReturnType<typeof presentStock>) {
    return {
      source: stock.source, externalPoId: stock.externalPoId,
      description: stock.description, supplierName: stock.supplierName,
      lineNumber: stock.lineNumber, barcode: stock.barcode, mark: stock.mark,
      product: stock.product, system: stock.system, configuration: stock.configuration,
      dimensions: stock.dimensions,
      orderNumber: stock.orderNumber, poNumber: stock.poNumber, poName: stock.poName,
      expectedParts: stock.expectedParts, inTransit: stock.inTransit,
      partTracking: stock.partTracking,
      onHand: stock.onHand, pending: stock.pending, version: stock.version,
      installation: stock.installation,
    };
  }

  private technicianWarehouseStock(stock: ReturnType<typeof presentStock>) {
    return {
      ...this.technicianStock(stock),
      orderId: stock.orderId, customer: stock.customer, project: stock.project,
      unassigned: stock.unassigned, stores: stock.stores, released: stock.released,
      state: stock.state, updatedAt: stock.updatedAt,
    };
  }

  private technicianWarehouseQuery(query: Query): Query {
    if (query.storeId !== 'unassigned' &&
        (!query.storeId || !/^[1-9]\d*$/.test(query.storeId) || !Number.isSafeInteger(Number(query.storeId))))
      throw new BadRequestException('Choose the source store, or explicitly select Unassigned.');
    return { ...query, view: 'on_hand', completePo: 'true' };
  }

  async technicianWarehouseInventoryByPo(query: Query, actor: AuthUser) {
    this.technician(actor);
    const result = await this.readInventoryByPo(this.technicianWarehouseQuery(query));
    return { ...result, items: result.items.map(group => ({
      ...group, units: group.units.map(unit => this.technicianWarehouseStock(unit)),
    })) };
  }

  async technicianWarehouseUnit(barcode: string, actor: AuthUser) {
    this.technician(actor);
    const stock = await this.load(this.prisma, parseFactoryBarcode(barcode));
    if (!stock.onHand) throw new NotFoundException('This unit has no parts in the warehouse.');
    return this.technicianWarehouseStock(presentStock(stock));
  }

  async technicianWarehouseHistory(query: Query, actor: AuthUser) {
    this.technician(actor);
    return this.readHistory(query, { actorId: actor.id, type: 'RELEASE', onHandDelta: { lt: 0 } });
  }

  async technicianState(actor: AuthUser) {
    this.technician(actor);
    return this.prisma.$transaction(async (tx) => {
      const stores = await tx.warehouseStore.findMany({
        where: { isActive: true }, select: storeSelect, orderBy: { name: 'asc' },
      });
      const count = await tx.warehouseCount.findUnique({ where: { activeSlot: 1 }, select: { id: true } });
      const where = { ...this.pickupAccess(actor), status: 'ACTIVE' as const };
      const activePickup = await tx.factoryPickupRun.findFirst({
        where, orderBy: { id: 'asc' },
        select: { id: true, startedAt: true },
      });
      const activePickupCount = await tx.factoryPickupRun.count({ where });
      return { stores, countOpen: Boolean(count), activePickup, activePickupCount };
    });
  }

  async technicianPending(query: Query, actor: AuthUser) {
    this.technician(actor);
    const p = paging(query);
    // El cliente no puede cambiar la vista ni pedir existencias o salidas.
    const where: Prisma.WarehouseStockWhereInput = { ...stockSearch(query.search), inTransit: { gt: 0 } };
    return this.prisma.$transaction(async (tx) => ({
      items: (await tx.warehouseStock.findMany({
        where, include: stockInclude, orderBy: { lineNumber: 'asc' }, skip: p.skip, take: p.take,
      })).map((row) => this.technicianStock(presentStock(row))),
      total: await tx.warehouseStock.count({ where }), page: p.page, pageSize: p.pageSize,
    }));
  }

  private async pickupTransitLots(tx: Tx, actor: AuthUser, lines?: string[], pickupRunId?: number) {
    const runs = await tx.factoryPickupRun.findMany({
      where: { ...this.pickupAccess(actor), ...(pickupRunId === undefined ? {} : { id: pickupRunId }) },
      select: { id: true },
    });
    if (pickupRunId !== undefined && !runs.length) throw new NotFoundException('Factory pickup not found.');
    const assigned = new Set(runs.map((run) => run.id));
    const available = new Map<string, Array<{ pickupRunId: number; quantity: number; parts: Record<PartType, number> }>>();
    if (!assigned.size) return available;
    const collections = await tx.warehouseMovement.findMany({
      where: { pickupRunId: { in: [...assigned] }, type: 'COLLECT', reversal: null, stock: { inTransit: { gt: 0 } },
        ...(lines ? { lineNumber: { in: lines } } : {}) },
      select: { lineNumber: true },
    });
    const candidates = [...new Set(collections.map((movement) => movement.lineNumber))];
    if (!candidates.length) return available;
    // Undo pairs cancel each other. Remaining transit is attributed to collection runs;
    // a finished pickup must not grant access to another crew's later collection.
    const movements = await tx.warehouseMovement.findMany({
      where: { lineNumber: { in: candidates }, transitDelta: { not: 0 }, reversalOfId: null, reversal: null },
      select: { lineNumber: true, pickupRunId: true, transitDelta: true, partDetails: true }, orderBy: { id: 'asc' },
    });
    const lots = new Map<string, Array<{ pickupRunId: number | null; parts: Record<PartType, number> }>>();
    for (const movement of movements) {
      const current = lots.get(movement.lineNumber) ?? [];
      lots.set(movement.lineNumber, current);
      const details = movement.partDetails as { deltas?: { inTransit?: PartQuantities } } | null;
      const deltas = partMap(details?.deltas?.inTransit, movement.transitDelta);
      const incoming = zeroParts();
      for (const type of partTypes) {
        if (deltas[type] > 0) incoming[type] = deltas[type];
        let remaining = Math.max(0, -deltas[type]);
        for (const lot of current) {
          if (movement.pickupRunId != null && lot.pickupRunId !== movement.pickupRunId) continue;
          const quantity = Math.min(lot.parts[type], remaining);
          lot.parts[type] -= quantity; remaining -= quantity;
          if (!remaining) break;
        }
        if (remaining) throw new ConflictException('Transit part types do not match the recorded pickup quantities. Review this line before delivery.');
      }
      if (Object.values(incoming).some(quantity => quantity > 0))
        current.push({ pickupRunId: movement.pickupRunId, parts: incoming });
    }
    for (const [line, current] of lots) {
      const byRun = new Map<number, Record<PartType, number>>();
      for (const lot of current) if (lot.pickupRunId != null && assigned.has(lot.pickupRunId) && Object.values(lot.parts).some(quantity => quantity > 0)) {
        const quantities = byRun.get(lot.pickupRunId) ?? zeroParts();
        addParts(quantities, lot.parts); byRun.set(lot.pickupRunId, quantities);
      }
      if (byRun.size) available.set(line, [...byRun].map(([pickupRunId, quantities]) => ({
        pickupRunId, quantity: Object.values(quantities).reduce((sum, value) => sum + value, 0), parts: quantities,
      })));
    }
    return available;
  }

  async technicianCustomerDeliveryOptions(query: Query, actor: AuthUser) {
    this.technician(actor);
    if (query.source === 'WAREHOUSE') {
      if (query.pickupRunId !== undefined)
        throw new BadRequestException('Warehouse deliveries do not use a factory pickup.');
      const result = await this.technicianWarehouseInventoryByPo({ ...query, source: undefined }, actor);
      const storeId = query.storeId === 'unassigned' ? null : Number(query.storeId);
      return {
        items: result.items.map(group => ({
          key: group.key, source: group.source, externalPoId: group.externalPoId,
          supplierName: group.supplierName, orderId: group.orderId,
          orderNumber: group.orderNumber, poNumber: group.poNumber, poName: group.poName,
          customerName: group.customer, projectName: group.project,
          expectedParts: group.units.some(unit => unit.expectedParts === null) ? null
            : group.units.reduce((sum, unit) => sum + (unit.expectedParts ?? 0), 0),
          availableParts: group.units.reduce((sum, unit) => sum + (storeId === null ? unit.unassigned
            : unit.stores.find(store => store.id === storeId)?.onHand ?? 0), 0),
          pieces: group.units.length, lines: group.units,
        })),
        total: result.total, page: result.page, pageSize: result.pageSize,
        countOpen: result.activeCountId !== null,
      };
    }
    if (query.source !== undefined && query.source !== 'TRANSIT')
      throw new BadRequestException('Choose the delivery source.');
    const pickupRunId = query.pickupRunId === undefined ? undefined : Number(query.pickupRunId);
    if (query.pickupRunId !== undefined && (!/^[1-9]\d*$/.test(query.pickupRunId) || !Number.isSafeInteger(pickupRunId)))
      throw new BadRequestException('Choose a valid factory pickup.');
    return this.pickupCustomerDeliveryOptions(query, actor, pickupRunId);
  }

  async factoryPickupCustomerDeliveryOptions(pickupRunId: number, query: Query, actor: AuthUser) {
    this.staff(actor, true);
    if (!Number.isSafeInteger(pickupRunId) || pickupRunId < 1)
      throw new BadRequestException('Choose a valid factory pickup.');
    return this.pickupCustomerDeliveryOptions(query, actor, pickupRunId);
  }

  private async pickupCustomerDeliveryOptions(query: Query, actor: AuthUser, pickupRunId?: number) {
    const p = paging(query);
    stockSearch(query.search); // Validate the same optional search used by inventory.
    if (query.poKey !== undefined && !/^(order|external):[1-9]\d*$/.test(query.poKey))
      throw new BadRequestException('Choose a valid PO.');
    const search = query.search?.trim().toLowerCase() ?? '';
    return this.prisma.$transaction(async (tx) => {
      const available = await this.pickupTransitLots(tx, actor, undefined, pickupRunId);
      const stocks = available.size ? await tx.warehouseStock.findMany({
        where: { lineNumber: { in: [...available.keys()] }, inTransit: { gt: 0 } },
        include: stockInclude, orderBy: { lineNumber: 'asc' },
      }) : [];
      type Option = ReturnType<typeof pickupSource> & {
        customerName: string; projectName: string; expectedParts: number | null;
        availableParts: number; pieces: number; lines: ReturnType<WarehouseService['technicianStock']>[];
      };
      const groups = new Map<string, Option>();
      for (const stock of stocks) {
        const source = pickupSource(stock), unit = presentStock(stock);
        if (query.poKey && source.key !== query.poKey) continue;
        const quantity = Math.min(stock.inTransit, available.get(stock.lineNumber)!.reduce((sum, lot) => sum + lot.quantity, 0));
        if (!quantity) continue;
        let group = groups.get(source.key);
        if (!group) {
          group = { ...source, customerName: unit.customer, projectName: unit.project,
            expectedParts: 0, availableParts: 0, pieces: 0, lines: [] };
          groups.set(source.key, group);
        }
        group.availableParts += quantity; group.pieces += 1;
        const availableTypes = zeroParts();
        for (const lot of available.get(stock.lineNumber)!) addParts(availableTypes, lot.parts);
        group.lines.push({ ...this.technicianStock(unit), inTransit: quantity,
          partTracking: { ...unit.partTracking, inTransit: availableTypes } });
      }
      const filtered = [...groups.values()].filter((group) => !search || [
        group.poNumber, group.orderNumber, group.customerName, group.projectName,
        ...group.lines.flatMap((line) => [line.description, line.mark, line.lineNumber]),
      ].some((value) => value.toLowerCase().includes(search)))
        .sort((a, b) => a.poNumber.localeCompare(b.poNumber) || a.key.localeCompare(b.key));
      const items = filtered.slice(p.skip, p.skip + p.take);
      // Expected totals describe the full PO, including units not yet collected.
      if (items.length) {
        const all = await tx.warehouseStock.findMany({ where: { OR: items.map((item) => item.externalPoId !== null
          ? { unit: { externalPoId: item.externalPoId } }
          : { unit: { piece: { estim: { order: { id: item.orderId! } } } } }) }, include: stockInclude });
        for (const stock of all) {
          const group = groups.get(pickupSource(stock).key);
          if (!group || group.expectedParts === null) continue;
          const expected = parts(stock);
          group.expectedParts = expected === null ? null : group.expectedParts + expected;
        }
      }
      const count = await tx.warehouseCount.findUnique({ where: { activeSlot: 1 }, select: { id: true } });
      return { items, total: filtered.length, page: p.page, pageSize: p.pageSize, countOpen: Boolean(count) };
    });
  }

  async technicianScan(dto: WarehouseScanDto, actor: AuthUser) {
    this.technician(actor);
    if (dto.action === 'COLLECT')
      throw new BadRequestException(
        'Start or resume a factory pickup before collecting parts.',
      );
    const result = await this.scan(dto, actor);
    return {
      stock: this.technicianStock(result.stock), replayed: result.replayed,
      movement: {
        id: result.movement.id, type: result.movement.type, quantity: result.movement.quantity,
        createdAt: result.movement.createdAt, toStore: result.movement.toStore,
        fromStore: result.movement.fromStore,
      },
    };
  }

  private async pickupOrderSnapshot(
    tx: Tx,
    poNumberValue: string,
    currentRunId?: number,
  ) {
    const poNumber = pickupPoNumber(poNumberValue);
    const order = await tx.order.findUnique({
      where: { poNumber },
      select: { ...poOrderSelect, fulfillmentMethod: true },
    });
    const external = order ? null : await tx.factoryPo.findFirst({ where: { poNumber, orderId: null } });
    if (!order?.poNumber && !external)
      throw new NotFoundException('PO not found. Check the factory PO number.');
    if (external)
      await tx.$queryRaw`SELECT id FROM factory_pos WHERE id = ${external.id} FOR UPDATE`;
    assertWarehouseFulfillment(order, 'COLLECT');
    const source = external ? {
      key: `external:${external.id}`, source: 'EXTERNAL' as const,
      orderId: null, externalPoId: external.id, orderNumber: '', poNumber: external.poNumber,
      poName: poDisplay(undefined, external).poName,
    } : {
      key: `order:${order!.id}`, source: 'ORDER' as const,
      orderId: order!.id, externalPoId: null, orderNumber: order!.number, poNumber: order!.poNumber!,
      poName: poDisplay(order!.estimate, undefined).poName,
    };

    const active = await tx.factoryPickupRunOrder.findFirst({
      where: { ...pickupSourceWhere(source), activeSlot: 1 },
      select: { pickupRunId: true },
    });
    if (active && active.pickupRunId !== currentRunId)
      throw new ConflictException(
        'This PO is already included in another active factory pickup.',
      );

    const stocks = await tx.warehouseStock.findMany({
      where: {
        unit: external ? { externalPoId: external.id } : { piece: { estim: { order: { id: order!.id } } } },
      },
      include: stockInclude,
      orderBy: { lineNumber: 'asc' },
    });
    if (!stocks.length)
      throw new BadRequestException(
        'This PO has no factory units. Import its factory JSON first.',
      );

    const lines = stocks.map((stock) => {
      const expected = parts(stock);
      if (!expected)
        throw new BadRequestException(
          `Expected physical parts are not configured for Line ${stock.lineNumber}.`,
        );
      return {
        stock,
        targetParts: Math.max(
          0,
          expected - stock.inTransit - stock.onHand - stock.released,
        ),
      };
    }).filter((line) => line.targetParts > 0);

    if (!lines.length)
      throw new BadRequestException('This PO has already been fully collected.');

    return { source, lines };
  }

  private async addPickupOrder(
    tx: Tx,
    pickupRunId: number,
    poNumber: string,
    addedDuringPickup: boolean,
  ) {
    const snapshot = await this.pickupOrderSnapshot(tx, poNumber, pickupRunId);
    const existing = await tx.factoryPickupRunOrder.findFirst({
      where: { pickupRunId, ...pickupSourceWhere(snapshot.source) },
    });
    if (existing) return snapshot;

    await tx.factoryPickupRunOrder.create({
      data: {
        pickupRunId,
        ...pickupSourceWhere(snapshot.source),
        addedDuringPickup,
      },
    });
    await tx.factoryPickupRunLine.createMany({
      data: snapshot.lines.map(({ stock, targetParts }) => ({
        pickupRunId,
        lineNumber: stock.lineNumber,
        targetParts,
      })),
    });
    return snapshot;
  }

  private async pickupRunSummary(
    tx: Tx,
    pickupRunId: number,
    actor: AuthUser,
  ) {
    const run = await tx.factoryPickupRun.findFirst({
      where: { id: pickupRunId, ...this.pickupAccess(actor) },
      select: {
        id: true,
        createdBy: { select: actorSelect },
        closedBy: { select: actorSelect },
        technicians: { select: { technician: { select: actorSelect } }, orderBy: { technicianId: 'asc' } },
        status: true,
        cycle: true,
        activeSlot: true,
        events: { include: { actor: { select: actorSelect } }, orderBy: { id: 'asc' } },
        startedAt: true,
        finishedAt: true,
        partialReason: true,
        note: true,
      },
    });
    if (!run)
      throw new NotFoundException('Factory pickup not found.');

    const [orders, lines, movements, historicalMovement] = await Promise.all([
      tx.factoryPickupRunOrder.findMany({
        where: { pickupRunId },
        include: { order: { select: poOrderSelect }, externalPo: true },
        orderBy: { addedAt: 'asc' },
      }),
      tx.factoryPickupRunLine.findMany({
        where: { pickupRunId },
        include: { stock: { include: stockInclude } },
        orderBy: { lineNumber: 'asc' },
      }),
      tx.warehouseMovement.findMany({
        // Una lectura COLLECT revertida deja de contar para el progreso del pickup.
        where: { pickupRunId, type: 'COLLECT', reversal: null },
        select: { lineNumber: true, quantity: true, actor: { select: actorSelect }, createdAt: true },
        orderBy: { id: 'asc' },
      }),
      tx.warehouseMovement.findFirst({ where: { pickupRunId }, select: { id: true } }),
    ]);

    const collectedByLine = new Map<string, number>();
    for (const movement of movements)
      collectedByLine.set(
        movement.lineNumber,
        (collectedByLine.get(movement.lineNumber) ?? 0) + movement.quantity,
      );

    const presentedLines = lines.map((line) => {
      const unit = this.technicianStock(presentStock(line.stock));
      const collected = Math.min(
        line.targetParts,
        collectedByLine.get(line.lineNumber) ?? 0,
      );
      const remaining = Math.max(0, line.targetParts - collected);
      return {
        ...unit,
        ...pickupSource(line.stock),
        targetParts: line.targetParts,
        collected,
        remaining,
        collectionState:
          remaining === 0
            ? 'COMPLETE'
            : collected > 0
              ? 'PARTIAL'
              : 'PENDING',
      };
    });

    const orderItems = orders.map((entry) => {
      const key = entry.externalPoId != null ? `external:${entry.externalPoId}` : `order:${entry.orderId}`;
      const orderLines = presentedLines.filter(
        (line) => line.key === key,
      );
      const expectedParts = orderLines.reduce(
        (sum, line) => sum + line.targetParts,
        0,
      );
      const collectedParts = orderLines.reduce(
        (sum, line) => sum + line.collected,
        0,
      );
      return {
        key,
        source: entry.externalPoId != null ? 'EXTERNAL' as const : 'ORDER' as const,
        externalPoId: entry.externalPoId ?? null,
        orderId: entry.orderId,
        orderNumber: entry.order?.number ?? '',
        poNumber: entry.externalPo?.poNumber ?? entry.order?.poNumber ?? '',
        poName: orderLines[0]?.poName ?? poDisplay(entry.order?.estimate, entry.externalPo).poName,
        addedDuringPickup: entry.addedDuringPickup,
        addedAt: entry.addedAt,
        pieces: orderLines.length,
        expectedParts,
        collectedParts,
        remainingParts: Math.max(0, expectedParts - collectedParts),
      };
    });
    const expectedParts = presentedLines.reduce(
      (sum, line) => sum + line.targetParts,
      0,
    );
    const collectedParts = presentedLines.reduce(
      (sum, line) => sum + line.collected,
      0,
    );

    const collectors = new Map<number, { id: number; name: string; parts: number; firstScanAt: Date; lastScanAt: Date }>();
    for (const movement of movements) {
      const collector = collectors.get(movement.actor.id) ?? {
        id: movement.actor.id, name: name(movement.actor), parts: 0,
        firstScanAt: movement.createdAt, lastScanAt: movement.createdAt,
      };
      collector.parts += movement.quantity;
      collector.lastScanAt = movement.createdAt;
      collectors.set(collector.id, collector);
    }

    return {
      id: run.id,
      cycle: run.cycle,
      events: run.events.map((event) => ({
        id: event.id, status: event.status, cycle: event.cycle, createdAt: event.createdAt,
        actor: { id: event.actor.id, name: name(event.actor) }, partialReason: event.partialReason, note: event.note,
      })),
      createdBy: { id: run.createdBy.id, name: name(run.createdBy) },
      closedBy: run.closedBy ? { id: run.closedBy.id, name: name(run.closedBy) } : null,
      technicians: run.technicians.map(({ technician }) => ({ id: technician.id, name: name(technician) })),
      collectors: [...collectors.values()],
      status: run.status,
      canEditOrders: actor.role.name === 'admin' && run.status === 'ACTIVE' && run.activeSlot === 1 && !historicalMovement,
      canDelete: actor.role.name === 'admin' && !historicalMovement,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      partialReason: run.partialReason,
      note: run.note,
      poCount: orders.length,
      expectedParts,
      collectedParts,
      remainingParts: Math.max(0, expectedParts - collectedParts),
      orders: orderItems,
      lines: presentedLines,
    };
  }

  async factoryPickupCurrent(actor: AuthUser) {
    this.factoryPickupStaff(actor);
    return this.prisma.$transaction(async (tx) => {
      const run = await tx.factoryPickupRun.findFirst({
        where: { ...this.pickupAccess(actor), status: 'ACTIVE' },
        orderBy: { id: 'asc' },
        select: { id: true },
      });
      return run ? this.pickupRunSummary(tx, run.id, actor) : null;
    });
  }

  async factoryPickups(query: Query, actor: AuthUser) {
    this.factoryPickupStaff(actor);
    const p = paging(query);
    if (p.pageSize > 50) throw new BadRequestException('Pickup pages are limited to 50 items.');
    const where: Prisma.FactoryPickupRunWhereInput = {
      ...this.pickupAccess(actor),
      status: query.status === 'CLOSED' ? { in: ['COMPLETED', 'PARTIAL'] } : 'ACTIVE',
    };
    return this.prisma.$transaction(async (tx) => {
      const runs = await tx.factoryPickupRun.findMany({
        where, select: { id: true }, orderBy: { id: 'desc' }, skip: p.skip, take: Math.min(p.take, 50),
      });
      const items = await Promise.all(runs.map(async (run) => {
        const { lines: _lines, ...summary } = await this.pickupRunSummary(tx, run.id, actor);
        return summary;
      }));
      return { items, total: await tx.factoryPickupRun.count({ where }), page: p.page, pageSize: Math.min(p.take, 50) };
    });
  }

  async factoryPickup(id: number, actor: AuthUser) {
    this.factoryPickupStaff(actor);
    return this.prisma.$transaction((tx) => this.pickupRunSummary(tx, id, actor));
  }

  async factoryPickupTechnicians(actor: AuthUser) {
    this.staff(actor, true);
    const technicians = await this.prisma.user.findMany({
      where: { role: { name: 'technician' }, isActive: true, deletedAt: null },
      select: actorSelect, orderBy: [{ firstName: 'asc' }, { id: 'asc' }],
    });
    return technicians.map((user) => ({ id: user.id, name: name(user) }));
  }

  private async validatePickupTechnicians(tx: Tx, ids: number[]) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 50 ||
        ids.some((id) => !Number.isSafeInteger(id) || id < 1) || new Set(ids).size !== ids.length)
      throw new BadRequestException('Assign between 1 and 50 different technicians.');
    const count = await tx.user.count({
      where: { id: { in: ids }, role: { name: 'technician' }, isActive: true, deletedAt: null },
    });
    if (count !== ids.length)
      throw new BadRequestException('Assign active technician accounts only. Refresh the technician list.');
  }

  async assignFactoryPickup(id: number, dto: FactoryPickupAssignmentsDto, actor: AuthUser) {
    this.staff(actor, true);
    return this.transaction(async (tx) => {
      await this.lockPickupRun(tx, id, actor);
      await this.validatePickupTechnicians(tx, dto.technicianIds);
      await tx.factoryPickupRunTechnician.deleteMany({ where: { pickupRunId: id } });
      await tx.factoryPickupRunTechnician.createMany({
        data: dto.technicianIds.map((technicianId) => ({ pickupRunId: id, technicianId })),
      });
      return this.pickupRunSummary(tx, id, actor);
    });
  }

  async factoryPickupPo(poNumber: string, actor: AuthUser) {
    this.staff(actor, true);
    return this.prisma.$transaction(async (tx) => {
      const snapshot = await this.pickupOrderSnapshot(tx, poNumber);
      return {
        ...snapshot.source,
        pieces: snapshot.lines.length,
        parts: snapshot.lines.reduce((sum, line) => sum + line.targetParts, 0),
      };
    });
  }

  async startFactoryPickup(dto: FactoryPickupRunCreateDto, actor: AuthUser) {
    this.staff(actor, true);
    if (!Array.isArray(dto.poNumbers) || !dto.poNumbers.length || dto.poNumbers.length > 50)
      throw new BadRequestException('Add between 1 and 50 POs to this pickup.');
    const poNumbers = dto.poNumbers.map(pickupPoNumber);
    if (new Set(poNumbers.map((po) => po.toLocaleLowerCase())).size !== poNumbers.length)
      throw new BadRequestException('Add each PO only once.');

    return this.transaction(async (tx) => {
      await this.noCount(tx);
      await this.validatePickupTechnicians(tx, dto.technicianIds);
      const run = await tx.factoryPickupRun.create({
        data: { createdById: actor.id },
        select: { id: true },
      });
      await tx.factoryPickupRunTechnician.createMany({
        data: dto.technicianIds.map((technicianId) => ({ pickupRunId: run.id, technicianId })),
      });
      for (const poNumber of poNumbers)
        await this.addPickupOrder(tx, run.id, poNumber, false);
      return this.pickupRunSummary(tx, run.id, actor);
    }, 60000);
  }

  private async lockPickupRun(tx: Tx, pickupRunId: number, actor: AuthUser, requireActive = true) {
    await tx.$queryRaw`SELECT id FROM factory_pickup_runs WHERE id = ${pickupRunId} FOR UPDATE`;
    const run = await tx.factoryPickupRun.findFirst({ where: { id: pickupRunId, ...this.pickupAccess(actor) } });
    if (!run)
      throw new NotFoundException('Factory pickup not found.');
    if (requireActive && (run.status !== 'ACTIVE' || run.activeSlot !== 1))
      throw new ConflictException('This factory pickup is already closed.');
    return run;
  }

  private async assertPickupHasNoMovements(tx: Tx, pickupRunId: number) {
    // An undone reading is still a historical movement and must keep its pickup.
    if (await tx.warehouseMovement.findFirst({ where: { pickupRunId }, select: { id: true } }))
      throw new ConflictException({
        code: 'PICKUP_HAS_MOVEMENTS',
        message: 'This pickup has recorded movements. Its POs cannot be edited and the pickup cannot be deleted, even if its scans were undone.',
      });
  }

  async addFactoryPickupPos(id: number, dto: FactoryPickupRunPosDto, actor: AuthUser) {
    this.staff(actor, true);
    if (!Array.isArray(dto.poNumbers) || !dto.poNumbers.length || dto.poNumbers.length > 50)
      throw new BadRequestException('Add between 1 and 50 POs to this pickup.');
    const poNumbers = dto.poNumbers.map(pickupPoNumber);
    if (new Set(poNumbers.map(po => po.toLocaleLowerCase())).size !== poNumbers.length)
      throw new BadRequestException('Add each PO only once.');
    return this.transaction(async tx => {
      await this.lockPickupRun(tx, id, actor);
      await this.noCount(tx);
      await this.assertPickupHasNoMovements(tx, id);
      const existing = await tx.factoryPickupRunOrder.findMany({
        where: { pickupRunId: id },
        include: { order: { select: { poNumber: true } }, externalPo: { select: { poNumber: true } } },
      });
      const includedNumbers = new Set(existing.map(entry => (entry.externalPo?.poNumber ?? entry.order?.poNumber ?? '').toLocaleLowerCase()));
      const additions = poNumbers.filter(po => !includedNumbers.has(po.toLocaleLowerCase()));
      if (existing.length + additions.length > 50)
        throw new BadRequestException('A pickup can include at most 50 POs.');
      for (const poNumber of additions) await this.addPickupOrder(tx, id, poNumber, true);
      return this.pickupRunSummary(tx, id, actor);
    }, 60000);
  }

  async removeFactoryPickupPo(id: number, poKey: string, actor: AuthUser) {
    this.staff(actor, true);
    if (!isCustomerDeliveryPoKey(poKey)) throw new BadRequestException('Choose a valid warehouse PO key.');
    const source = poKey.startsWith('external:')
      ? { externalPoId: Number(poKey.slice(9)), orderId: null }
      : { externalPoId: null, orderId: Number(poKey.slice(6)) };
    return this.transaction(async tx => {
      await this.lockPickupRun(tx, id, actor);
      await this.noCount(tx);
      await this.assertPickupHasNoMovements(tx, id);
      const entry = await tx.factoryPickupRunOrder.findFirst({ where: { pickupRunId: id, ...pickupSourceWhere(source) } });
      // A repeated removal recovers the current pickup without removing another PO.
      if (!entry) return this.pickupRunSummary(tx, id, actor);
      if (await tx.factoryPickupRunOrder.count({ where: { pickupRunId: id } }) <= 1)
        throw new ConflictException('Keep at least one PO in the pickup, or use Delete pickup to remove it entirely.');
      await tx.factoryPickupRunLine.deleteMany({ where: {
        pickupRunId: id,
        stock: { unit: source.externalPoId !== null
          ? { externalPoId: source.externalPoId }
          : { piece: { estim: { order: { id: source.orderId! } } } } },
      } });
      await tx.factoryPickupRunOrder.deleteMany({ where: { id: entry.id, pickupRunId: id } });
      return this.pickupRunSummary(tx, id, actor);
    }, 60000);
  }

  async deleteFactoryPickup(id: number, actor: AuthUser) {
    this.staff(actor, true);
    if (!Number.isSafeInteger(id) || id < 1) throw new BadRequestException('Choose a valid factory pickup.');
    return this.transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM factory_pickup_runs WHERE id = ${id} FOR UPDATE`;
      const run = await tx.factoryPickupRun.findFirst({ where: { id } });
      if (!run) return { id, deleted: true as const };
      await this.noCount(tx);
      await this.assertPickupHasNoMovements(tx, id);
      await tx.factoryPickupRunLine.deleteMany({ where: { pickupRunId: id } });
      await tx.factoryPickupRunOrder.deleteMany({ where: { pickupRunId: id } });
      await tx.factoryPickupRunTechnician.deleteMany({ where: { pickupRunId: id } });
      await tx.factoryPickupRunEvent.deleteMany({ where: { pickupRunId: id } });
      await tx.factoryPickupRun.deleteMany({ where: { id } });
      return { id, deleted: true as const };
    }, 60000);
  }

  async factoryPickupScan(
    pickupRunId: number,
    dto: FactoryPickupRunScanDto,
    actor: AuthUser,
  ) {
    this.factoryPickupStaff(actor);
    const reading = requestedPartType(dto.barcode, dto.partType);
    const { lineNumber, partType, hashPartType } = reading;
    const requestHash = hash([
      actor.id,
      'PICKUP_COLLECT',
      pickupRunId,
      lineNumber,
      ...(hashPartType ? [{ partType: hashPartType }] : []),
    ]);

    return this.transaction(async (tx) => {
      const run = await this.lockPickupRun(tx, pickupRunId, actor, false);
      const replay = await this.replay(tx, dto.requestKey, requestHash);
      if (replay)
        return {
          kind: 'COLLECTED' as const,
          stock: this.technicianStock(replay.stock),
          movement: {
            id: replay.movement.id,
            type: replay.movement.type,
            quantity: replay.movement.quantity,
            createdAt: replay.movement.createdAt,
            toStore: replay.movement.toStore,
          },
          replayed: true,
          pickup: await this.pickupRunSummary(tx, pickupRunId, actor),
        };
      // Permite recuperar una respuesta perdida después del cierre, sin aceptar lecturas nuevas.
      if (run.status !== 'ACTIVE' || run.activeSlot !== 1)
        throw new ConflictException('This factory pickup is already closed.');
      await this.noCount(tx);
      const stock = await this.load(tx, reading);
      const order = stock.unit.piece?.estim.order;
      const source = pickupSource(stock);
      assertWarehouseFulfillment(order, 'COLLECT');
      const expected = parts(stock);
      if (!expected)
        throw new BadRequestException(
          `Expected physical parts are not configured for Line ${lineNumber}.`,
        );
      const globallyRemaining =
        expected - stock.inTransit - stock.onHand - stock.released;
      if (globallyRemaining <= 0)
        throw new BadRequestException(
          'All expected parts for this line have already been collected.',
        );

      let runOrder = await tx.factoryPickupRunOrder.findFirst({
        where: { pickupRunId, ...pickupSourceWhere(source) },
      });
      if (!runOrder && !dto.addPo) {
        const snapshot = await this.pickupOrderSnapshot(
          tx,
          source.poNumber,
          pickupRunId,
        );
        return {
          kind: 'PO_NOT_INCLUDED' as const,
          candidate: {
            ...this.technicianStock(presentStock(stock)),
            ...source,
            pieces: snapshot.lines.length,
            parts: snapshot.lines.reduce(
              (sum, line) => sum + line.targetParts,
              0,
            ),
          },
        };
      }
      if (!runOrder) {
        if (!source.poNumber)
          throw new BadRequestException('This order does not have a factory PO number.');
        await this.addPickupOrder(tx, pickupRunId, source.poNumber, true);
        runOrder = await tx.factoryPickupRunOrder.findFirst({
          where: { pickupRunId, ...pickupSourceWhere(source) },
        });
      }

      let runLine = await tx.factoryPickupRunLine.findUnique({
        where: {
          pickupRunId_lineNumber: { pickupRunId, lineNumber },
        },
      });
      if (!runLine) {
        runLine = await tx.factoryPickupRunLine.create({
          data: {
            pickupRunId,
            lineNumber,
            targetParts: globallyRemaining,
          },
        });
      }
      const collected = await tx.warehouseMovement.aggregate({
        where: { pickupRunId, lineNumber, type: 'COLLECT', reversal: null },
        _sum: { quantity: true },
      });
      if ((collected._sum.quantity ?? 0) >= runLine.targetParts)
        throw new BadRequestException(
          'All expected parts for this line have already been collected in this pickup.',
        );

      const result = await this.move(tx, stock, {
        type: 'COLLECT',
        actorId: actor.id,
        requestKey: dto.requestKey,
        requestHash,
        transitDelta: 1,
        quantity: 1,
        pickupRunId,
        partType,
      });
      return {
        kind: 'COLLECTED' as const,
        stock: this.technicianStock(result.stock),
        movement: {
          id: result.movement.id,
          type: result.movement.type,
          quantity: result.movement.quantity,
          createdAt: result.movement.createdAt,
          toStore: result.movement.toStore,
        },
        replayed: result.replayed,
        pickup: await this.pickupRunSummary(tx, pickupRunId, actor),
      };
    }, 60000);
  }

  async finishFactoryPickup(
    pickupRunId: number,
    dto: FactoryPickupRunFinishDto,
    actor: AuthUser,
  ) {
    this.factoryPickupStaff(actor);
    return this.transaction(async (tx) => {
      const run = await this.lockPickupRun(tx, pickupRunId, actor, false);
      if (dto.cycle !== run.cycle)
        throw new ConflictException('This pickup was reopened. Refresh it before closing again.');
      const note = dto.note?.trim() || null;
      if (note && note.length > 500)
        throw new BadRequestException('Pickup note must be 500 characters or fewer.');
      // Un reintento recupera el cierre guardado, sin sobrescribirlo ni liberar otro PO.
      if (run.status !== 'ACTIVE') {
        const partialReason = run.status === 'PARTIAL' ? dto.partialReason ?? null : null;
        if (run.note !== note || run.partialReason !== partialReason)
          throw new ConflictException('This factory pickup was already closed with different details.');
        return this.pickupRunSummary(tx, pickupRunId, actor);
      }
      const summary = await this.pickupRunSummary(tx, pickupRunId, actor);
      const partial = summary.remainingParts > 0;
      if (partial && !dto.partialReason)
        throw new BadRequestException(
          'Choose why this pickup is being finished with parts remaining.',
        );
      await tx.factoryPickupRun.update({
        where: { id: pickupRunId },
        data: {
          status: partial ? 'PARTIAL' : 'COMPLETED',
          activeSlot: null,
          finishedAt: new Date(),
          closedById: actor.id,
          partialReason: partial ? dto.partialReason : null,
          note,
        },
      });
      await tx.factoryPickupRunOrder.updateMany({
        where: { pickupRunId },
        data: { activeSlot: null },
      });
      await tx.factoryPickupRunEvent.create({ data: {
        pickupRunId, actorId: actor.id, cycle: run.cycle,
        status: partial ? 'PARTIAL' : 'COMPLETED', partialReason: partial ? dto.partialReason : null, note,
      } });
      return this.pickupRunSummary(tx, pickupRunId, actor);
    });
  }

  async reopenFactoryPickup(id: number, dto: FactoryPickupRunCycleDto, actor: AuthUser) {
    this.staff(actor, true);
    return this.transaction(async (tx) => {
      const run = await this.lockPickupRun(tx, id, actor, false);
      // La repetición de una reapertura no crea otro ciclo ni afecta al trabajo posterior.
      if (run.status === 'ACTIVE' && run.cycle === dto.cycle + 1)
        return this.pickupRunSummary(tx, id, actor);
      if (run.status === 'ACTIVE' || run.cycle !== dto.cycle)
        throw new ConflictException('This pickup has changed. Refresh it before reopening.');
      await this.noCount(tx);
      const summary = await this.pickupRunSummary(tx, id, actor);
      const other = await tx.factoryPickupRunOrder.findFirst({
        where: {
          OR: summary.orders.map(pickupSourceWhere), activeSlot: 1, pickupRunId: { not: id },
        },
        include: { order: { select: { poNumber: true } }, externalPo: { select: { poNumber: true } } },
      });
      if (other)
        throw new ConflictException(`PO ${other.externalPo?.poNumber ?? other.order?.poNumber} is already in active pickup #${other.pickupRunId}. Close that pickup before reopening this one.`);
      for (const line of summary.lines) {
        const stock = await this.load(tx, line.lineNumber);
        assertWarehouseFulfillment(stock.unit.piece?.estim.order, 'REOPEN');
        const available = (parts(stock) ?? 0) - stock.inTransit - stock.onHand - stock.released;
        if (line.remaining > Math.max(0, available))
          throw new ConflictException('Some remaining parts have already been collected or received outside this pickup. Create a new pickup for the parts still at the factory.');
      }
      await tx.factoryPickupRunOrder.updateMany({ where: { pickupRunId: id }, data: { activeSlot: 1 } });
      await tx.factoryPickupRun.update({ where: { id }, data: {
        status: 'ACTIVE', activeSlot: 1, cycle: { increment: 1 }, finishedAt: null,
        closedById: null, partialReason: null, note: null,
      } });
      await tx.factoryPickupRunEvent.create({ data: { pickupRunId: id, actorId: actor.id, cycle: run.cycle + 1, status: 'ACTIVE' } });
      return this.pickupRunSummary(tx, id, actor);
    });
  }

  private async transaction<T>(work: (tx: Tx) => Promise<T>, timeout = 20000): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.prisma.$transaction(work, {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          timeout,
        });
      } catch (e) {
        if (
          e instanceof Prisma.PrismaClientKnownRequestError &&
          (['P2034', 'P2002'].includes(e.code) ||
            // MySQL reports deadlocks in explicit row-lock queries as P2010.
            (e.code === 'P2010' && String(e.meta?.code) === '1213'))
        ) {
          if (attempt < 2) continue;
          throw new ConflictException(
            'Warehouse changed during this operation. Retry the same reading.',
          );
        }
        throw e;
      }
    }
  }
  // El bloqueo del store impide desactivarlo mientras una operación recibe stock.
  private async lockStores(tx: Tx, ids: number[], activeIds: number[] = []) {
    const unique = [...new Set(ids)].sort((a, b) => a - b);
    for (const id of unique) {
      if (!Number.isSafeInteger(id) || id < 1)
        throw new BadRequestException('Choose a valid store.');
      await tx.$queryRaw`SELECT id FROM warehouse_stores WHERE id = ${id} FOR UPDATE`;
      const store = await tx.warehouseStore.findUnique({ where: { id } });
      if (!store) throw new NotFoundException('Store not found.');
      if (activeIds.includes(id) && !store.isActive)
        throw new ConflictException('This store is inactive. Choose an active store.');
    }
  }
  private async load(tx: Tx, barcode: string | Pick<FactoryBarcode, 'lineNumber' | 'panelLabel'>): Promise<Stock> {
    const lineNumber = typeof barcode === 'string' ? barcode : barcode.lineNumber;
    // Use the same external PO lock as reimports before reading operational counts.
    await tx.$queryRaw`SELECT p.id FROM factory_pos p INNER JOIN factory_units u ON u.externalPoId = p.id WHERE u.lineNumber = ${lineNumber} FOR UPDATE`;
    const stock = await tx.warehouseStock.findUnique({
      where: { lineNumber },
      include: stockInclude,
    });
    if (!stock)
      throw new NotFoundException(
        'Barcode not found. Import its factory JSON into an order or as an External PO first.',
      );
    if (!stock.unit.piece?.estim.order && !stock.unit.externalPo)
      throw new BadRequestException(
        'This factory unit is not associated with an order or External PO.',
      );
    if (typeof barcode !== 'string' && barcode.panelLabel) {
      const piece = stock.unit.piece;
      const acceptsPanel = piece
        ? piece.prod.kind !== 'LINEAR_MATERIAL' && piece.prod.diagramFamily === 'WINDOW_WALL' &&
          PANEL_LABEL_SERIES.includes(piece.syst.name.trim().match(/^series?\s+(\d+)$/i)?.[1] ?? '')
        : isPanelLabelDescription(stock.unit.description ?? '');
      if (!acceptsPanel)
        throw new BadRequestException(`The -PANEL label is only expected for window wall or storefront units in series ${PANEL_LABEL_SERIES.join(', ')}.`);
    }
    return stock;
  }
  private async noCount(tx: Tx) {
    const count = await tx.warehouseCount.findUnique({
      where: { activeSlot: 1 },
    });
    if (count)
      throw new ConflictException(
        `Physical count #${count.id} is open. Finish or cancel it before moving stock.`,
      );
  }
  private async replay(tx: Tx, requestKey: string, requestHash: string) {
    const movement = await tx.warehouseMovement.findUnique({
      where: { requestKey },
      include: movementInclude,
    });
    if (!movement) return null;
    if (movement.requestHash !== requestHash)
      throw new ConflictException(
        'This request identifier was already used for another operation.',
      );
    return {
      stock: presentStock(await this.load(tx, movement.lineNumber)),
      movement: presentMovement(movement),
      replayed: true,
    };
  }
  private async move(
    tx: Tx,
    stock: Stock,
    data: {
      type: WarehouseMovementType;
      actorId: number;
      requestKey: string;
      requestHash: string;
      transitDelta?: number;
      onHandDelta?: number;
      releasedDelta?: number;
      expectedParts?: number;
      reason?: string;
      reversalOfId?: number;
      countId?: number;
      quantity?: number;
      fromStoreId?: number | null;
      toStoreId?: number | null;
      pickupRunId?: number;
      installationJobId?: number | null;
      installationAddress?: string | null;
      customerDeliveryId?: number;
      partType?: 'DOOR' | 'FRAME' | 'WINDOW';
      partQuantities?: PartQuantities;
      sourcePartQuantities?: PartQuantities;
      undoDetails?: unknown;
      typedOverride?: ReturnType<typeof reconcilePartCount>;
    },
  ) {
    const { transitDelta = 0, onHandDelta = 0, releasedDelta = 0,
      quantity = Math.max(Math.abs(transitDelta), Math.abs(onHandDelta), Math.abs(releasedDelta)),
      fromStoreId = null, toStoreId = null } = data;
    const next = {
      expectedParts: data.expectedParts ?? parts(stock),
      inTransit: stock.inTransit + transitDelta,
      onHand: stock.onHand + onHandDelta,
      released: stock.released + releasedDelta,
    };
    assertBalances(next);
    const typed = data.typedOverride ?? applyPartMovement(stock, next.expectedParts, separateFrame(stock), {
      quantity, transitDelta, onHandDelta, releasedDelta, fromStoreId, toStoreId,
      partType: data.partType, partQuantities: data.partQuantities, sourcePartQuantities: data.sourcePartQuantities, undoDetails: data.undoDetails,
    });
    const assigned = stock.storeBalances.reduce((sum, b) => sum + b.onHand, 0);
    if (stock.unassigned < 0 || assigned + stock.unassigned !== stock.onHand)
      throw new ConflictException('Store balances do not match warehouse stock. Review this unit before moving it.');
    const changes = new Map<number, number>();
    if (fromStoreId !== null) changes.set(fromStoreId, -quantity);
    if (toStoreId !== null) changes.set(toStoreId, (changes.get(toStoreId) ?? 0) + quantity);
    const unassigned = stock.unassigned + onHandDelta
      - [...changes.values()].reduce((sum, delta) => sum + delta, 0);
    if (unassigned < 0)
      throw new BadRequestException('Not enough Unassigned parts. Choose the store that holds these parts; for a count, count the affected store separately.');
    for (const [storeId, delta] of changes) {
      if (storeQuantity(stock, storeId) + delta < 0)
        throw new BadRequestException('Not enough parts in the selected source store.');
    }
    const changed = await tx.warehouseStock.updateMany({
      where: { lineNumber: stock.lineNumber, version: stock.version },
      data: { ...next, unassigned, partBalances: typed.partBalances as Prisma.InputJsonValue, version: { increment: 1 } },
    });
    if (changed.count !== 1)
      throw new ConflictException(
        'This unit changed. Refresh it before trying again.',
      );
    for (const [storeId, delta] of changes) {
      if (delta === 0) continue;
      await tx.warehouseStoreStock.upsert({
        where: { lineNumber_storeId: { lineNumber: stock.lineNumber, storeId } },
        create: { lineNumber: stock.lineNumber, storeId, onHand: storeQuantity(stock, storeId) + delta },
        update: { onHand: { increment: delta } },
      });
    }
    const movement = await tx.warehouseMovement.create({
      data: {
        lineNumber: stock.lineNumber,
        quantity,
        partDetails: typed.partDetails as Prisma.InputJsonValue,
        fromStoreId,
        toStoreId,
        type: data.type,
        actorId: data.actorId,
        requestKey: data.requestKey,
        requestHash: data.requestHash,
        transitDelta,
        onHandDelta,
        releasedDelta,
        transitAfter: next.inTransit,
        onHandAfter: next.onHand,
        releasedAfter: next.released,
        expectedPartsBefore: parts(stock),
        expectedPartsAfter: next.expectedParts,
        stockVersionAfter: stock.version + 1,
        reason: data.reason,
        reversalOfId: data.reversalOfId,
        countId: data.countId,
        pickupRunId: data.pickupRunId,
        installationJobId: data.installationJobId,
        installationAddress: data.installationAddress,
        customerDeliveryId: data.customerDeliveryId,
      },
      include: movementInclude,
    });
    return {
      stock: presentStock(await this.load(tx, stock.lineNumber)),
      movement: presentMovement(movement),
      replayed: false,
    };
  }

  async stores(actor: AuthUser) {
    this.staff(actor);
    return this.prisma.$transaction(async (tx) => {
      const stores = await tx.warehouseStore.findMany({ orderBy: { name: 'asc' } });
      const balances = await tx.warehouseStoreStock.groupBy({
        by: ['storeId'], where: { onHand: { gt: 0 } },
        _sum: { onHand: true }, _count: { _all: true },
      });
      return stores.map((s) => {
        const total = balances.find((b) => b.storeId === s.id);
        return { ...s, onHand: total?._sum.onHand ?? 0, units: total?._count._all ?? 0 };
      });
    });
  }
  async createStore(dto: WarehouseStoreCreateDto, actor: AuthUser) {
    this.staff(actor, true);
    const name = storeName(dto.name);
    return this.transaction(async (tx) => {
      if (await tx.warehouseStore.findUnique({ where: { name } }))
        throw new ConflictException('A store with this name already exists. Rename or reactivate that store.');
      return tx.warehouseStore.create({ data: { name } });
    });
  }
  async updateStore(id: number, dto: WarehouseStoreUpdateDto, actor: AuthUser) {
    this.staff(actor, true);
    const name = storeName(dto.name);
    if (typeof dto.isActive !== 'boolean' || !Number.isSafeInteger(dto.version) || dto.version < 0)
      throw new BadRequestException('Enter a valid store status and version.');
    return this.transaction(async (tx) => {
      await this.lockStores(tx, [id]);
      const duplicate = await tx.warehouseStore.findUnique({ where: { name } });
      if (duplicate && duplicate.id !== id)
        throw new ConflictException('A store with this name already exists.');
      if (!dto.isActive) {
        if (await tx.warehouseStoreStock.count({ where: { storeId: id, onHand: { gt: 0 } } }))
          throw new ConflictException('Transfer all parts out of this store before deactivating it.');
        if (await tx.materialStock.count({ where: { storeId: id, quantity: { gt: 0 } } }))
          throw new ConflictException('Transfer all materials out of this store before deactivating it.');
        if (await tx.warehouseCount.count({ where: { storeId: id, status: 'OPEN' } }))
          throw new ConflictException('Finish or cancel the physical count for this store before deactivating it.');
      }
      const changed = await tx.warehouseStore.updateMany({
        where: { id, version: dto.version },
        data: { name, isActive: dto.isActive, version: { increment: 1 } },
      });
      if (changed.count !== 1)
        throw new ConflictException('This store changed. Refresh before saving.');
      return tx.warehouseStore.findUniqueOrThrow({ where: { id } });
    });
  }
  async receive(dto: WarehouseReceiptDto, actor: AuthUser) {
    this.receivingStaff(actor);
    if (!Number.isSafeInteger(dto.storeId) || dto.storeId < 1)
      throw new BadRequestException('Choose a destination store.');
    if (!Array.isArray(dto.items) || !dto.items.length || dto.items.length > 500)
      throw new BadRequestException('Select between 1 and 500 units per receipt.');
    if (dto.items.some((item) => !item || typeof item !== 'object'))
      throw new BadRequestException('Select valid receipt units.');
    const items = dto.items.map(requestedParts).sort((a, b) => a.lineNumber.localeCompare(b.lineNumber));
    if (new Set(items.map((i) => i.lineNumber)).size !== items.length ||
        items.some((i) => !Number.isInteger(i.quantity) || i.quantity < 1 || i.quantity > 200 ||
          !Number.isSafeInteger(i.version) || i.version < 0))
      throw new BadRequestException('Choose each unit once and enter valid quantities and versions.');
    const requestHash = hash([actor.id, 'BATCH_RECEIVE', dto.storeId, items]);
    return this.transaction(async (tx) => {
      // El primer movimiento identifica el lote completo. Todo el lote se confirma
      // en una sola transacción; nunca queda un recibo parcialmente aplicado.
      const prior = await tx.warehouseMovement.findUnique({
        where: { requestKey: dto.requestKey }, include: movementInclude,
      });
      const summary = {
        units: items.length,
        parts: items.reduce((sum, i) => sum + i.quantity, 0),
        storeId: dto.storeId,
      };
      if (prior) {
        if (prior.requestHash !== requestHash)
          throw new ConflictException('This request identifier was already used for another operation.');
        return { ...summary, storeName: prior.toStore?.name ?? '', replayed: true };
      }
      await this.noCount(tx);
      await this.lockStores(tx, [dto.storeId], [dto.storeId]);
      const store = await tx.warehouseStore.findUniqueOrThrow({ where: { id: dto.storeId } });
      for (const [index, item] of items.entries()) {
        const stock = await this.load(tx, item);
        if (stock.version !== item.version)
          throw new ConflictException(`Unit I${item.lineNumber} changed. Refresh the selection before receiving. No parts were received by this request.`);
        assertWarehouseFulfillment(stock.unit.piece?.estim.order, 'RECEIVE', stock.lineNumber);
        if (stock.inTransit < item.quantity)
          throw new BadRequestException(`Unit I${item.lineNumber} does not have that many parts in transit. No parts were received by this request.`);
        await this.move(tx, stock, {
          type: 'RECEIVE', actorId: actor.id,
          requestKey: index === 0 ? dto.requestKey : hash([dto.requestKey, item.lineNumber]),
          requestHash, quantity: item.quantity, partQuantities: item.parts,
          transitDelta: -item.quantity, onHandDelta: item.quantity,
          toStoreId: dto.storeId,
        });
      }
      return { ...summary, storeName: store.name, replayed: false };
    }, 60000);
  }
  private async deliveryRunRecord(tx: Tx, id: number, lock = false, includeDeleted = false) {
    if (!Number.isSafeInteger(id) || id < 1) throw new BadRequestException('Choose a valid customer delivery.');
    if (lock) await tx.$queryRaw`SELECT id FROM warehouse_customer_delivery_runs WHERE id = ${id} FOR UPDATE`;
    const run = await tx.warehouseCustomerDeliveryRun.findUnique({ where: { id } });
    if (!run || (run.status === 'DELETED' && !includeDeleted)) throw new NotFoundException('Customer delivery not found.');
    return run;
  }

  private assertDeliveryRunActive(run: WarehouseCustomerDeliveryRun) {
    if (run.status !== 'ACTIVE') throw new ConflictException('This delivery is already closed.');
  }

  private canDeleteCustomerDeliveryRun(run: WarehouseCustomerDeliveryRun) {
    // Corrected scans remain in the audit trail when an empty preparation is soft-deleted.
    return run.status === 'ACTIVE' && run.deliveryId === null && deliveryRunAllocations(run).length === 0;
  }

  private async deliveryRunPo(tx: Tx, value: string): Promise<DeliveryRunOrder> {
    const poNumber = pickupPoNumber(value);
    const order = await tx.order.findUnique({ where: { poNumber }, select: poOrderSelect });
    const external = order ? null : await tx.factoryPo.findFirst({ where: { poNumber, orderId: null } });
    if (!order && !external) throw new NotFoundException(`PO ${poNumber} not found.`);
    const source: DeliveryRunOrder = external
      ? { key: `external:${external.id}`, source: 'EXTERNAL', orderId: null, externalPoId: external.id, orderNumber: '', poNumber: external.poNumber, poName: poDisplay(undefined, external).poName }
      : { key: `order:${order!.id}`, source: 'ORDER', orderId: order!.id, externalPoId: null, orderNumber: order!.number, poNumber: order!.poNumber!, poName: poDisplay(order!.estimate, undefined).poName };
    const count = await tx.warehouseStock.count({ where: { unit: this.deliveryRunPoWhere(source) } });
    if (!count) throw new BadRequestException(`PO ${poNumber} has no factory pieces. Import its factory JSON first.`);
    return source;
  }

  private deliveryRunPoWhere(source: DeliveryRunOrder): Prisma.FactoryUnitWhereInput {
    return source.externalPoId !== null ? { externalPoId: source.externalPoId } : { piece: { estim: { order: { id: source.orderId! } } } };
  }

  private async deliveryRunPoKey(tx: Tx, key: string): Promise<DeliveryRunOrder> {
    const [kind, value] = key.split(':'), id = Number(value);
    // These source IDs are MySQL signed INTs. Larger safe integers cannot exist.
    if (id > 2147483647) throw new NotFoundException('Selected PO not found. Refresh the available POs.');
    if (kind === 'order') {
      const order = await tx.order.findUnique({ where: { id }, select: poOrderSelect });
      if (!order?.poNumber) throw new NotFoundException('Selected PO not found. Refresh the available POs.');
      return { key, source: 'ORDER', orderId: id, externalPoId: null, orderNumber: order.number, poNumber: order.poNumber, poName: poDisplay(order.estimate, undefined).poName };
    }
    const external = await tx.factoryPo.findFirst({ where: { id, orderId: null } });
    if (!external) throw new NotFoundException('Selected External PO not found. Refresh the available POs.');
    return { key, source: 'EXTERNAL', orderId: null, externalPoId: id, orderNumber: '', poNumber: external.poNumber, poName: poDisplay(undefined, external).poName };
  }

  private async namedDelivery<T extends { items: unknown; orders?: unknown; pendingItems?: unknown; allocations?: unknown }>(tx: Tx, payload: T): Promise<T> {
    const fields = ['items', 'orders', 'pendingItems', 'allocations'] as const;
    const isRow = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
    const rows = fields.flatMap(field => Array.isArray(payload[field]) ? (payload[field] as unknown[]).filter(isRow) : []);
    const missing = rows.filter(row => typeof row.poName !== 'string');
    if (!missing.length) return payload;
    // Older signed receipts have no display name. Enrich the response only;
    // never rewrite their stored items, signature, or recorded quantities.
    const lines = [...new Set(missing.flatMap(row => typeof row.lineNumber === 'string' ? [row.lineNumber] : []))];
    const stocks = lines.length ? await tx.warehouseStock.findMany({
      where: { lineNumber: { in: lines } }, select: { lineNumber: true, ...poStockSelect },
    }) : [];
    const identities = stocks.map(stock => {
      const estimate = stock.unit.piece?.estim, external = stock.unit.externalPo;
      return {
        lineNumber: stock.lineNumber, source: external ? 'EXTERNAL' : 'ORDER',
        poNumber: external?.poNumber ?? estimate?.order?.poNumber ?? '',
        orderNumber: estimate?.order?.number ?? '', poName: poDisplay(estimate, external).poName,
      };
    });
    const sourceNames = new Map<string, string>();
    const sourceKey = (row: Record<string, unknown>) => `${row.source}:${row.poNumber}:${row.source === 'ORDER' ? row.orderNumber ?? '' : ''}`;
    const matchesSource = (row: Record<string, unknown>, identity: typeof identities[number]) =>
      row.source === identity.source && row.poNumber === identity.poNumber && identity.poNumber !== '' &&
      (row.source !== 'ORDER' || !row.orderNumber || row.orderNumber === identity.orderNumber);
    for (const row of missing) {
      const identity = identities.find(identity => identity.lineNumber === row.lineNumber && matchesSource(row, identity));
      if (identity) sourceNames.set(sourceKey(row), identity.poName);
    }
    for (const row of missing) {
      if (sourceNames.has(sourceKey(row)) || typeof row.key !== 'string' || typeof row.poNumber !== 'string') continue;
      const match = /^(order|external):([1-9]\d*)$/.exec(row.key);
      if (!match || Number(match[2]) > 2147483647 || row.source !== (match[1] === 'order' ? 'ORDER' : 'EXTERNAL')) continue;
      if (match[1] === 'order') {
        const order = await tx.order.findUnique({ where: { id: Number(match[2]) }, select: poOrderSelect });
        if (order?.poNumber === row.poNumber && (!row.orderNumber || row.orderNumber === order.number))
          sourceNames.set(sourceKey(row), poDisplay(order.estimate, undefined).poName);
      } else {
        const external = await tx.factoryPo.findFirst({ where: { id: Number(match[2]), orderId: null } });
        if (external?.poNumber === row.poNumber)
          sourceNames.set(sourceKey(row), poDisplay(undefined, external).poName);
      }
    }
    const named = (row: unknown) => {
      if (!isRow(row) || typeof row.poName === 'string') return row;
      const savedName = [row.customer, row.customerName, row.project, row.projectName].find(value => typeof value === 'string' && value.trim());
      return { ...row, poName: savedName ?? sourceNames.get(sourceKey(row)) ?? '' };
    };
    return { ...payload, ...Object.fromEntries(fields.filter(field => Array.isArray(payload[field])).map(field => [field, (payload[field] as unknown[]).map(named)])) };
  }

  private async deliveryRunView(tx: Tx, run: WarehouseCustomerDeliveryRun) {
    const receipt = run.deliveryId === null ? null : await tx.warehouseCustomerDelivery.findUnique({ where: { id: run.deliveryId } });
    if (run.status === 'CLOSED' && run.snapshot) {
      const snapshot = await this.namedDelivery(tx, run.snapshot as Record<string, any> & { items: any[] });
      return {
        ...snapshot, status: run.status, multiStore: run.multiStore, updatedAt: run.updatedAt, canDelete: false,
        availableStorages: [],
        orders: (snapshot.orders ?? []).map((order: Record<string, unknown>) => ({ ...order, canRemove: false })),
        allocations: snapshot.allocations ?? (snapshot.items ?? []).map((item: Record<string, unknown>) => ({ ...item, storeId: run.storeId, storeName: run.storeName })),
        closedAt: run.closedAt, deliveryId: run.deliveryId, delivery: receipt ? await this.namedDelivery(tx, presentCustomerDelivery(receipt)) : null,
      };
    }
    const sources = run.orders as DeliveryRunOrder[];
    const savedAllocations = deliveryRunAllocations(run), scanned = deliveryRunAggregates(savedAllocations);
    // Include every PO line, even when it is not yet collected or is in another store.
    const stocks = sources.length ? await tx.warehouseStock.findMany({
      where: { unit: { OR: sources.map(source => this.deliveryRunPoWhere(source)) } },
      include: stockInclude, orderBy: { lineNumber: 'asc' },
    }) : [];
    const items: ReturnType<typeof deliveryRunItem>[] = [];
    const allocations: Array<ReturnType<typeof deliveryRunItem> & { storeId: number | null; storeName: string }> = [];
    const pendingItems: ReturnType<typeof deliveryRunItem>[] = [];
    const availableStorages = new Map<number | null, { storeId: number | null; storeName: string }>();
    const orders = sources.map(source => ({ ...source, totalPieces: 0, totalParts: 0, pendingPieces: 0, pendingParts: 0, unknownPending: false }));
    for (const stock of stocks) {
      // Saved scans do not leave stock until the delivery closes. Show every
      // location that still physically holds parts of one of this run's POs.
      if (stock.onHand > 0) {
        for (const balance of stock.storeBalances) {
          if (balance.onHand > 0 && balance.store.isActive)
            availableStorages.set(balance.storeId, { storeId: balance.storeId, storeName: balance.store.name });
        }
        if (stock.unassigned > 0)
          availableStorages.set(null, { storeId: null, storeName: 'Unassigned' });
      }
      const source = pickupSource(stock), order = orders.find(order => order.key === source.key)!;
      order.poName = source.poName;
      const line = scanned.find(line => line.lineNumber === stock.lineNumber);
      if (line) {
        items.push(deliveryRunItem(stock, line.quantity, line.parts, false, line.origins));
        allocations.push(...line.origins.map(origin => ({ ...deliveryRunItem(stock, origin.quantity, origin.parts), storeId: origin.storeId, storeName: origin.storeName })));
        order.totalPieces++; order.totalParts += line.quantity;
      }
      const expected = parts(stock), remaining = expected == null ? 0 : Math.max(0, expected - stock.released - (line?.quantity ?? 0));
      if (remaining || expected == null) {
        const detail = tracking(stock);
        let pendingParts: PartQuantities = {};
        if (expected != null) {
          // Legacy releases may not identify their physical type. Preserve that uncertainty.
          if ((detail.released.UNKNOWN ?? 0) > 0 && detail.types.length > 1) pendingParts = { UNKNOWN: remaining };
          else for (const type of detail.types) {
            const released = (detail.released[type] ?? 0) + (detail.types.length === 1 ? detail.released.UNKNOWN ?? 0 : 0);
            const quantity = Math.max(0, (detail.expected[type] ?? 0) - released - (line?.parts[type] ?? 0));
            if (quantity) pendingParts[type] = quantity;
          }
        }
        pendingItems.push(deliveryRunItem(stock, remaining, pendingParts, expected == null));
        order.pendingPieces++; order.pendingParts += remaining; order.unknownPending ||= expected == null;
      }
    }
    if (items.length !== scanned.length) throw new ConflictException('A saved delivery piece no longer belongs to its PO. Contact an administrator.');
    const revision = hash([run.id, run.version, run.multiStore, sources, savedAllocations, stocks.map(stock => [stock.lineNumber, stock.version]), items, pendingItems]);
    return {
      id: run.id, status: run.status, source: 'WAREHOUSE' as const, multiStore: run.multiStore,
      canDelete: this.canDeleteCustomerDeliveryRun(run),
      storeId: run.storeId, storeName: run.multiStore ? 'Multiple locations' : run.storeName,
      createdById: run.createdById, createdBy: run.createdByName, createdAt: run.createdAt,
      updatedAt: run.updatedAt, closedAt: run.closedAt, revision,
      orders: orders.map(order => ({ ...order, canRemove: run.status === 'ACTIVE' && order.totalParts === 0 })),
      availableStorages: [...availableStorages.values()].sort((a, b) =>
        Number(a.storeId === null) - Number(b.storeId === null) || a.storeName.localeCompare(b.storeName) || (a.storeId ?? 0) - (b.storeId ?? 0)),
      items, allocations, pendingItems,
      totalPieces: items.length, totalParts: scanned.reduce((sum, line) => sum + line.quantity, 0),
      pendingPieces: pendingItems.length, pendingParts: pendingItems.reduce((sum, item) => sum + item.quantity, 0),
      hasPending: pendingItems.length > 0, deliveryId: run.deliveryId,
      delivery: receipt ? await this.namedDelivery(tx, presentCustomerDelivery(receipt)) : null,
    };
  }

  async customerDeliveryRuns(query: Query, actor: AuthUser) {
    this.factoryPickupStaff(actor);
    const p = paging(query);
    if (query.status && !['ACTIVE', 'CLOSED'].includes(query.status)) throw new BadRequestException('Choose a valid delivery status.');
    const storeId = query.storeId === 'unassigned' ? null : query.storeId === undefined ? undefined : Number(query.storeId);
    if (storeId !== null && storeId !== undefined && (!Number.isSafeInteger(storeId) || storeId < 1)) throw new BadRequestException('Choose a valid store.');
    return this.prisma.$transaction(async tx => {
      const where = { status: query.status ?? { in: ['ACTIVE', 'CLOSED'] }, ...(storeId === undefined ? {} : { storeId }) };
      const runs = await tx.warehouseCustomerDeliveryRun.findMany({ where, orderBy: { id: 'desc' }, skip: (p.page - 1) * Math.min(p.take, 50), take: Math.min(p.take, 50) });
      const items = [] as Awaited<ReturnType<WarehouseService['deliveryRunView']>>[];
      for (const run of runs) items.push(await this.deliveryRunView(tx, run));
      return { items, total: await tx.warehouseCustomerDeliveryRun.count({ where }), page: p.page, pageSize: Math.min(p.take, 50) };
    }, { timeout: 60000 });
  }

  async customerDeliveryRun(id: number, actor: AuthUser) {
    this.factoryPickupStaff(actor);
    return this.prisma.$transaction(async tx => this.deliveryRunView(tx, await this.deliveryRunRecord(tx, id)), { timeout: 60000 });
  }

  async deleteCustomerDeliveryRun(id: number, actor: AuthUser) {
    this.factoryPickupStaff(actor);
    return this.transaction(async tx => {
      const run = await this.deliveryRunRecord(tx, id, true, true);
      if (run.status === 'DELETED') return { id, deleted: true as const };
      this.assertDeliveryRunActive(run);
      if (!this.canDeleteCustomerDeliveryRun(run)) throw new ConflictException({
        code: 'DELIVERY_HAS_SCANS', message: 'Only active deliveries with no saved parts and no signed receipt can be deleted.',
      });
      // Preserve the create request and audit trail so an old retry cannot recreate it.
      await tx.warehouseCustomerDeliveryRun.update({ where: { id }, data: { status: 'DELETED', version: { increment: 1 } } });
      await tx.warehouseCustomerDeliveryRunEvent.create({ data: {
        runId: id, requestKey: `delivery-run-delete:${id}`, requestHash: hash([actor.id, id, 'DELETE']),
        action: 'DELETE', actorId: actor.id, details: { orders: run.orders },
      } });
      return { id, deleted: true as const };
    }, 60000);
  }

  async customerDeliveryRunPoOptions(id: number, query: Query, actor: AuthUser) {
    this.factoryPickupStaff(actor);
    const run = await this.deliveryRunRecord(this.prisma, id); this.assertDeliveryRunActive(run);
    // This dedicated delivery endpoint exposes only stocked PO options. The
    // technician's general inventory endpoint retains its explicit-store scope.
    const result = await this.readInventoryByPo({
      search: query.search, page: query.page, pageSize: query.pageSize,
      view: 'on_hand', storeId: 'all', completePo: 'true',
    });
    return actor.role.name === 'technician' ? { ...result, items: result.items.map(group => ({
      ...group, units: group.units.map(unit => this.technicianWarehouseStock(unit)),
    })) } : result;
  }

  async recordManualCustomerDeliveryRun(dto: CustomerDeliveryRunManualDto, actor: AuthUser) {
    this.factoryPickupStaff(actor); deliveryRunKey(dto.requestKey);
    if (!isCustomerDeliveryPoKey(dto.poKey)) throw new BadRequestException('Choose a valid warehouse PO key.');
    if (dto.runId !== undefined && (!Number.isSafeInteger(dto.runId) || dto.runId < 1 || dto.runId > 2147483647))
      throw new BadRequestException('Choose a valid delivery.');
    const explicitStore = dto.storeId !== undefined;
    if (explicitStore && !validDeliveryStore(dto.storeId)) throw new BadRequestException('Choose a valid source store.');
    const requestHash = hash([actor.id, 'DELIVERY_RUN_MANUAL', dto.poKey, dto.runId ?? null,
      explicitStore ? { storeId: dto.storeId } : 'ALL']);
    return this.transaction(async tx => {
      let run = dto.runId === undefined ? null : await this.deliveryRunRecord(tx, dto.runId, true);
      const prior = await tx.warehouseCustomerDeliveryRunEvent.findUnique({ where: { requestKey: dto.requestKey } });
      if (prior) {
        if (prior.requestHash !== requestHash || (run && prior.runId !== run.id))
          throw new ConflictException('This request identifier was already used for another operation.');
        return this.deliveryRunView(tx, run ?? await this.deliveryRunRecord(tx, prior.runId, true));
      }
      if (await tx.warehouseCustomerDeliveryRun.findUnique({ where: { requestKey: dto.requestKey } }))
        throw new ConflictException('This request identifier was already used for another operation.');
      if (run) this.assertDeliveryRunActive(run);
      await this.noCount(tx);
      const source = await this.deliveryRunPoKey(tx, dto.poKey);
      const sources = run ? [...run.orders as DeliveryRunOrder[]] : [];
      if (!sources.some(order => order.key === source.key)) sources.push(source);
      if (sources.length > 50) throw new BadRequestException('A delivery can include at most 50 POs.');
      const matching = await tx.warehouseStock.findMany({ where: {
        unit: this.deliveryRunPoWhere(source), onHand: { gt: 0 },
        ...(explicitStore ? dto.storeId === null ? { unassigned: { gt: 0 } }
          : { storeBalances: { some: { storeId: dto.storeId!, onHand: { gt: 0 } } } } : {}),
      }, select: { lineNumber: true, storeBalances: { where: { onHand: { gt: 0 } }, select: { storeId: true } } },
        orderBy: { lineNumber: 'asc' } });
      if (!matching.length) throw new ConflictException('This PO has no available parts at the selected warehouse location. Refresh the inventory.');
      const allocations = run ? deliveryRunAllocations(run) : [];
      const savedStocks = allocations.length ? await tx.warehouseStock.findMany({ where: {
        unit: this.deliveryRunPoWhere(source), lineNumber: { in: allocations.map(line => line.lineNumber) },
      }, select: { lineNumber: true, storeBalances: { where: { onHand: { gt: 0 } }, select: { storeId: true } } } }) : [];
      const selectedStocks = [...new Map([...matching, ...savedStocks].map(stock => [stock.lineNumber, stock])).values()]
        .sort((a, b) => a.lineNumber.localeCompare(b.lineNumber));
      if (new Set([...allocations.map(line => line.lineNumber), ...matching.map(line => line.lineNumber)]).size > 500)
        throw new BadRequestException('A delivery can include at most 500 pieces.');
      await this.lockStores(tx, [
        ...(explicitStore && dto.storeId !== null ? [dto.storeId!] : []),
        ...selectedStocks.flatMap(stock => stock.storeBalances.map(balance => balance.storeId)),
      ]);
      const additions: DeliveryRunAllocation[] = [];
      for (const entry of selectedStocks) {
        const stock = await this.load(tx, entry.lineNumber);
        if (pickupSource(stock).key !== dto.poKey) throw new ConflictException('This piece no longer belongs to the selected PO. Refresh the inventory.');
        const existing = allocations.filter(line => line.lineNumber === stock.lineNumber);
        const remaining = validateDeliveryAllocations(stock, existing);
        const detail = tracking(remaining);
        const origins = explicitStore ? [dto.storeId!] : [null, ...stock.storeBalances.map(balance => balance.storeId)];
        for (const storeId of origins) {
          const quantity = storeQuantity(remaining, storeId);
          if (!quantity) continue;
          const selectedParts: PartQuantities = { ...locationParts(remaining, storeId) };
          if (selectedParts.UNKNOWN) {
            if (detail.types.length !== 1) throw new ConflictException({ code: 'DELIVERY_MANUAL_TYPES_REQUIRED',
              message: `Piece ${stock.lineNumber} has unclassified physical parts. Record its part types before delivering this PO manually.` });
            selectedParts[detail.types[0]] = (selectedParts[detail.types[0]] ?? 0) + selectedParts.UNKNOWN;
            delete selectedParts.UNKNOWN;
          }
          const partsToAdd = resolvePartQuantities(quantity, locationParts(remaining, storeId), detail.types, undefined, selectedParts);
          const allocation = { lineNumber: stock.lineNumber, storeId,
            storeName: storeId === null ? 'Unassigned' : stock.storeBalances.find(balance => balance.storeId === storeId)!.store.name,
            quantity, parts: partsToAdd };
          const saved = allocations.find(line => line.lineNumber === stock.lineNumber && line.storeId === storeId);
          if (saved) { saved.quantity += quantity; addParts(saved.parts, partsToAdd); }
          else allocations.push(allocation);
          additions.push(allocation);
        }
        validateDeliveryAllocations(stock, allocations.filter(line => line.lineNumber === stock.lineNumber));
      }
      if (allocations.length > 2000) throw new BadRequestException('A delivery can include at most 2000 piece locations.');
      if (!run) {
        const creator = await tx.user.findUniqueOrThrow({ where: { id: actor.id }, select: actorSelect });
        run = await tx.warehouseCustomerDeliveryRun.create({ data: {
          requestKey: dto.requestKey, requestHash, storeId: null, storeName: 'Multiple locations', multiStore: true,
          orders: sources, items: allocations, createdById: actor.id, createdByName: name(creator),
        } });
      } else if (additions.length || sources.length !== (run.orders as DeliveryRunOrder[]).length || !run.multiStore) {
        run = await tx.warehouseCustomerDeliveryRun.update({ where: { id: run.id }, data: {
          orders: sources, items: allocations, multiStore: true, version: { increment: 1 },
        } });
      }
      // A manual selection records physical parts, so preserve its history even if corrected to zero later.
      await tx.warehouseCustomerDeliveryRunEvent.create({ data: {
        runId: run.id, requestKey: dto.requestKey, requestHash, action: 'MANUAL', actorId: actor.id,
        details: { poKey: dto.poKey, scope: explicitStore ? { storeId: dto.storeId } : 'ALL', allocations: additions },
      } });
      return this.deliveryRunView(tx, run);
    }, 60000);
  }

  async startCustomerDeliveryRun(dto: CustomerDeliveryRunCreateDto, actor: AuthUser) {
    this.factoryPickupStaff(actor); deliveryRunKey(dto.requestKey);
    let poKeys: string[] | undefined;
    if (dto.poKeys !== undefined) {
      if (dto.storeId !== undefined) throw new BadRequestException('Choose the source storage location when scanning, not when adding POs.');
      if (!Array.isArray(dto.poKeys) || !dto.poKeys.length || dto.poKeys.length > 50) throw new BadRequestException('Choose between 1 and 50 POs.');
      if (!dto.poKeys.every(isCustomerDeliveryPoKey)) throw new BadRequestException('Choose valid warehouse PO keys.');
      poKeys = [...new Set(dto.poKeys)].sort();
    }
    const multiStore = dto.storeId === undefined, storeId = dto.storeId ?? null;
    if (!multiStore && !validDeliveryStore(dto.storeId)) throw new BadRequestException('Choose a valid source store.');
    // Preserve earlier request hashes exactly so an uncertain create remains recoverable.
    const requestHash = hash(poKeys ? [actor.id, 'DELIVERY_RUN_CREATE_MULTI', poKeys]
      : multiStore ? [actor.id, 'DELIVERY_RUN_CREATE_MULTI'] : [actor.id, 'DELIVERY_RUN_CREATE', storeId]);
    return this.transaction(async tx => {
      const prior = await tx.warehouseCustomerDeliveryRun.findUnique({ where: { requestKey: dto.requestKey } });
      if (prior) {
        if (prior.requestHash !== requestHash) throw new ConflictException('This request identifier was already used for another operation.');
        const existing = await this.deliveryRunRecord(tx, prior.id, true, true);
        if (existing.status === 'DELETED') throw new ConflictException({ code: 'DELIVERY_DELETED', message: 'This delivery was deleted. Create a new delivery to continue.' });
        return this.deliveryRunView(tx, existing);
      }
      const sources: DeliveryRunOrder[] = [];
      for (const key of poKeys ?? []) {
        const source = await this.deliveryRunPoKey(tx, key);
        const available = await tx.warehouseStock.count({ where: {
          unit: this.deliveryRunPoWhere(source), onHand: { gt: 0 },
        } });
        if (!available) throw new ConflictException(`PO ${source.poNumber} has no available parts in the warehouse. Refresh the available POs.`);
        sources.push(source);
      }
      if (storeId !== null) await this.lockStores(tx, [storeId], [storeId]);
      const store = storeId === null ? null : await tx.warehouseStore.findUniqueOrThrow({ where: { id: storeId } });
      const creator = await tx.user.findUniqueOrThrow({ where: { id: actor.id }, select: actorSelect });
      const run = await tx.warehouseCustomerDeliveryRun.create({ data: {
        requestKey: dto.requestKey, requestHash, storeId, multiStore, storeName: multiStore ? 'Multiple locations' : store?.name ?? 'Unassigned',
        orders: sources, items: [], createdById: actor.id, createdByName: name(creator),
      } });
      return this.deliveryRunView(tx, run);
    });
  }

  async addCustomerDeliveryRunPos(id: number, dto: CustomerDeliveryRunPosDto, actor: AuthUser) {
    this.factoryPickupStaff(actor);
    if (dto.requestKey !== undefined) deliveryRunKey(dto.requestKey);
    const byKey = dto.poKeys !== undefined;
    if (byKey === (dto.poNumbers !== undefined)) throw new BadRequestException('Choose either PO keys or PO numbers, not both.');
    const requested = byKey ? dto.poKeys : dto.poNumbers;
    if (!Array.isArray(requested) || !requested.length || requested.length > 50) throw new BadRequestException('Choose between 1 and 50 POs.');
    const choices = [...new Set(requested.map(value => {
      if (!byKey) return pickupPoNumber(value);
      if (!isCustomerDeliveryPoKey(value)) throw new BadRequestException('Choose valid warehouse PO keys.');
      return value;
    }))].sort();
    const requestHash = hash([actor.id, id, 'ADD_PO', byKey ? 'KEYS' : 'NUMBERS', choices]);
    return this.transaction(async tx => {
      const run = await this.deliveryRunRecord(tx, id, true);
      if (dto.requestKey !== undefined) {
        const prior = await tx.warehouseCustomerDeliveryRunEvent.findUnique({ where: { requestKey: dto.requestKey } });
        if (prior) {
          if (prior.requestHash !== requestHash || prior.runId !== id) throw new ConflictException('This request identifier was already used for another operation.');
          return this.deliveryRunView(tx, run);
        }
      }
      this.assertDeliveryRunActive(run);
      const sources = [...run.orders as DeliveryRunOrder[]];
      for (const choice of choices) {
        if (byKey && sources.some(existing => existing.key === choice)) continue;
        const source = byKey ? await this.deliveryRunPoKey(tx, choice) : await this.deliveryRunPo(tx, choice);
        if (sources.some(existing => existing.key === source.key)) continue;
        if (byKey) {
          const available = await tx.warehouseStock.count({ where: {
            unit: this.deliveryRunPoWhere(source), onHand: { gt: 0 },
          } });
          if (!available) throw new ConflictException(`PO ${source.poNumber} has no available parts in the warehouse. Refresh the available POs.`);
        }
        sources.push(source);
      }
      if (sources.length > 50) throw new BadRequestException('A delivery can include at most 50 POs.');
      const unchanged = sources.length === (run.orders as DeliveryRunOrder[]).length && (!byKey || run.multiStore);
      const next = unchanged ? run : await tx.warehouseCustomerDeliveryRun.update({ where: { id }, data: {
        orders: sources, ...(byKey ? { multiStore: true, items: deliveryRunAllocations(run) } : {}), version: { increment: 1 },
      } });
      if (dto.requestKey !== undefined) {
        // Record no-ops too: a retry after a later removal must not restore that PO.
        await tx.warehouseCustomerDeliveryRunEvent.create({ data: {
          runId: id, requestKey: dto.requestKey, requestHash, action: 'ADD_PO', actorId: actor.id,
          details: { ...(byKey ? { poKeys: choices } : { poNumbers: choices }),
            addedPoKeys: sources.filter(source => !(run.orders as DeliveryRunOrder[]).some(prior => prior.key === source.key)).map(source => source.key) },
        } });
      }
      return this.deliveryRunView(tx, next);
    }, 60000);
  }

  async removeCustomerDeliveryRunPo(id: number, dto: CustomerDeliveryRunRemovePoDto, actor: AuthUser) {
    this.factoryPickupStaff(actor); deliveryRunKey(dto.requestKey);
    if (!isCustomerDeliveryPoKey(dto.poKey)) throw new BadRequestException('Choose a valid warehouse PO key.');
    const requestHash = hash([actor.id, id, 'REMOVE_PO', dto.poKey]);
    return this.transaction(async tx => {
      const run = await this.deliveryRunRecord(tx, id, true);
      const prior = await tx.warehouseCustomerDeliveryRunEvent.findUnique({ where: { requestKey: dto.requestKey } });
      if (prior) {
        if (prior.requestHash !== requestHash || prior.runId !== id) throw new ConflictException('This request identifier was already used for another operation.');
        return this.deliveryRunView(tx, run);
      }
      this.assertDeliveryRunActive(run);
      const sources = run.orders as DeliveryRunOrder[];
      const source = sources.find(order => order.key === dto.poKey);
      const lineNumbers = [...new Set(deliveryRunAllocations(run).map(line => line.lineNumber))];
      if (source && lineNumbers.length) {
        const stocks = await tx.warehouseStock.findMany({
          where: { lineNumber: { in: lineNumbers } }, include: stockInclude,
        });
        if (stocks.length !== lineNumbers.length || stocks.some(stock => !sources.some(order => order.key === pickupSource(stock).key)))
          throw new ConflictException('A saved delivery piece no longer belongs to its PO. Contact an administrator.');
        if (stocks.some(stock => pickupSource(stock).key === dto.poKey)) throw new ConflictException({
          code: 'DELIVERY_PO_HAS_SCANS', message: `PO ${source.poNumber} has scanned parts in this delivery. Correct those scans before removing the PO.`,
        });
      }
      const next = source ? await tx.warehouseCustomerDeliveryRun.update({ where: { id }, data: {
        orders: sources.filter(order => order.key !== dto.poKey), version: { increment: 1 },
      } }) : run;
      // Record even an absent-PO request: retrying it after a later add must not remove that new addition.
      await tx.warehouseCustomerDeliveryRunEvent.create({ data: {
        runId: id, requestKey: dto.requestKey, requestHash, action: 'REMOVE_PO', actorId: actor.id,
        details: { poKey: dto.poKey, poNumber: source?.poNumber ?? null, removed: Boolean(source) },
      } });
      return this.deliveryRunView(tx, next);
    }, 60000);
  }

  async scanCustomerDeliveryRun(id: number, dto: CustomerDeliveryRunScanDto, actor: AuthUser) {
    return this.changeCustomerDeliveryRunPart(id, dto, actor, false);
  }

  async removeCustomerDeliveryRunPart(id: number, dto: CustomerDeliveryRunScanDto, actor: AuthUser) {
    return this.changeCustomerDeliveryRunPart(id, dto, actor, true);
  }

  private async changeCustomerDeliveryRunPart(id: number, dto: CustomerDeliveryRunScanDto, actor: AuthUser, remove: boolean) {
    this.factoryPickupStaff(actor); deliveryRunKey(dto.requestKey);
    const parsed = requestedPartType(dto.barcode, dto.partType);
    const action = remove ? 'REMOVE' : 'SCAN';
    const explicitStore = dto.storeId !== undefined;
    if (explicitStore && !validDeliveryStore(dto.storeId)) throw new BadRequestException('Choose a valid source store.');
    // addPo is permission to include a missing PO, not the identity of a physical reading.
    // Keep the old hash when source was omitted so an uncertain legacy reading
    // remains recoverable even after another user upgrades or closes the run.
    const requestHash = hash([actor.id, id, action, parsed.lineNumber, parsed.hashPartType ?? null,
      ...(explicitStore ? [{ storeId: dto.storeId }] : [])]);
    return this.transaction(async tx => {
      const run = await this.deliveryRunRecord(tx, id, true);
      const prior = await tx.warehouseCustomerDeliveryRunEvent.findUnique({ where: { requestKey: dto.requestKey } });
      if (prior) {
        if (prior.requestHash !== requestHash || prior.runId !== id) throw new ConflictException('This request identifier was already used for another operation.');
        return this.deliveryRunView(tx, run);
      }
      this.assertDeliveryRunActive(run);
      if (run.multiStore && !explicitStore) throw new BadRequestException({ code: 'DELIVERY_STORE_REQUIRED', message: 'Choose the source storage location before scanning or correcting a part.' });
      const storeId = explicitStore ? dto.storeId! : run.storeId;
      if (storeId !== null) await this.lockStores(tx, [storeId]);
      const sourceStore = storeId === null ? null : await tx.warehouseStore.findUniqueOrThrow({ where: { id: storeId } });
      const sourceStoreName = sourceStore?.name ?? 'Unassigned';
      const stock = await this.load(tx, parsed), source = pickupSource(stock);
      const detail = tracking(stock);
      const selectedParts = resolvePartQuantities(1, null, detail.types, parsed.partType);
      const type = Object.keys(selectedParts)[0] as PartType;
      const sources = [...run.orders as DeliveryRunOrder[]];
      const lines = deliveryRunAllocations(run);
      let line = lines.find(line => line.lineNumber === stock.lineNumber && line.storeId === storeId);
      if (remove) {
        if (!line || !(line.parts[type] ?? 0)) throw new BadRequestException('This physical part has not been scanned from that location into this delivery.');
        line.quantity--; line.parts[type] = line.parts[type]! - 1;
        if (!line.parts[type]) delete line.parts[type];
        if (!line.quantity) lines.splice(lines.indexOf(line), 1);
      } else {
        await this.noCount(tx);
        if (!line) {
          if (!lines.some(saved => saved.lineNumber === stock.lineNumber) && new Set(lines.map(saved => saved.lineNumber)).size >= 500)
            throw new BadRequestException('A delivery can include at most 500 pieces.');
          line = { lineNumber: stock.lineNumber, storeId, storeName: sourceStoreName, quantity: 0, parts: {} }; lines.push(line);
        }
        line.quantity++; addParts(line.parts, selectedParts);
        validateDeliveryAllocations(stock, lines.filter(saved => saved.lineNumber === stock.lineNumber));
      }
      if (!sources.some(order => order.key === source.key)) {
        if (remove) throw new BadRequestException('This piece has not been scanned into this delivery.');
        if (dto.addPo !== true) throw new ConflictException({ code: 'DELIVERY_PO_NOT_INCLUDED', message: `PO ${source.poNumber} is not included in this delivery. Include this PO and record the scanned part?`, poNumber: source.poNumber, poName: source.poName });
        if (sources.length >= 50) throw new BadRequestException('A delivery can include at most 50 POs.');
        sources.push(source);
      }
      const next = await tx.warehouseCustomerDeliveryRun.update({ where: { id }, data: {
        orders: sources, items: lines, multiStore: run.multiStore || explicitStore, version: { increment: 1 },
      } });
      await tx.warehouseCustomerDeliveryRunEvent.create({ data: {
        runId: id, requestKey: dto.requestKey, requestHash, action, actorId: actor.id,
        details: { lineNumber: stock.lineNumber, partType: type, storeId, storeName: sourceStoreName,
          addedPo: !((run.orders as DeliveryRunOrder[]).some(order => order.key === source.key)) },
      } });
      return this.deliveryRunView(tx, next);
    }, 60000);
  }

  async closeCustomerDeliveryRun(id: number, dto: CustomerDeliveryRunCloseDto, actor: AuthUser) {
    this.factoryPickupStaff(actor); deliveryRunKey(dto.requestKey);
    const cleanName = (value: unknown) => {
      const clean = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
      if (!clean || clean.length > 100 || /[\u0000-\u001f\u007f]/.test(clean)) throw new BadRequestException('Enter the recipient first and last name (1–100 characters each).');
      return clean;
    };
    const firstName = cleanName(dto.firstName), lastName = cleanName(dto.lastName);
    const signatureStrokes = customerDeliverySignature(dto.signatureStrokes);
    const requestHash = hash([actor.id, id, 'DELIVERY_RUN_CLOSE', dto.revision, firstName, lastName, signatureStrokes, dto.acceptPartial === true]);
    return this.transaction(async tx => {
      const run = await this.deliveryRunRecord(tx, id, true);
      const prior = await tx.warehouseCustomerDeliveryRunEvent.findUnique({ where: { requestKey: dto.requestKey } });
      if (prior) {
        if (prior.requestHash !== requestHash || prior.runId !== id) throw new ConflictException('This request identifier was already used for another operation.');
        return this.deliveryRunView(tx, run);
      }
      this.assertDeliveryRunActive(run);
      const lines = deliveryRunAllocations(run).sort((a, b) => a.lineNumber.localeCompare(b.lineNumber) || (a.storeId ?? 0) - (b.storeId ?? 0));
      if (!lines.length) throw new BadRequestException('Scan at least one physical part before closing this delivery.');
      await this.noCount(tx);
      await this.lockStores(tx, lines.flatMap(line => line.storeId === null ? [] : [line.storeId]));
      const selected: Stock[] = [];
      for (const lineNumber of [...new Set(lines.map(line => line.lineNumber))]) {
        const stock = await this.load(tx, lineNumber);
        try { validateDeliveryAllocations(stock, lines.filter(line => line.lineNumber === lineNumber)); }
        catch (error) {
          if (error instanceof BadRequestException) throw new ConflictException('Scanned parts are no longer available at their saved locations. Review and correct the delivery before signing again.');
          throw error;
        }
        selected.push(stock);
      }
      const view = await this.deliveryRunView(tx, run);
      if (typeof dto.revision !== 'string' || dto.revision !== view.revision) throw new ConflictException({ code: 'DELIVERY_REVIEW_CHANGED', message: 'This delivery or its pending parts changed. Review the updated summary and collect the signature again.' });
      if (view.hasPending && dto.acceptPartial !== true) throw new ConflictException({ code: 'DELIVERY_INCOMPLETE', message: 'Some POs still have pending pieces or parts. Review the pending summary and confirm this partial delivery.' });
      const estimates = [...new Set(selected.flatMap(stock => stock.unit.piece ? [stock.unit.piece.idEst] : []))].sort((a, b) => a - b);
      for (const estimateId of estimates) await assertWarehouseRelease(tx, estimateId, 'CUSTOMER_DELIVERY');
      if (await tx.warehouseCustomerDelivery.findUnique({ where: { requestKey: dto.requestKey } }) || await tx.warehouseMovement.findUnique({ where: { requestKey: dto.requestKey } })) throw new ConflictException('This request identifier was already used for another operation.');
      const recordedBy = await tx.user.findUniqueOrThrow({ where: { id: actor.id }, select: actorSelect });
      const origins = new Map(lines.map(line => [line.storeId, line.storeName]));
      const receiptStore = origins.size === 1 ? { storeId: lines[0].storeId, storeName: lines[0].storeName } : { storeId: null, storeName: 'Multiple locations' };
      const delivery = await tx.warehouseCustomerDelivery.create({ data: {
        requestKey: dto.requestKey, requestHash, source: 'WAREHOUSE', ...receiptStore,
        firstName, lastName, signatureStrokes, items: view.items, pendingItems: view.pendingItems, orders: view.orders,
        totalPieces: view.totalPieces, totalParts: view.totalParts, actorId: actor.id, actorName: name(recordedBy),
      } });
      // Reload after every allocation: one physical piece can have several source
      // locations, and each move must use the updated global and typed balances.
      for (const [index, line] of lines.entries()) await this.move(tx, await this.load(tx, line.lineNumber), {
        type: 'RELEASE', actorId: actor.id, requestHash,
        requestKey: index === 0 ? dto.requestKey : hash([dto.requestKey, line.lineNumber, ...(run.multiStore ? [line.storeId] : [])]),
        customerDeliveryId: delivery.id, quantity: line.quantity, partQuantities: line.parts,
        onHandDelta: -line.quantity, releasedDelta: line.quantity, fromStoreId: line.storeId,
      });
      const next = await tx.warehouseCustomerDeliveryRun.update({ where: { id }, data: {
        status: 'CLOSED', deliveryId: delivery.id, closedAt: new Date(), version: { increment: 1 },
        snapshot: JSON.parse(JSON.stringify(view)) as Prisma.InputJsonValue,
      } });
      await tx.warehouseCustomerDeliveryRunEvent.create({ data: { runId: id, requestKey: dto.requestKey, requestHash, action: 'CLOSE', actorId: actor.id, details: { deliveryId: delivery.id, revision: dto.revision } } });
      return this.deliveryRunView(tx, next);
    }, 60000);
  }

  async customerDelivery(id: number, actor: AuthUser) {
    this.staff(actor);
    if (!Number.isSafeInteger(id) || id < 1)
      throw new BadRequestException('Choose a valid customer delivery.');
    const delivery = await this.prisma.warehouseCustomerDelivery.findUnique({ where: { id } });
    if (!delivery) throw new NotFoundException('Customer delivery not found.');
    return this.namedDelivery(this.prisma, presentCustomerDelivery(delivery));
  }

  async technicianCustomerDelivery(id: number, actor: AuthUser) {
    this.technician(actor);
    if (!Number.isSafeInteger(id) || id < 1)
      throw new BadRequestException('Choose a valid customer delivery.');
    const delivery = await this.prisma.warehouseCustomerDelivery.findFirst({
      where: { id, actorId: actor.id },
    });
    if (!delivery) throw new NotFoundException('Customer delivery not found.');
    return this.namedDelivery(this.prisma, presentCustomerDelivery(delivery));
  }

  async technicianDeliverToCustomer(dto: WarehouseCustomerDeliveryDto, actor: AuthUser) {
    this.technician(actor);
    return this.recordCustomerDelivery(dto, actor, true);
  }

  async deliverToCustomer(dto: WarehouseCustomerDeliveryDto, actor: AuthUser) {
    this.staff(actor);
    return this.recordCustomerDelivery(dto, actor, false);
  }

  private async recordCustomerDelivery(dto: WarehouseCustomerDeliveryDto, actor: AuthUser, technician: boolean) {
    if (!['TRANSIT', 'WAREHOUSE'].includes(dto.source))
      throw new BadRequestException('Choose the delivery source.');
    if (dto.pickupRunId !== undefined) {
      this.factoryPickupStaff(actor);
      if (dto.source !== 'TRANSIT' || !Number.isSafeInteger(dto.pickupRunId) || dto.pickupRunId < 1)
        throw new BadRequestException('Choose a valid factory pickup for this direct delivery.');
    }
    if (typeof dto.requestKey !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(dto.requestKey))
      throw new BadRequestException('A valid request identifier is required.');
    if (dto.source === 'TRANSIT' && dto.storeId != null)
      throw new BadRequestException('A direct factory delivery does not use a warehouse store.');
    if (dto.source === 'WAREHOUSE' && (dto.storeId === undefined ||
        (dto.storeId !== null && (!Number.isSafeInteger(dto.storeId) || dto.storeId < 1))))
      throw new BadRequestException('Choose the source store, or explicitly select Unassigned.');
    const recipientName = (value: unknown, field: string) => {
      const clean = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
      if (!clean || clean.length > 100 || /[\u0000-\u001f\u007f]/.test(clean))
        throw new BadRequestException(`Enter the recipient ${field} (1–100 characters).`);
      return clean;
    };
    const firstName = recipientName(dto.firstName, 'first name');
    const lastName = recipientName(dto.lastName, 'last name');
    const signatureStrokes = customerDeliverySignature(dto.signatureStrokes);
    if (!Array.isArray(dto.items) || !dto.items.length || dto.items.length > 500 ||
        dto.items.some((item) => !item || typeof item !== 'object'))
      throw new BadRequestException('Select between 1 and 500 units per customer delivery.');
    const items = dto.items.map(requestedParts).sort((a, b) => a.lineNumber.localeCompare(b.lineNumber));
    if (new Set(items.map((item) => item.lineNumber)).size !== items.length ||
        items.some((item) => !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 200 ||
          !Number.isSafeInteger(item.version) || item.version < 0))
      throw new BadRequestException('Choose each unit once and enter valid quantities and versions.');
    const storeId = dto.storeId ?? null;
    const requestHash = hash([actor.id, 'CUSTOMER_DELIVERY', dto.source, storeId, firstName, lastName, signatureStrokes, items,
      ...(dto.pickupRunId === undefined ? [] : [{ pickupRunId: dto.pickupRunId }])]);
    return this.transaction(async (tx) => {
      const prior = await tx.warehouseCustomerDelivery.findUnique({ where: { requestKey: dto.requestKey } });
      if (prior) {
        if (prior.requestHash !== requestHash)
          throw new ConflictException('This request identifier was already used for another operation.');
        return { ...await this.namedDelivery(tx, presentCustomerDelivery(prior)), replayed: true };
      }
      if (await tx.warehouseMovement.findUnique({ where: { requestKey: dto.requestKey } }))
        throw new ConflictException('This request identifier was already used for another operation.');
      if (dto.pickupRunId !== undefined) await this.lockPickupRun(tx, dto.pickupRunId, actor, false);
      await this.noCount(tx);
      if (storeId !== null) await this.lockStores(tx, [storeId]);
      const store = storeId !== null ? await tx.warehouseStore.findUniqueOrThrow({ where: { id: storeId } }) : null;
      const eligible = (technician && dto.source === 'TRANSIT') || dto.pickupRunId !== undefined
        ? await this.pickupTransitLots(tx, actor, items.map((item) => item.lineNumber), dto.pickupRunId) : null;
      const selected: Array<{ stock: Stock; quantity: number; parts: PartQuantities;
        allocations?: Array<{ pickupRunId: number; quantity: number; parts: Record<PartType, number>; sourceParts: Record<PartType, number> }> }> = [];
      for (const item of items) {
        const lots = eligible?.get(item.lineNumber) ?? [];
        if (eligible && lots.reduce((sum, lot) => sum + lot.quantity, 0) < item.quantity)
          throw new ForbiddenException(dto.pickupRunId === undefined
            ? 'These parts are not available from your assigned factory pickups. Refresh and review the delivery.'
            : 'These parts are not available from this factory pickup. Refresh and review the delivery.');
        const stock = await this.load(tx, item);
        if (stock.version !== item.version)
          throw new ConflictException(`Unit I${item.lineNumber} changed. Refresh and review the delivery before signing again. No parts were released by this request.`);
        const available = dto.source === 'TRANSIT' ? stock.inTransit : storeQuantity(stock, storeId);
        if (available < item.quantity)
          throw new BadRequestException(`Unit I${item.lineNumber} does not have that many parts ${dto.source === 'TRANSIT' ? 'in transit' : 'in the selected source store'}. No parts were released by this request.`);
        const sourceParts = eligible ? lots.reduce((result, lot) => {
          addParts(result, lot.parts); return result;
        }, zeroParts()) : dto.source === 'TRANSIT' ? tracking(stock).inTransit : locationParts(stock, storeId);
        const selectedParts = resolvePartQuantities(item.quantity, sourceParts, tracking(stock).types, undefined, item.parts);
        let allocations: Array<{ pickupRunId: number; quantity: number; parts: Record<PartType, number>; sourceParts: Record<PartType, number> }> | undefined;
        if (eligible) {
          const byRun = new Map<number, Record<PartType, number>>();
          const sourceByRun = new Map<number, Record<PartType, number>>();
          const remainingLots = lots.map(lot => ({ ...lot, parts: { ...lot.parts } }));
          for (const type of partTypes) {
            let remaining = selectedParts[type] ?? 0;
            for (const sourceType of type === 'UNKNOWN' ? ['UNKNOWN'] as const : [type, 'UNKNOWN'] as const) {
              for (const lot of remainingLots) {
                const quantity = Math.min(remaining, lot.parts[sourceType] ?? 0);
                if (!quantity) continue;
                const allocated = byRun.get(lot.pickupRunId) ?? zeroParts();
                allocated[type] += quantity; byRun.set(lot.pickupRunId, allocated);
                const consumed = sourceByRun.get(lot.pickupRunId) ?? zeroParts();
                consumed[sourceType] += quantity; sourceByRun.set(lot.pickupRunId, consumed);
                lot.parts[sourceType] -= quantity; remaining -= quantity;
              }
            }
            if (remaining) throw new ForbiddenException('These part types are not available from the selected factory pickups.');
          }
          allocations = [...byRun].map(([pickupRunId, selected]) => ({
            pickupRunId, parts: selected, sourceParts: sourceByRun.get(pickupRunId)!,
            quantity: Object.values(selected).reduce((sum, value) => sum + value, 0),
          }));
        }
        selected.push({ stock, quantity: item.quantity, parts: selectedParts, allocations });
      }
      // Keep commercial release requirements for internal orders, regardless of the recipient.
      const estimateIds = [...new Set(selected.flatMap(({ stock }) => stock.unit.piece ? [stock.unit.piece.idEst] : []))].sort((a, b) => a - b);
      for (const estimateId of estimateIds) await assertWarehouseRelease(tx, estimateId, 'CUSTOMER_DELIVERY');
      const receiptItems = selected.map(({ stock, quantity, parts: selectedParts }) => {
        const unit = presentStock(stock);
        return {
          lineNumber: unit.lineNumber, barcode: unit.barcode, poNumber: unit.poNumber, poName: unit.poName,
          source: unit.source, orderNumber: unit.orderNumber, mark: unit.mark,
          description: unit.description, product: unit.product, system: unit.system,
          configuration: unit.configuration, quantity, parts: selectedParts,
        };
      });
      const recordedBy = await tx.user.findUniqueOrThrow({ where: { id: actor.id }, select: actorSelect });
      const delivery = await tx.warehouseCustomerDelivery.create({ data: {
        requestKey: dto.requestKey, requestHash, source: dto.source, storeId,
        storeName: dto.source === 'WAREHOUSE' ? store?.name ?? 'Unassigned' : null,
        firstName, lastName, signatureStrokes, items: receiptItems,
        totalPieces: receiptItems.length, totalParts: items.reduce((total, item) => total + item.quantity, 0),
        actorId: actor.id, actorName: name(recordedBy),
      } });
      let movementIndex = 0;
      for (const { stock, quantity, parts: selectedParts, allocations } of selected) {
        const movements: Array<{ quantity: number; pickupRunId?: number; parts: PartQuantities; sourceParts?: PartQuantities }> = allocations ?? [{ quantity, parts: selectedParts }];
        for (const [index, movement] of movements.entries()) {
          await this.move(tx, index === 0 ? stock : await this.load(tx, stock.lineNumber), {
            type: 'RELEASE', actorId: actor.id, requestHash,
            requestKey: movementIndex++ === 0 ? dto.requestKey : hash(movement.pickupRunId === undefined
              ? [dto.requestKey, stock.lineNumber] : [dto.requestKey, stock.lineNumber, movement.pickupRunId]),
            customerDeliveryId: delivery.id, quantity: movement.quantity, partQuantities: movement.parts,
            sourcePartQuantities: movement.sourceParts, pickupRunId: movement.pickupRunId,
            transitDelta: dto.source === 'TRANSIT' ? -movement.quantity : 0,
            onHandDelta: dto.source === 'WAREHOUSE' ? -movement.quantity : 0,
            releasedDelta: movement.quantity, fromStoreId: dto.source === 'WAREHOUSE' ? storeId : null,
          });
        }
      }
      return { ...presentCustomerDelivery(delivery), replayed: false };
    }, 60000);
  }

  async release(dto: WarehouseReleaseDto, actor: AuthUser) {
    this.staff(actor);
    return this.recordRelease(dto, actor);
  }

  async warehousePoReleaseOptions(query: Query, actor: AuthUser) {
    this.receivingStaff(actor);
    if (!isCustomerDeliveryPoKey(query.poKey)) throw new BadRequestException('Choose a valid warehouse PO key.');
    const scope = query.storeId ?? 'all';
    const storeId = scope === 'all' ? undefined : scope === 'unassigned' ? null : Number(scope);
    if (storeId !== undefined && storeId !== null && (!/^[1-9]\d*$/.test(scope) || !validDeliveryStore(storeId)))
      throw new BadRequestException('Choose a valid warehouse source.');
    return this.prisma.$transaction(async tx => {
      const source = await this.deliveryRunPoKey(tx, query.poKey!);
      const rows = await tx.warehouseStock.findMany({ where: {
        unit: this.deliveryRunPoWhere(source), onHand: { gt: 0 },
        ...(storeId === undefined ? {} : storeId === null ? { unassigned: { gt: 0 } }
          : { storeBalances: { some: { storeId, onHand: { gt: 0 } } } }),
      }, include: stockInclude, orderBy: { lineNumber: 'asc' }, take: 501 });
      if (rows.length > 500) throw new BadRequestException('This PO has more than 500 available pieces. Choose a warehouse location or release a smaller selection.');
      const activeCount = await tx.warehouseCount.findUnique({ where: { activeSlot: 1 }, select: { id: true } });
      const units = rows.map(stock => {
        const unit = presentStock(stock);
        const scoped = storeId === undefined ? unit : {
          ...unit, onHand: storeQuantity(stock, storeId), unassigned: storeId === null ? unit.unassigned : 0,
          stores: storeId === null ? [] : unit.stores.filter(store => store.id === storeId),
          partTracking: { ...unit.partTracking, onHand: locationParts(stock, storeId),
            unassigned: storeId === null ? unit.partTracking.unassigned : {},
            stores: storeId === null ? [] : unit.partTracking.stores.filter(store => store.id === storeId) },
        };
        return actor.role.name === 'technician' ? this.technicianWarehouseStock(scoped) : scoped;
      });
      return { group: { ...source, supplierName: units[0]?.supplierName ?? '', customer: units[0]?.customer ?? '',
        project: units[0]?.project ?? '', units }, activeCountId: activeCount?.id ?? null };
    }, { timeout: 60000 });
  }

  async releaseWarehousePo(dto: WarehousePoReleaseDto, actor: AuthUser) {
    this.receivingStaff(actor); deliveryRunKey(dto.requestKey);
    if (!isCustomerDeliveryPoKey(dto.poKey)) throw new BadRequestException('Choose a valid warehouse PO key.');
    if (!Array.isArray(dto.items) || !dto.items.length || dto.items.length > 2000 || dto.items.some(item => !item || typeof item !== 'object'))
      throw new BadRequestException('Choose between 1 and 2000 piece locations.');
    const items = dto.items.map(item => {
      if (!validDeliveryStore(item.storeId)) throw new BadRequestException('Choose the source store, or explicitly select Unassigned.');
      return { ...requestedParts(item), storeId: item.storeId };
    }).sort((a, b) => a.lineNumber.localeCompare(b.lineNumber) || (a.storeId ?? 0) - (b.storeId ?? 0));
    if (items.some(item => !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 200 ||
      !Number.isSafeInteger(item.version) || item.version! < 0) ||
      new Set(items.map(item => `${item.lineNumber}:${item.storeId}`)).size !== items.length)
      throw new BadRequestException('Choose each piece location once and enter valid quantities and versions.');
    const versions = new Map<string, number>();
    for (const item of items) {
      if (versions.has(item.lineNumber) && versions.get(item.lineNumber) !== item.version)
        throw new BadRequestException('All locations of a piece must have the same reviewed stock version.');
      versions.set(item.lineNumber, item.version!);
    }
    if (versions.size > 500) throw new BadRequestException('A release can include at most 500 pieces.');
    const requestHash = hash([actor.id, 'PO_BATCH_RELEASE', dto.poKey, items]);
    const movementKeys = items.map((item, index) => index === 0 ? dto.requestKey : hash([dto.requestKey, item.lineNumber, item.storeId]));
    const summary = { units: versions.size, parts: items.reduce((sum, item) => sum + item.quantity, 0) };
    const reasonPrefix = 'Installation release from: ';
    const summarizeStores = (names: Map<number | null, string>) => [...new Set(items.map(item => item.storeId))].map(storeId => ({
      storeId, storeName: names.get(storeId) ?? 'Unassigned', parts: items.filter(item => item.storeId === storeId).reduce((sum, item) => sum + item.quantity, 0),
    }));
    return this.transaction(async tx => {
      const prior = await tx.warehouseMovement.findUnique({ where: { requestKey: dto.requestKey }, include: movementInclude });
      if (prior) {
        if (prior.requestHash !== requestHash) throw new ConflictException('This request identifier was already used for another operation.');
        const movements = await tx.warehouseMovement.findMany({ where: { requestKey: { in: movementKeys } }, include: movementInclude });
        if (movements.length !== items.length || movements.some(movement => movement.requestHash !== requestHash))
          throw new ConflictException('This release audit is incomplete. Contact an administrator before continuing.');
        return { ...summary, stores: summarizeStores(new Map(movements.map(movement => [movement.fromStoreId,
          movement.reason?.startsWith(reasonPrefix) ? movement.reason.slice(reasonPrefix.length) : movement.fromStore?.name ?? 'Unassigned']))), replayed: true };
      }
      if (await tx.warehouseCustomerDelivery.findUnique({ where: { requestKey: dto.requestKey } }))
        throw new ConflictException('This request identifier was already used for another operation.');
      await this.noCount(tx);
      const source = await this.deliveryRunPoKey(tx, dto.poKey);
      await this.lockStores(tx, items.flatMap(item => item.storeId === null ? [] : [item.storeId]));
      const stocks = new Map<string, Stock>(), sourceNames = new Map<number | null, string>([[null, 'Unassigned']]);
      const selected: Array<(typeof items)[number] & { parts: PartQuantities }> = [];
      for (const [lineNumber, version] of versions) {
        const locations = items.filter(item => item.lineNumber === lineNumber);
        const stock = await this.load(tx, locations.find(item => item.panelLabel) ?? lineNumber);
        if (pickupSource(stock).key !== source.key)
          throw new BadRequestException('Every selected piece must belong to this exact PO. No parts were released by this request.');
        if (stock.version !== version)
          throw new ConflictException(`Unit I${lineNumber} changed. Refresh and review the release. No parts were released by this request.`);
        stocks.set(lineNumber, stock);
        for (const balance of stock.storeBalances) sourceNames.set(balance.storeId, balance.store.name);
        const allocations = locations.map(item => ({ ...item,
          parts: resolvePartQuantities(item.quantity, locationParts(stock, item.storeId), tracking(stock).types, undefined, item.parts),
          storeName: sourceNames.get(item.storeId) ?? 'Unassigned',
        }));
        validateDeliveryAllocations(stock, allocations);
        selected.push(...allocations);
      }
      const estimateIds = [...new Set([...stocks.values()].flatMap(stock => stock.unit.piece ? [stock.unit.piece.idEst] : []))].sort((a, b) => a - b);
      const installations = new Map<number, ReturnType<typeof installationDestination>>();
      for (const estimateId of estimateIds)
        installations.set(estimateId, (await assertWarehouseRelease(tx, estimateId, 'INSTALLATION_RELEASE'))?.installation ?? null);
      for (const [index, item] of selected.entries()) {
        // Earlier origins of the same piece already advanced its version and balances.
        const stock = await this.load(tx, item.lineNumber);
        const installation = stock.unit.piece ? installations.get(stock.unit.piece.idEst) : null;
        await this.move(tx, stock, {
          type: 'RELEASE', actorId: actor.id, requestHash, requestKey: movementKeys[index],
          quantity: item.quantity, partQuantities: item.parts, onHandDelta: -item.quantity, releasedDelta: item.quantity,
          fromStoreId: item.storeId, installationJobId: installation?.id, installationAddress: installation?.address,
          reason: `${reasonPrefix}${sourceNames.get(item.storeId) ?? 'Unassigned'}`,
        });
      }
      return { ...summary, stores: summarizeStores(sourceNames), replayed: false };
    }, 60000);
  }

  async technicianRelease(dto: WarehouseReleaseDto, actor: AuthUser) {
    this.technician(actor);
    return this.recordRelease(dto, actor);
  }

  private async recordRelease(dto: WarehouseReleaseDto, actor: AuthUser) {
    if (typeof dto.requestKey !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(dto.requestKey))
      throw new BadRequestException('Enter a valid request identifier.');
    if (dto.storeId === undefined ||
        (dto.storeId !== null && (!Number.isSafeInteger(dto.storeId) || dto.storeId < 1)))
      throw new BadRequestException('Choose the source store, or explicitly select Unassigned.');
    if (!Array.isArray(dto.items) || !dto.items.length || dto.items.length > 500 ||
        dto.items.some((item) => !item || typeof item !== 'object'))
      throw new BadRequestException('Select between 1 and 500 units per release.');
    const items = dto.items.map(requestedParts).sort((a, b) => a.lineNumber.localeCompare(b.lineNumber));
    if (new Set(items.map((item) => item.lineNumber)).size !== items.length ||
        items.some((item) => !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 200 ||
          !Number.isSafeInteger(item.version) || item.version < 0))
      throw new BadRequestException('Choose each unit once and enter valid quantities and versions.');
    const requestHash = hash([actor.id, 'BATCH_RELEASE', dto.storeId, items]);
    const summary = { units: items.length, parts: items.reduce((sum, item) => sum + item.quantity, 0), storeId: dto.storeId };
    // The human-readable audit reason also preserves the source name across renames.
    const reasonPrefix = 'Installation release from: ';
    return this.transaction(async (tx) => {
      const prior = await tx.warehouseMovement.findUnique({ where: { requestKey: dto.requestKey }, include: movementInclude });
      if (prior) {
        if (prior.requestHash !== requestHash)
          throw new ConflictException('This request identifier was already used for another operation.');
        const storeName = prior.reason?.startsWith(reasonPrefix)
          ? prior.reason.slice(reasonPrefix.length) : prior.fromStore?.name ?? 'Unassigned';
        return { ...summary, storeName, replayed: true };
      }
      if (await tx.warehouseCustomerDelivery.findUnique({ where: { requestKey: dto.requestKey } }))
        throw new ConflictException('This request identifier was already used for another operation.');
      await this.noCount(tx);
      if (dto.storeId !== null) await this.lockStores(tx, [dto.storeId]);
      const store = dto.storeId === null ? null : await tx.warehouseStore.findUniqueOrThrow({ where: { id: dto.storeId } });
      const sourceName = store?.name ?? 'Unassigned';
      const selected: Array<{ stock: Stock; quantity: number; parts?: PartQuantities }> = [];
      for (const item of items) {
        const stock = await this.load(tx, item);
        if (stock.version !== item.version)
          throw new ConflictException(`Unit I${item.lineNumber} changed. Refresh and review the release. No parts were released by this request.`);
        if (storeQuantity(stock, dto.storeId) < item.quantity)
          throw new BadRequestException(`Unit I${item.lineNumber} does not have that many parts in the selected source store. No parts were released by this request.`);
        selected.push({ stock, quantity: item.quantity, parts: item.parts });
      }
      // Match unsigned scan RELEASE: an installation is optional, but commercial checks are not.
      const estimateIds = [...new Set(selected.flatMap(({ stock }) => stock.unit.piece ? [stock.unit.piece.idEst] : []))].sort((a, b) => a - b);
      const installations = new Map<number, ReturnType<typeof installationDestination>>();
      for (const estimateId of estimateIds)
        installations.set(estimateId, (await assertWarehouseRelease(tx, estimateId, 'INSTALLATION_RELEASE'))?.installation ?? null);
      for (const [index, { stock, quantity, parts: selectedParts }] of selected.entries()) {
        const installation = stock.unit.piece ? installations.get(stock.unit.piece.idEst) : null;
        await this.move(tx, stock, {
          type: 'RELEASE', actorId: actor.id, requestHash,
          requestKey: index === 0 ? dto.requestKey : hash([dto.requestKey, stock.lineNumber]),
          quantity, partQuantities: selectedParts, onHandDelta: -quantity, releasedDelta: quantity, fromStoreId: dto.storeId,
          installationJobId: installation?.id, installationAddress: installation?.address,
          reason: `${reasonPrefix}${sourceName}`,
        });
      }
      return { ...summary, storeName: sourceName, replayed: false };
    }, 60000);
  }

  async deliverToInstallation(dto: WarehouseInstallationDeliveryDto, actor: AuthUser) {
    this.receivingStaff(actor);
    if (dto.installationJobId !== undefined &&
        (!Number.isSafeInteger(dto.installationJobId) || dto.installationJobId < 1))
      throw new BadRequestException('Enter a valid installation identifier when provided.');
    if (dto.installationAddress !== undefined &&
        (typeof dto.installationAddress !== 'string' || dto.installationAddress.length > 500))
      throw new BadRequestException('Enter a valid installation address when provided.');
    if (!Array.isArray(dto.items) || !dto.items.length || dto.items.length > 500 ||
        dto.items.some((item) => !item || typeof item !== 'object'))
      throw new BadRequestException('Select between 1 and 500 units per installation delivery.');
    const items = dto.items.map(requestedParts).sort((a, b) => a.lineNumber.localeCompare(b.lineNumber));
    if (new Set(items.map((i) => i.lineNumber)).size !== items.length ||
        items.some((i) => !Number.isInteger(i.quantity) || i.quantity < 1 || i.quantity > 200 ||
          !Number.isSafeInteger(i.version) || i.version < 0))
      throw new BadRequestException('Choose each unit once and enter valid quantities and versions.');
    const requestHash = hash([actor.id, 'INSTALLATION_DELIVERY', dto.installationJobId, dto.installationAddress, items]);
    return this.transaction(async (tx) => {
      const prior = await tx.warehouseMovement.findUnique({
        where: { requestKey: dto.requestKey }, include: movementInclude,
      });
      const summary = { units: items.length, parts: items.reduce((sum, item) => sum + item.quantity, 0) };
      if (prior) {
        if (prior.requestHash !== requestHash)
          throw new ConflictException('This request identifier was already used for another operation.');
        return { ...summary, installation: prior.installationJobId == null ? null
          : { id: prior.installationJobId, address: prior.installationAddress ?? '' }, replayed: true };
      }
      await this.noCount(tx);
      const first = await this.load(tx, items[0]);
      const source = pickupSource(first), estimateId = first.unit.piece?.idEst;
      let destination: ReturnType<typeof installationDestination> = null;
      // A physical delivery can belong to an external PO or an older order
      // without an installation address. Internal orders retain their payment
      // and release requirements; supplied destination data is never trusted.
      if (estimateId !== undefined) {
        // Like a warehouse release, this moves parts without starting the installation.
        await assertWarehouseRelease(tx, estimateId, 'INSTALLATION_RELEASE');
        // Re-read after assertWarehouseRelease locks the estimate so the saved
        // destination comes from the same protected state as its release checks.
        const current = await this.load(tx, items[0].lineNumber);
        destination = installationDestination(current.unit.piece?.estim.installationJob);
      }
      if (dto.installationJobId !== undefined && destination?.id !== dto.installationJobId)
        throw new BadRequestException('The selected order is not assigned to this installation.');
      if (dto.installationAddress !== undefined && (destination?.address ?? '') !== dto.installationAddress)
        throw new ConflictException('The installation address changed. Refresh and confirm the destination again.');
      // Confirm one order or external PO at a time, including when neither has
      // an installation record. The complete batch rolls back on any conflict.
      for (const [index, item] of items.entries()) {
        const stock = await this.load(tx, item);
        if (pickupSource(stock).key !== source.key || stock.unit.piece?.idEst !== estimateId)
          throw new BadRequestException('Select parts for one order or external PO at a time. No parts were delivered by this request.');
        if (stock.version !== item.version)
          throw new ConflictException(`Unit I${item.lineNumber} changed. Refresh the selection before delivering. No parts were delivered by this request.`);
        if (stock.inTransit < item.quantity)
          throw new BadRequestException(`Unit I${item.lineNumber} does not have that many parts in transit. No parts were delivered by this request.`);
        await this.move(tx, stock, {
          type: 'INSTALLATION_DELIVERY', actorId: actor.id,
          requestKey: index === 0 ? dto.requestKey : hash([dto.requestKey, item.lineNumber]),
          requestHash, quantity: item.quantity, partQuantities: item.parts,
          transitDelta: -item.quantity, releasedDelta: item.quantity,
          installationJobId: destination?.id, installationAddress: destination?.address || undefined,
        });
      }
      return { ...summary, installation: destination, replayed: false };
    }, 60000);
  }
  async transfer(dto: WarehouseTransferDto, actor: AuthUser) {
    this.staff(actor);
    const requested = requestedParts(dto), { lineNumber } = requested;
    if (dto.fromStoreId === undefined ||
        (dto.fromStoreId !== null && (!Number.isSafeInteger(dto.fromStoreId) || dto.fromStoreId < 1)) ||
        !Number.isSafeInteger(dto.toStoreId) || dto.toStoreId < 1 || dto.fromStoreId === dto.toStoreId ||
        !Number.isInteger(dto.quantity) || dto.quantity < 1 || dto.quantity > 200 ||
        !Number.isSafeInteger(dto.version) || dto.version < 0)
      throw new BadRequestException('Choose different source and destination locations and a valid quantity.');
    const requestHash = hash([actor.id, 'TRANSFER', lineNumber, dto.fromStoreId, dto.toStoreId, dto.quantity, dto.version,
      ...(requested.parts ? [{ parts: requested.parts }] : []), ...(requested.panelLabel ? ['PANEL'] : [])]);
    return this.transaction(async (tx) => {
      const replay = await this.replay(tx, dto.requestKey, requestHash);
      if (replay) return replay;
      await this.noCount(tx);
      await this.lockStores(tx,
        dto.fromStoreId === null ? [dto.toStoreId] : [dto.fromStoreId, dto.toStoreId], [dto.toStoreId]);
      const stock = await this.load(tx, requested);
      if (stock.version !== dto.version)
        throw new ConflictException('This unit changed. Refresh its details before transferring parts.');
      if (storeQuantity(stock, dto.fromStoreId) < dto.quantity)
        throw new BadRequestException('Not enough parts in the selected source location.');
      return this.move(tx, stock, {
        type: 'TRANSFER', actorId: actor.id,
        requestKey: dto.requestKey, requestHash,
        quantity: dto.quantity, partQuantities: requested.parts, fromStoreId: dto.fromStoreId, toStoreId: dto.toStoreId,
      });
    });
  }

  private inventoryWhere(query: Query) {
    const view = query.view ?? 'on_hand';
    const where: Prisma.WarehouseStockWhereInput = stockSearch(query.search);
    if (query.source === 'EXTERNAL') where.unit = { externalPoId: { not: null } };
    else if (query.source === 'ORDER') where.unit = { pieceId: { not: null } };
    else if (query.source) throw new BadRequestException('Invalid inventory source.');
    if (view === 'on_hand') where.onHand = { gt: 0 };
    else if (view === 'in_transit') where.inTransit = { gt: 0 };
    else if (view === 'complete')
      where.AND = [
        { onHand: { gt: 0 } },
        { onHand: { equals: this.prisma.warehouseStock.fields.expectedParts } },
      ];
    else if (view === 'partial')
      where.AND = [
        { onHand: { gt: 0 } },
        { onHand: { lt: this.prisma.warehouseStock.fields.expectedParts } },
      ];
    else if (view !== 'all')
      throw new BadRequestException('Invalid inventory filter.');
    if (view === 'in_transit' && query.storeId && query.storeId !== 'all')
      throw new BadRequestException('In-transit parts have no store yet. Choose their destination in Pending receipt.');
    if (query.storeId && query.storeId !== 'all') {
      if (query.storeId === 'unassigned') where.unassigned = { gt: 0 };
      else {
        const storeId = Number(query.storeId);
        if (!Number.isSafeInteger(storeId) || storeId < 1)
          throw new BadRequestException('Invalid store filter.');
        where.storeBalances = { some: { storeId, onHand: { gt: 0 } } };
      }
    }
    return where;
  }

  private async inventoryMeta(tx: Tx, where: Prisma.WarehouseStockWhereInput, storeId = 'all') {
    const selectedStore = storeId !== 'all' && storeId !== 'unassigned';
    const [sum, activeCount, storeSum] = await Promise.all([
      tx.warehouseStock.aggregate({
        where,
        _sum: { onHand: true, unassigned: true, inTransit: true, released: true },
      }),
      tx.warehouseCount.findUnique({
        where: { activeSlot: 1 },
        select: { id: true },
      }),
      selectedStore ? tx.warehouseStoreStock.aggregate({
        where: { storeId: Number(storeId), stock: where },
        _sum: { onHand: true },
      }) : null,
    ]);
    return {
      summary: {
        onHand: selectedStore ? storeSum?._sum.onHand ?? 0
          : storeId === 'unassigned' ? sum._sum.unassigned ?? 0 : sum._sum.onHand ?? 0,
        unassigned: selectedStore ? 0 : sum._sum.unassigned ?? 0,
        // Estas cantidades no tienen ubicación actual; no se atribuyen a un Store.
        inTransit: storeId === 'all' ? sum._sum.inTransit ?? 0 : null,
        released: storeId === 'all' ? sum._sum.released ?? 0 : null,
      },
      activeCountId: activeCount?.id ?? null,
    };
  }

  async inventory(query: Query, actor: AuthUser) {
    this.staff(actor);
    const pagination = paging(query),
      where = this.inventoryWhere(query);
    return this.prisma.$transaction(async (tx) => {
      const [rows, total, meta] = await Promise.all([
        tx.warehouseStock.findMany({
          where,
          include: stockInclude,
          orderBy: { lineNumber: 'asc' },
          skip: pagination.skip,
          take: pagination.take,
        }),
        tx.warehouseStock.count({ where }),
        this.inventoryMeta(tx, where, query.storeId || 'all'),
      ]);
      return {
        items: rows.map(presentStock),
        total,
        page: pagination.page,
        pageSize: pagination.pageSize,
        ...meta,
      };
    });
  }

  async inventoryByPo(query: Query, actor: AuthUser) {
    this.staff(actor);
    return this.readInventoryByPo(query);
  }

  private async readInventoryByPo(query: Query) {
    const pagination = paging(query),
      where = this.inventoryWhere(query);
    return this.prisma.$transaction(async (tx) => {
      const matching = await tx.warehouseStock.findMany({
        where,
        select: {
          lineNumber: true,
          unit: {
            select: {
              externalPo: true,
              piece: {
                select: {
                  estim: {
                    select: {
                      name: true,
                      customerFirstName: true,
                      customerLastName: true,
                      user: { select: actorSelect },
                      order: { select: { id: true, number: true, poNumber: true } },
                    },
                  },
                },
              },
            },
          },
        },
        orderBy: { lineNumber: 'asc' },
      });
      type Group = {
        key: string;
        source: 'ORDER' | 'EXTERNAL';
        externalPoId: number | null;
        supplierName: string;
        orderId: number | null;
        orderNumber: string;
        poNumber: string;
        customer: string;
        project: string;
        lineNumbers: string[];
      };
      const grouped = new Map<string, Group>();
      for (const row of matching) {
        const estimate = row.unit.piece?.estim,
          order = estimate?.order,
          external = row.unit.externalPo,
          key = external ? `external:${external.id}` : order ? `order:${order.id}` : `line:${row.lineNumber}`;
        let group = grouped.get(key);
        if (!group) {
          group = {
            key,
            source: external ? 'EXTERNAL' : 'ORDER',
            externalPoId: external?.id ?? null,
            supplierName: external?.supplierName ?? '',
            orderId: order?.id ?? null,
            orderNumber: order?.number ?? '',
            poNumber: external?.poNumber ?? order?.poNumber ?? '',
            customer: estimate ?
              [estimate.customerFirstName, estimate.customerLastName]
                .filter(Boolean)
                .join(' ') || name(estimate.user) : '',
            project: external?.orderName ?? estimate?.name ?? '',
            lineNumbers: [],
          };
          grouped.set(key, group);
        }
        group.lineNumbers.push(row.lineNumber);
      }
      const groups = [...grouped.values()].sort((a, b) => {
        const aKey = a.poNumber || a.orderNumber || a.key,
          bKey = b.poNumber || b.orderNumber || b.key;
        return aKey.localeCompare(bKey, undefined, { numeric: true, sensitivity: 'base' });
      });
      // A delivery search identifies POs; selecting one must still include every
      // available piece of that PO at the chosen location, not just text matches.
      const completePo = query.completePo === 'true';
      const groupWhere = (group: Group): Prisma.WarehouseStockWhereInput =>
        group.externalPoId !== null
          ? { unit: { externalPoId: group.externalPoId } }
          : group.orderId !== null
            ? { unit: { piece: { estim: { order: { id: group.orderId } } } } }
            : { lineNumber: { in: group.lineNumbers } };
      const wholeGroupsWhere = (selected: Group[]): Prisma.WarehouseStockWhereInput => ({
        AND: [this.inventoryWhere({ ...query, search: undefined }), { OR: selected.map(groupWhere) }],
      });
      const pageGroups = groups.slice(pagination.skip, pagination.skip + pagination.take),
        lineNumbers = pageGroups.flatMap((group) => group.lineNumbers),
        rows = lineNumbers.length
          ? await tx.warehouseStock.findMany({
              where: completePo ? wholeGroupsWhere(pageGroups) : { ...where, lineNumber: { in: lineNumbers } },
              include: stockInclude,
              orderBy: { lineNumber: 'asc' },
            })
          : [],
        byLine = new Map(rows.map((row) => [row.lineNumber, presentStock(row)])),
        meta = await this.inventoryMeta(tx, completePo ? wholeGroupsWhere(groups) : where, query.storeId || 'all');
      const completeGroups = new Map<string, ReturnType<typeof presentStock>[]>();
      if (completePo) for (const unit of byLine.values()) {
        const key = unit.externalPoId !== null ? `external:${unit.externalPoId}`
          : unit.orderId !== null ? `order:${unit.orderId}` : `line:${unit.lineNumber}`;
        const units = completeGroups.get(key) ?? [];
        units.push(unit);
        completeGroups.set(key, units);
      }
      return {
        items: pageGroups.map((group) => ({
          key: group.key,
          source: group.source,
          externalPoId: group.externalPoId,
          supplierName: group.supplierName,
          orderId: group.orderId,
          orderNumber: group.orderNumber,
          poNumber: group.poNumber,
          poName: group.customer || group.project,
          customer: group.customer,
          project: group.project,
          units: completePo ? completeGroups.get(group.key) ?? [] : group.lineNumbers
            .map((lineNumber) => byLine.get(lineNumber))
            .filter((unit): unit is NonNullable<typeof unit> => Boolean(unit)),
        })),
        total: groups.length,
        page: pagination.page,
        pageSize: pagination.pageSize,
        ...meta,
      };
    });
  }
  async unit(barcode: string, actor: AuthUser) {
    this.staff(actor);
    return presentStock(await this.load(this.prisma, parseFactoryBarcode(barcode)));
  }
  async history(query: Query, actor: AuthUser) {
    this.staff(actor);
    return this.readHistory(query);
  }

  private async readHistory(query: Query, scope: Prisma.WarehouseMovementWhereInput = {}) {
    const p = paging(query);
    const filter: Prisma.WarehouseMovementWhereInput = query.lineNumber
      ? { lineNumber: barcodeLine(query.lineNumber) }
      : { stock: stockSearch(query.search) };
    const where: Prisma.WarehouseMovementWhereInput = { ...filter, ...scope };
    return this.prisma.$transaction(async (tx) => ({
      items: (
        await tx.warehouseMovement.findMany({
          where,
          include: movementInclude,
          orderBy: { id: 'desc' },
          skip: p.skip,
          take: p.take,
        })
      ).map(presentMovement),
      total: await tx.warehouseMovement.count({ where }),
      page: p.page,
      pageSize: p.pageSize,
    }));
  }
  async scan(dto: WarehouseScanDto, actor: AuthUser) {
    this.receivingStaff(actor);
    const reading = requestedPartType(dto.barcode, dto.partType);
    const { lineNumber, partType, hashPartType } = reading,
      requestHash = hash([...(dto.storeId === undefined
        ? [actor.id, dto.action, lineNumber]
        : [actor.id, dto.action, lineNumber, dto.storeId]), ...(hashPartType ? [{ partType: hashPartType }] : [])]);
    return this.transaction(async (tx) => {
      const replay = await this.replay(tx, dto.requestKey, requestHash);
      if (replay) return replay;
      await this.noCount(tx);
      if (dto.action === 'COLLECT' && dto.storeId != null)
        throw new BadRequestException('Factory collection does not assign a store.');
      if (dto.action === 'RECEIVE' && (!Number.isSafeInteger(dto.storeId) || dto.storeId! < 1))
        throw new BadRequestException('Choose the destination store before receiving parts.');
      if (dto.action === 'RELEASE' && dto.storeId === undefined)
        throw new BadRequestException('Choose the source store, or explicitly select Unassigned.');
      if (dto.storeId != null)
        await this.lockStores(tx, [dto.storeId], dto.action === 'RECEIVE' ? [dto.storeId] : []);
      const stock = await this.load(tx, reading);
      const deltas = { transitDelta: 0, onHandDelta: 0, releasedDelta: 0 };
      let installation: ReturnType<typeof installationDestination> = null;
      if (dto.action === 'COLLECT') {
        assertWarehouseFulfillment(stock.unit.piece?.estim.order, 'COLLECT');
        const activePickup = await tx.factoryPickupRunOrder.findFirst({
          where: { ...pickupSourceWhere(pickupSource(stock)), activeSlot: 1 }, select: { pickupRunId: true },
        });
        if (activePickup)
          throw new ConflictException('Open the assigned factory pickup to collect parts for this PO.');
        deltas.transitDelta = 1;
      }
      else if (dto.action === 'RECEIVE') {
        assertWarehouseFulfillment(stock.unit.piece?.estim.order, 'RECEIVE', stock.lineNumber);
        // Recibir permite llegada directa; si hay partes en tránsito, consume una.
        const transit = tracking(stock).inTransit;
        deltas.transitDelta = stock.inTransit > 0 && (!partType || (transit[partType] ?? 0) > 0 || (transit.UNKNOWN ?? 0) > 0) ? -1 : 0;
        deltas.onHandDelta = 1;
      } else if (dto.action === 'RELEASE') {
        if (!stock.onHand)
          throw new BadRequestException(
            'There are no parts of this unit in the warehouse.',
          );
        if (stock.unit.piece)
          installation = (await assertWarehouseRelease(tx, stock.unit.piece.idEst, 'INSTALLATION_RELEASE'))?.installation ?? null;
        deltas.onHandDelta = -1;
        deltas.releasedDelta = 1;
      } else throw new BadRequestException('Invalid warehouse action.');
      if (!parts(stock))
        throw new BadRequestException('An administrator must set the expected physical parts for this unit first.');
      const tracked = tracking(stock);
      const sourceParts = deltas.transitDelta < 0 ? tracked.inTransit
        : deltas.onHandDelta < 0 ? locationParts(stock, dto.storeId ?? null) : null;
      let partQuantities: PartQuantities;
      try {
        partQuantities = resolvePartQuantities(1, sourceParts, tracked.types, partType);
      } catch (error) {
        const response = error instanceof BadRequestException ? error.getResponse() : null;
        if (response && typeof response === 'object' &&
            (response as { code?: string }).code === 'FACTORY_PART_QUANTITIES_REQUIRED') {
          throw new BadRequestException({
            code: 'FACTORY_PART_TYPE_REQUIRED',
            message: 'Choose which factory part you are scanning.',
            types: tracked.types.filter(type => (sourceParts?.[type] ?? 0) > 0 || (sourceParts?.UNKNOWN ?? 0) > 0),
          });
        }
        throw error;
      }
      return this.move(tx, stock, {
        ...deltas,
        type: dto.action,
        actorId: actor.id,
        requestKey: dto.requestKey,
        requestHash,
        quantity: 1,
        partType,
        partQuantities,
        fromStoreId: dto.action === 'RELEASE' ? dto.storeId : null,
        toStoreId: dto.action === 'RECEIVE' ? dto.storeId : null,
        installationJobId: installation?.id,
        installationAddress: installation?.address,
      });
    });
  }
  async setParts(barcode: string, dto: WarehousePartsDto, actor: AuthUser) {
    this.staff(actor, true);
    const parsed = parseFactoryBarcode(barcode);
    const { lineNumber } = parsed,
      requestHash = hash([
        actor.id,
        'PARTS',
        lineNumber,
        dto.expectedParts,
        dto.version,
        dto.reason,
        ...(parsed.panelLabel ? ['PANEL'] : []),
      ]);
    if (
      !Number.isInteger(dto.expectedParts) ||
      dto.expectedParts < 1 ||
      dto.expectedParts > 200 ||
      dto.reason.trim().length < 3
    )
      throw new BadRequestException('Enter the expected parts and a reason.');
    return this.transaction(async (tx) => {
      const replay = await this.replay(tx, dto.requestKey, requestHash);
      if (replay) return replay;
      await this.noCount(tx);
      const stock = await this.load(tx, parsed);
      if (stock.version !== dto.version)
        throw new ConflictException(
          'This unit changed. Refresh before editing expected parts.',
        );
      const expected = parts(stock);
      const order = stock.unit.piece?.estim.order;
      if (order?.fulfillmentMethod === 'FACTORY_PICKUP' && dto.expectedParts > (expected ?? 0)) {
        const current = await tx.order.findUnique({
          where: { id: order.id },
          select: { fulfillmentMethod: true, pickupCompletedAt: true, status: { select: { name: true } } },
        });
        if (isCompletedDirectFactoryPickup(current))
          throw new ConflictException(
            'Expected parts cannot be increased after the customer has completed direct factory pickup.',
          );
      }
      if (dto.expectedParts !== expected && await tx.factoryPickupRunOrder.findFirst({
        where: { ...pickupSourceWhere(pickupSource(stock)), activeSlot: 1 },
      }))
        throw new ConflictException(
          'Finish the active factory pickup before changing expected parts. Then start a new pickup for any remaining parts.',
        );
      return this.move(tx, stock, {
        type: 'PARTS',
        actorId: actor.id,
        requestKey: dto.requestKey,
        requestHash,
        expectedParts: dto.expectedParts,
        reason: dto.reason.trim(),
      });
    });
  }
  async undo(id: number, dto: WarehouseRequestDto, actor: AuthUser) {
    this.staff(actor);
    const requestHash = hash([actor.id, 'UNDO', id]);
    return this.transaction(async (tx) => {
      const replay = await this.replay(tx, dto.requestKey, requestHash);
      if (replay) return replay;
      const m = await tx.warehouseMovement.findUnique({
        where: { id },
        include: movementInclude,
      });
      if (!m) throw new NotFoundException('Reading not found.');
      if (m.actorId !== actor.id && actor.role?.name !== 'admin')
        throw new ForbiddenException('You can undo only your own readings.');
      if (m.customerDeliveryId != null)
        throw new BadRequestException('This movement belongs to a signed customer delivery and cannot be undone as an individual reading.');
      if (
        m.reversal ||
        !['COLLECT', 'RECEIVE', 'RELEASE', 'INSTALLATION_DELIVERY', 'TRANSFER', 'COUNT'].includes(m.type)
      )
        throw new BadRequestException('This reading cannot be undone.');
      if (m.type === 'COLLECT' && m.pickupRunId)
        await this.lockPickupRun(tx, m.pickupRunId, actor);
      const stock = await this.load(tx, m.lineNumber);
      if (m.type === 'COUNT') {
        await this.openCount(tx, m.countId!);
        const line = await tx.warehouseCountLine.findUniqueOrThrow({
          where: { countId_lineNumber: { countId: m.countId!, lineNumber: m.lineNumber } },
        });
        const detail = countParts(line);
        const reading = partMap((m.partDetails as { partQuantities?: PartQuantities } | null)?.partQuantities, 1);
        for (const type of partTypes) {
          if (reading[type] > detail.counted[type])
            throw new ConflictException('This count reading is no longer available.');
          detail.counted[type] -= reading[type];
        }
        const changed = await tx.warehouseCountLine.updateMany({
          where: {
            countId: m.countId!,
            lineNumber: m.lineNumber,
            counted: { gt: 0 },
          },
          data: { counted: { decrement: 1 }, partDetails: detail as Prisma.InputJsonValue },
        });
        if (changed.count !== 1)
          throw new ConflictException(
            'This count reading is no longer available.',
          );
        return this.countMovement(tx, stock, {
          countId: m.countId!,
          countDelta: -1,
          type: 'COUNT_UNDO',
          actorId: actor.id,
          requestKey: dto.requestKey,
          requestHash,
          reversalOfId: m.id,
          partQuantities: reading,
        });
      }
      await this.noCount(tx);
      if (stock.version !== m.stockVersionAfter)
        throw new ConflictException(
          'This unit has newer movements. Only its latest reading can be undone.',
        );
      await this.lockStores(tx,
        [m.fromStoreId, m.toStoreId].filter((id): id is number => id !== null),
        m.fromStoreId !== null ? [m.fromStoreId] : []);
      return this.move(tx, stock, {
        type: 'UNDO',
        actorId: actor.id,
        requestKey: dto.requestKey,
        requestHash,
        transitDelta: -m.transitDelta,
        onHandDelta: -m.onHandDelta,
        releasedDelta: -m.releasedDelta,
        quantity: m.quantity,
        fromStoreId: m.toStoreId,
        toStoreId: m.fromStoreId,
        reversalOfId: m.id,
        installationJobId: m.installationJobId,
        installationAddress: m.installationAddress,
        undoDetails: m.partDetails,
      });
    });
  }

  async counts(actor: AuthUser) {
    this.staff(actor);
    return this.prisma.warehouseCount.findMany({
      orderBy: { id: 'desc' },
      take: 50,
      select: {
        id: true,
        status: true,
        scope: true,
        storeId: true,
        store: { select: storeSelect },
        startedAt: true,
        closedAt: true,
        reason: true,
        startedBy: { select: actorSelect },
        closedBy: { select: actorSelect },
      },
    });
  }
  async startCount(dto: WarehouseCountStartDto, actor: AuthUser) {
    this.staff(actor);
    const scope = dto.scope ?? 'ALL', storeId = dto.storeId ?? null;
    if (!['ALL', 'STORE', 'UNASSIGNED'].includes(scope) ||
        (scope === 'STORE' ? !Number.isSafeInteger(storeId) || storeId! < 1 : storeId !== null))
      throw new BadRequestException('Choose a valid physical count location.');
    return this.transaction(async (tx) => {
      const prior = await tx.warehouseCount.findUnique({
        where: { requestKey: dto.requestKey },
      });
      if (prior) {
        if (prior.startedById !== actor.id || prior.scope !== scope || prior.storeId !== storeId)
          throw new ConflictException('Request identifier already used.');
        return { id: prior.id };
      }
      await this.noCount(tx);
      if (storeId !== null) await this.lockStores(tx, [storeId], [storeId]);
      const created = await tx.warehouseCount.create({
        data: {
          requestKey: dto.requestKey,
          activeSlot: 1,
          startedById: actor.id,
          scope,
          storeId,
        },
      });
      // Fotografía de existencias reales. Las unidades a cero se agregan si se escanean.
      const rows = await tx.warehouseStock.findMany({
        where: scope === 'ALL' ? { onHand: { gt: 0 } }
          : scope === 'UNASSIGNED' ? { unassigned: { gt: 0 } }
          : { storeBalances: { some: { storeId: storeId!, onHand: { gt: 0 } } } },
        include: stockInclude,
      });
      for (let offset = 0; offset < rows.length; offset += 500) {
        await tx.warehouseCountLine.createMany({
          data: rows.slice(offset, offset + 500).map((s) => ({
            countId: created.id,
            lineNumber: s.lineNumber,
            expected: countQuantity(s, created),
            stockVersion: s.version,
            partDetails: { v: 1, expected: countLocationParts(s, created), counted: {} } as Prisma.InputJsonValue,
          })),
        });
      }
      return { id: created.id };
    });
  }
  private async openCount(tx: Tx, id: number) {
    await tx.$queryRaw`SELECT id FROM warehouse_counts WHERE id = ${id} FOR UPDATE`;
    const count = await tx.warehouseCount.findUnique({ where: { id } });
    if (!count) throw new NotFoundException('Physical count not found.');
    if (count.status !== 'OPEN')
      throw new ConflictException('This physical count is closed.');
    return count;
  }
  async count(id: number, query: Query, actor: AuthUser) {
    this.staff(actor);
    const p = paging(query);
    return this.prisma.$transaction(async (tx) => {
      const count = await tx.warehouseCount.findUnique({
        where: { id },
        select: {
          id: true,
          status: true,
          scope: true,
          storeId: true,
          store: { select: storeSelect },
          startedAt: true,
          closedAt: true,
          reason: true,
          startedBy: { select: actorSelect },
          closedBy: { select: actorSelect },
        },
      });
      if (!count) throw new NotFoundException('Physical count not found.');
      const where: Prisma.WarehouseCountLineWhereInput = {
        countId: id,
        stock: stockSearch(query.search),
      };
      const allLines = await tx.warehouseCountLine.findMany({
        where: { countId: id },
        select: { lineNumber: true, expected: true, counted: true, stockVersion: true, partDetails: true },
      });
      const differing = allLines.filter(countHasDifference);
      if (query.differences === 'true')
        where.lineNumber = { in: differing.map(line => line.lineNumber) };
      const rows = await tx.warehouseCountLine.findMany({
        where,
        include: { stock: { include: stockInclude } },
        orderBy: { lineNumber: 'asc' },
        skip: p.skip,
        take: p.take,
      });
      const totals = await tx.warehouseCountLine.aggregate({
        where: { countId: id },
        _sum: { expected: true, counted: true },
      });
      return {
        ...count,
        revision: countRevision(id, allLines),
        items: rows.map((r) => ({
          stock: presentStock(r.stock),
          expected: r.expected,
          counted: r.counted,
          difference: r.counted - r.expected,
          expectedByType: countParts(r).expected,
          countedByType: countParts(r).counted,
          partDifference: countHasDifference(r),
        })),
        total: await tx.warehouseCountLine.count({ where }),
        page: p.page,
        pageSize: p.pageSize,
        expected: totals._sum.expected ?? 0,
        counted: totals._sum.counted ?? 0,
        differences: differing.length,
      };
    });
  }
  private async countMovement(
    tx: Tx,
    stock: Stock,
    data: {
      countId: number;
      countDelta: number;
      type: 'COUNT' | 'COUNT_UNDO';
      actorId: number;
      requestKey: string;
      requestHash: string;
      reversalOfId?: number;
      partQuantities?: PartQuantities;
    },
  ) {
    const { partQuantities, ...movementData } = data;
    const movement = await tx.warehouseMovement.create({
      data: {
        ...movementData,
        partDetails: { v: 1, partQuantities: partQuantities ?? { UNKNOWN: Math.abs(data.countDelta) } } as Prisma.InputJsonValue,
        quantity: Math.abs(data.countDelta),
        lineNumber: stock.lineNumber,
        transitAfter: stock.inTransit,
        onHandAfter: stock.onHand,
        releasedAfter: stock.released,
        expectedPartsBefore: parts(stock),
        expectedPartsAfter: parts(stock),
        stockVersionAfter: stock.version,
      },
      include: movementInclude,
    });
    const line = await tx.warehouseCountLine.findUniqueOrThrow({
      where: {
        countId_lineNumber: {
          countId: data.countId,
          lineNumber: stock.lineNumber,
        },
      },
    });
    return {
      stock: presentStock(stock),
      movement: presentMovement(movement),
      counted: line.counted,
      replayed: false,
    };
  }
  async countScan(id: number, dto: WarehouseCountScanDto, actor: AuthUser) {
    this.staff(actor);
    const barcode = requestedPartType(dto.barcode, dto.partType);
    const { lineNumber, partType, hashPartType } = barcode,
      requestHash = hash([actor.id, 'COUNT', id, lineNumber, ...(hashPartType ? [{ partType: hashPartType }] : [])]);
    return this.transaction(async (tx) => {
      const replay = await this.replay(tx, dto.requestKey, requestHash);
      if (replay) {
        const line = await tx.warehouseCountLine.findUniqueOrThrow({
          where: { countId_lineNumber: { countId: id, lineNumber } },
        });
        return { ...replay, counted: line.counted };
      }
      const count = await this.openCount(tx, id);
      const stock = await this.load(tx, barcode),
        expectedParts = parts(stock);
      if (!expectedParts)
        throw new BadRequestException(
          'Expected parts are not configured. Cancel this count and ask an administrator to configure this unit.',
        );
      const line = await tx.warehouseCountLine.upsert({
        where: { countId_lineNumber: { countId: id, lineNumber } },
        create: {
          countId: id,
          lineNumber,
          expected: countQuantity(stock, count),
          stockVersion: stock.version,
          partDetails: { v: 1, expected: countLocationParts(stock, count), counted: {} } as Prisma.InputJsonValue,
        },
        update: {},
      });
      if (line.counted >= line.expected)
        assertWarehouseFulfillment(stock.unit.piece?.estim.order, 'COUNT_INCREASE', lineNumber);
      const otherLocations = stock.onHand - countQuantity(stock, count);
      if (line.counted + 1 + otherLocations + stock.inTransit + stock.released > expectedParts)
        throw new BadRequestException(
          'This reading exceeds the parts that can be in the warehouse. Review the readings, other stores, and transit or release records.',
        );
      const detail = countParts(line), tracked = tracking(stock);
      const reading = resolvePartQuantities(1, null, tracked.types, partType);
      addParts(detail.counted, reading);
      const scoped = countLocationParts(stock, count);
      for (const type of partTypes) {
        if (type === 'UNKNOWN') continue;
        const elsewhere = (tracked.onHand[type] ?? 0) - (scoped[type] ?? 0)
          + (tracked.inTransit[type] ?? 0) + (tracked.released[type] ?? 0);
        if (detail.counted[type] + elsewhere > (tracked.expected[type] ?? 0))
          throw new BadRequestException(`This reading exceeds the expected ${type} parts. Review the count and other locations.`);
      }
      await tx.warehouseCountLine.update({
        where: { countId_lineNumber: { countId: id, lineNumber } },
        data: { counted: { increment: 1 }, partDetails: detail as Prisma.InputJsonValue },
      });
      return this.countMovement(tx, stock, {
        countId: id,
        countDelta: 1,
        type: 'COUNT',
        actorId: actor.id,
        requestKey: dto.requestKey,
        requestHash,
        partQuantities: reading,
      });
    });
  }
  async closeCount(id: number, dto: WarehouseCountCloseDto, actor: AuthUser) {
    this.staff(actor);
    if (!['COMPLETE', 'CANCEL'].includes(dto.action))
      throw new BadRequestException('Invalid count action.');
    return this.transaction(async (tx) => {
      const previous = await tx.warehouseCount.findUnique({ where: { id } });
      const desired = dto.action === 'CANCEL' ? 'CANCELED' : 'COMPLETED';
      if (previous?.status === desired) return { id, status: desired };
      const count = await this.openCount(tx, id);
      if (dto.action === 'CANCEL') {
        if (count.startedById !== actor.id && actor.role?.name !== 'admin')
          throw new ForbiddenException(
            'Only the person who started this count or an administrator can cancel it.',
          );
      } else {
        const lines = await tx.warehouseCountLine.findMany({
          where: { countId: id },
          include: { stock: { include: stockInclude } },
        });
        if (dto.revision !== countRevision(id, lines))
          throw new ConflictException(
            'This count changed. Refresh and review its current differences before closing it.',
          );
        const different = lines.filter(countHasDifference);
        if (different.length) {
          this.staff(actor, true);
          if (!dto.reason || dto.reason.trim().length < 3)
            throw new BadRequestException(
              'Review the differences and enter a reason before applying inventory adjustments.',
            );
        }
        if (count.storeId !== null) await this.lockStores(tx, [count.storeId], [count.storeId]);
        for (const line of lines) {
          if (line.stockVersion !== line.stock.version)
            throw new ConflictException(
              'Stock changed during this count. Cancel it and start a new count.',
            );
          if (countHasDifference(line)) {
            // The pickup method can change while a physical count is open.
            if (line.counted > line.expected)
              assertWarehouseFulfillment(line.stock.unit.piece?.estim.order, 'COUNT_INCREASE', line.lineNumber);
            const typed = countParts(line);
            const reconciled = reconcilePartCount(line.stock, parts(line.stock), separateFrame(line.stock), {
              storeId: count.storeId, allStores: count.scope === 'ALL',
              expected: typed.expected, counted: typed.counted,
            });
            await this.move(tx, line.stock, {
              type: 'ADJUST',
              actorId: actor.id,
              requestKey: `count:${id}:${hash(line.lineNumber).slice(0, 30)}`,
              requestHash: hash([
                'COUNT_ADJUST',
                id,
                line.lineNumber,
                line.counted,
                typed.counted,
              ]),
              countId: id,
              onHandDelta: line.counted - line.expected,
              quantity: Math.abs(line.counted - line.expected),
              fromStoreId: line.counted < line.expected ? count.storeId : null,
              toStoreId: line.counted > line.expected ? count.storeId : null,
              reason: dto.reason!.trim(),
              typedOverride: reconciled,
            });
          }
        }
      }
      await tx.warehouseCount.update({
        where: { id },
        data: {
          status: desired,
          activeSlot: null,
          closedAt: new Date(),
          closedById: actor.id,
          reason: dto.reason?.trim(),
        },
      });
      return { id, status: desired };
    });
  }
}
