import { Prisma } from "@prisma/client";
import type { PricingRangePageQueryDto } from "./dto/pricing-range-page-query.dto";

const PAGE_SIZE = 50;
const facetColumns = {
  productName: Prisma.sql`product.name`,
  brandName: Prisma.sql`brand.name`,
  configConf: Prisma.sql`config.conf`,
  status: Prisma.sql`IF(r.isActive, 'Active', 'Inactive')`,
};
type Facet = keyof typeof facetColumns;
const facets = Object.keys(facetColumns) as Facet[];

const systemJoin = Prisma.sql`JOIN \`System\` s ON s.id = r.idSystem`;
const productJoin = Prisma.sql`JOIN \`Product\` product ON product.id = s.idProduct`;
const brandJoin = Prisma.sql`JOIN \`Brand\` brand ON brand.id = s.idBrand`;
const configJoin = Prisma.sql`JOIN \`Config\` config ON config.id = r.idConfig`;
const catalogJoins = Prisma.sql`${systemJoin} ${productJoin} ${brandJoin} ${configJoin}`;
const rowOrder = Prisma.sql`r.idSystem, r.idConfig, r.sortOrder, r.id`;

function where(conditions: Prisma.Sql[]) {
  return conditions.length ? Prisma.sql`WHERE ${Prisma.join(conditions, " AND ")}` : Prisma.empty;
}

function searchesAcrossCrystals(value?: string) {
  return value && (value.includes('|') || value.startsWith(' ') || value.endsWith(' '));
}

function textConditions(query: PricingRangePageQueryDto) {
  const conditions: Prisma.Sql[] = [];
  const id = query.id?.trim();
  if (id) conditions.push(Prisma.sql`LOCATE(${id}, CAST(r.id AS CHAR)) > 0`);
  if (query.code) conditions.push(Prisma.sql`LOCATE(${query.code}, r.code) > 0`);
  if (query.systemName) conditions.push(Prisma.sql`LOCATE(${query.systemName}, s.name) > 0`);
  const crystal = query.crystalNames;
  if (searchesAcrossCrystals(crystal)) {
    // The original search also matched across the " | " separator between rules.
    conditions.push(Prisma.sql`LOCATE(${crystal}, (
      SELECT GROUP_CONCAT(crystal.glass ORDER BY rr.idCrystal SEPARATOR ' | ')
      FROM pricing_range_rules rr JOIN \`Crystal\` crystal ON crystal.id = rr.idCrystal
      WHERE rr.rangeId = r.id
    )) > 0`);
  } else if (crystal) {
    conditions.push(Prisma.sql`EXISTS (
      SELECT 1 FROM pricing_range_rules rr JOIN \`Crystal\` crystal ON crystal.id = rr.idCrystal
      WHERE rr.rangeId = r.id AND LOCATE(${crystal}, crystal.glass) > 0
    )`);
  }
  return conditions;
}

type PageRow = {
  id: number;
  code: string;
  productName: string;
  brandName: string;
  systemName: string;
  configConf: string;
  minWidthIn: Prisma.Decimal | null;
  maxWidthIn: Prisma.Decimal | null;
  minHeightIn: Prisma.Decimal | null;
  maxHeightIn: Prisma.Decimal | null;
  minWidthInclusive: boolean | number;
  maxWidthInclusive: boolean | number;
  minHeightInclusive: boolean | number;
  maxHeightInclusive: boolean | number;
  isActive: boolean | number;
  ruleCount: bigint;
};

/** Reads the table rows and filter options from the same database snapshot. */
export async function readPricingRangePage(tx: Prisma.TransactionClient, query: PricingRangePageQueryDto) {
  const textFilters = textConditions(query);
  const activeFacets = facets.filter((key) => query[key]);
  const filters = [...textFilters, ...activeFacets.map((key) => Prisma.sql`${facetColumns[key]} = ${query[key]}`)];
  const concatHint = searchesAcrossCrystals(query.crystalNames)
    ? Prisma.sql`/*+ SET_VAR(group_concat_max_len=16777216) */` : Prisma.empty;

  // Summarize once per distinct combination. Each facet ignores only its own
  // selection, so users can change it even when its other options aren't on this page.
  const facetWhere = (except?: Facet) => where(activeFacets.filter((key) => key !== except)
    .map((key) => Prisma.sql`${Prisma.raw(key)} = ${query[key]}`));
  const optionQueries = facets.map((key) => Prisma.sql`
    SELECT DISTINCT ${Prisma.raw(`'${key}'`)} AS kind,
           CONVERT(${Prisma.raw(key)} USING utf8mb4) COLLATE utf8mb4_unicode_ci AS value
    FROM combinations ${facetWhere(key)}`);

  const metadata = await tx.$queryRaw<{ kind: Facet | "total"; value: string }[]>(Prisma.sql`
    WITH combinations AS (
      SELECT product.name AS productName, brand.name AS brandName, config.conf AS configConf,
             ${facetColumns.status} AS status, r.quantity
      FROM (
        SELECT r.idSystem, r.idConfig, r.isActive, COUNT(*) AS quantity
        FROM pricing_ranges r ${query.systemName ? systemJoin : Prisma.empty} ${where(textFilters)}
        GROUP BY r.idSystem, r.idConfig, r.isActive
      ) r ${catalogJoins}
    )
    SELECT ${concatHint} 'total' AS kind,
           CAST(COALESCE(SUM(quantity), 0) AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci AS value
    FROM combinations ${facetWhere()}
    UNION ALL ${Prisma.join(optionQueries, " UNION ALL ")}`);

  const total = Number(metadata.find(({ kind }) => kind === "total")!.value);
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(query.page ?? 1, totalPages);
  const totalUnfiltered = filters.length ? await tx.pricingRange.count() : total;
  const options: Record<Facet, string[]> = { productName: [], brandName: [], configConf: [], status: [] };
  for (const { kind, value } of metadata) if (kind !== "total") options[kind].push(value);
  for (const key of facets) options[key].sort((a, b) => a.localeCompare(b));

  const rows = total ? await tx.$queryRaw<PageRow[]>(Prisma.sql`
    SELECT ${concatHint} r.id, r.code, product.name AS productName, brand.name AS brandName,
           s.name AS systemName, config.conf AS configConf, r.isActive,
           r.minWidthIn, r.maxWidthIn, r.minHeightIn, r.maxHeightIn,
           r.minWidthInclusive, r.maxWidthInclusive, r.minHeightInclusive, r.maxHeightInclusive,
           (SELECT COUNT(*) FROM pricing_range_rules rr WHERE rr.rangeId = r.id) AS ruleCount
    FROM (
      SELECT r.id FROM pricing_ranges r
      ${query.systemName || query.brandName || query.productName ? systemJoin : Prisma.empty}
      ${query.brandName ? brandJoin : Prisma.empty}
      ${query.productName ? productJoin : Prisma.empty}
      ${query.configConf ? configJoin : Prisma.empty}
      ${where(filters)} ORDER BY ${rowOrder}
      LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}
    ) pageRows JOIN pricing_ranges r ON r.id = pageRows.id ${catalogJoins}
    ORDER BY ${rowOrder}`) : [];

  const items = rows.map((row) => ({
    ...row,
    minWidthIn: row.minWidthIn?.toFixed() ?? null,
    maxWidthIn: row.maxWidthIn?.toFixed() ?? null,
    minHeightIn: row.minHeightIn?.toFixed() ?? null,
    maxHeightIn: row.maxHeightIn?.toFixed() ?? null,
    minWidthInclusive: Boolean(row.minWidthInclusive),
    maxWidthInclusive: Boolean(row.maxWidthInclusive),
    minHeightInclusive: Boolean(row.minHeightInclusive),
    maxHeightInclusive: Boolean(row.maxHeightInclusive),
    isActive: Boolean(row.isActive),
    ruleCount: Number(row.ruleCount),
  }));
  return { items, page, pageSize: PAGE_SIZE, total, totalUnfiltered, totalPages, facets: options };
}
