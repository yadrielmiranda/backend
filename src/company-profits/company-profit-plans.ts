import {
  BadRequestException, Body, ConflictException, Controller, Get, Injectable, Logger, Param, ParseIntPipe,
  Post, Req, ServiceUnavailableException,
} from '@nestjs/common';
import { type CompanyProfitPlan, Prisma } from '@prisma/client';
import { Transform } from 'class-transformer';
import { Equals, IsInt, IsUUID, Max, Min, ValidateIf } from 'class-validator';
import { isDeepStrictEqual } from 'node:util';
import { Roles } from '@/auth/roles.decorator';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { PrismaService } from '@/prisma/prisma.service';
import { recoverCompanyProfitReceipts } from './company-profit-recovery';
import { companyProfitPartnerRoles } from './company-profit-accounts';

const baseRates = { materialImpactBps: 5000, authenticYadrielBps: 5000, installationImpactBps: 10000 } as const;

// Keep the display projection out of the persisted plan and its idempotency snapshot.
export function profitDisplayRules(plan: Pick<CompanyProfitPlan, keyof typeof baseRates>) {
  return {
    materialImpactBps: plan.materialImpactBps,
    materialAuthenticBps: 10000 - plan.materialImpactBps,
    authenticYadrielBps: plan.authenticYadrielBps,
    authenticAnthonyBps: 10000 - plan.authenticYadrielBps,
    installationImpactBps: plan.installationImpactBps,
  };
}

function invalid(code: string) { return new BadRequestException({ code, message: code }); }
function conflict(code: string) { return new ConflictException({ code, message: code }); }
function missingSchema() {
  return new ServiceUnavailableException({ code: 'PLAN_EDITOR_SCHEMA_PENDING', message: 'PLAN_EDITOR_SCHEMA_PENDING' });
}

// Preserve the submitted JSON number. Global implicit conversion would also accept booleans.
const jsonNumber = () => Transform(({ obj, key }) => obj[key]);
const whenProvided = () => ValidateIf((_object, value) => value !== undefined);

class AccountSelectionDto {
  @IsUUID('4') requestKey: string;
  @jsonNumber() @IsInt() @Min(1) @Max(2147483647) yadrielUserId: number;
  @jsonNumber() @IsInt() @Min(1) @Max(2147483647) anthonyUserId: number;
}

class SaveAccountsDto extends AccountSelectionDto {
  @Equals(undefined) materialImpactBps?: never;
  @Equals(undefined) authenticYadrielBps?: never;
  @Equals(undefined) installationImpactBps?: never;
  @Equals(undefined) localDateTime?: never;
  @Equals(undefined) effectiveAt?: never;
}

class SaveDraftDto extends AccountSelectionDto {
  @whenProvided() @jsonNumber() @IsInt() @Min(0) @Max(10000) materialImpactBps?: number;
  @whenProvided() @jsonNumber() @IsInt() @Min(0) @Max(10000) authenticYadrielBps?: number;
  @whenProvided() @jsonNumber() @IsInt() @Min(10000) @Max(10000) installationImpactBps?: number;
  @whenProvided() @jsonNumber() @IsInt() @Min(1) @Max(2147483647) draftId?: number;
  @whenProvided() @jsonNumber() @IsInt() @Min(1) @Max(2147483647) revision?: number;
}

class PublishDraftDto {
  @IsUUID('4') requestKey: string;
  @jsonNumber() @IsInt() @Min(1) @Max(2147483647) revision: number;
  @ValidateIf((_object, value) => value !== null) @jsonNumber() @IsInt() @Min(1) @Max(2147483647)
  expectedLatestPlanId: number | null;
  // An admin tab left open across deployment must not silently turn a scheduled
  // confirmation into an immediate one when the global validation pipe strips extras.
  @Equals(undefined) localDateTime?: never;
  @Equals(undefined) effectiveAt?: never;
}

function editorMigrationMissing(error: unknown) {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === 'P2021') return String(error.meta?.table).includes('company_profit_');
  if (error.code === 'P2022') return /materialImpactBps|authenticYadrielBps|installationImpactBps/.test(String(error.meta?.column));
  return error.code === 'P2010' && String(error.meta?.code) === '1146' && String(error.meta?.message).includes('company_profit_');
}

const publishedPlans = {
  validatedAt: { not: null }, OR: [{ enabled: true }, { retiredAt: { not: null } }],
} satisfies Prisma.CompanyProfitPlanWhereInput;

const latestPublished = (db: Prisma.TransactionClient) => db.companyProfitPlan.findFirst({
  where: publishedPlans, orderBy: { version: 'desc' }, select: { id: true },
});

const planAt = (db: Prisma.TransactionClient, at: Date) => db.companyProfitPlan.findFirst({
  where: { validatedAt: { not: null }, effectiveAt: { lte: at }, OR: [{ enabled: true, retiredAt: null }, { retiredAt: { gt: at } }] },
  orderBy: [{ effectiveAt: 'desc' }, { version: 'desc' }],
});

async function checkAccounts(db: Prisma.TransactionClient, yadriel: number, anthony: number) {
  if (yadriel === anthony) throw invalid('PLAN_ACCOUNTS_INVALID');
  // Hold the selected accounts and their roles through commit, including publication revalidation.
  const rows = await db.$queryRaw<{ id: number }[]>`SELECT u.id FROM \`User\` u
    JOIN \`Role\` r ON r.id = u.idRole WHERE u.id IN (${yadriel}, ${anthony})
    AND u.isActive = TRUE AND u.deletedAt IS NULL AND r.name IN (${Prisma.join(companyProfitPartnerRoles)})
    ORDER BY u.id LOCK IN SHARE MODE`;
  if (rows.length !== 2) throw invalid('PLAN_ACCOUNTS_INVALID');
}

function snapshot(value: object): Prisma.InputJsonObject {
  // Both the initial reply and an idempotent retry return the same immutable JSON result.
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonObject;
}

type ActionResult = { draftId: number; planId?: number; result: Prisma.InputJsonObject } |
  { unchanged: true; result: Prisma.InputJsonObject };
type Enrollment = { cutoffAt: Date; firstConfirmedPlanId: number | null };

@Injectable()
export class CompanyProfitPlanService {
  private readonly logger = new Logger(CompanyProfitPlanService.name);
  constructor(private readonly prisma: PrismaService) {}

  async editor() {
    try {
      return await this.prisma.$transaction(async db => {
        const [drafts, accounts, latest, enrollment] = await Promise.all([
          db.companyProfitPlanDraft.findMany({ where: { publishedPlanId: null }, orderBy: { id: 'desc' } }),
          db.user.findMany({ where: { isActive: true, deletedAt: null, role: { name: { in: companyProfitPartnerRoles } } },
            select: { id: true, username: true, firstName: true, lastName: true, role: { select: { name: true } } },
            orderBy: [{ username: 'asc' }, { id: 'asc' }] }),
          latestPublished(db),
          db.companyProfitEnrollment.findUnique({ where: { id: 1 } }),
        ]);
        if (!enrollment) return { drafts: [], accounts: [], latestPublishedPlanId: null, schemaPending: true };
        return { drafts, accounts: accounts.map(a => ({ ...a, role: a.role.name })), latestPublishedPlanId: latest?.id ?? null,
          firstConfirmedPlanId: enrollment.firstConfirmedPlanId, initialRules: profitDisplayRules(baseRates) };
      });
    } catch (error) {
      if (!editorMigrationMissing(error)) throw error;
      return { drafts: [], accounts: [], latestPublishedPlanId: null, schemaPending: true };
    }
  }

  private async change(action: 'ACCOUNTS_SAVED' | 'DRAFT_SAVED' | 'PUBLISHED', actorId: number, key: string, payload: Prisma.InputJsonObject,
    work: (db: Prisma.TransactionClient, enrollment: Enrollment) => Promise<ActionResult>) {
    try {
      return await this.prisma.$transaction(async db => {
        const mutex = await db.$queryRaw<{ id: number }[]>`SELECT id FROM company_profit_plan_lock WHERE id = 1 FOR UPDATE`;
        if (mutex.length !== 1) throw missingSchema();
        const enrollment = await db.companyProfitEnrollment.findUnique({ where: { id: 1 } });
        if (!enrollment) throw missingSchema();
        const prior = await db.companyProfitPlanAction.findUnique({ where: { requestKey: key } });
        if (prior) {
          if (prior.action !== action || prior.actorId !== actorId || !isDeepStrictEqual(prior.payload, payload))
            throw conflict('PLAN_REQUEST_CONFLICT');
          return prior.result;
        }
        if (enrollment.firstConfirmedPlanId == null && action !== 'ACCOUNTS_SAVED') throw conflict('PLAN_ACCOUNTS_REQUIRED');
        const change = await work(db, enrollment);
        if ('unchanged' in change) return change.result;
        await db.companyProfitPlanAction.create({ data: {
          action, actorId, requestKey: key, payload, draftId: change.draftId, planId: change.planId, result: change.result,
        } });
        return change.result;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15000 });
    } catch (error) {
      if (editorMigrationMissing(error)) throw missingSchema();
      throw error;
    }
  }

  async saveAccounts(dto: SaveAccountsDto, actorId: number) {
    const accounts = { yadrielUserId: dto.yadrielUserId, anthonyUserId: dto.anthonyUserId };
    const saved = await this.change('ACCOUNTS_SAVED', actorId, dto.requestKey, accounts, async (db, enrollment) => {
      if (enrollment.firstConfirmedPlanId != null) {
        const plan = await db.companyProfitPlan.findUniqueOrThrow({ where: { id: enrollment.firstConfirmedPlanId } });
        if (plan.yadrielUserId !== accounts.yadrielUserId || plan.anthonyUserId !== accounts.anthonyUserId)
          throw conflict('PLAN_ACCOUNTS_ALREADY_SAVED');
        const original = await db.companyProfitPlanAction.findFirst({ where: { planId: plan.id, action: 'ACCOUNTS_SAVED' },
          select: { result: true } });
        return { unchanged: true, result: original ? original.result as Prisma.InputJsonObject : snapshot(plan) };
      }
      await checkAccounts(db, accounts.yadrielUserId, accounts.anthonyUserId);
      const at = enrollment.cutoffAt;
      const covering = await planAt(db, at);
      let plan = covering;
      if (!covering || covering.yadrielUserId !== accounts.yadrielUserId || covering.anthonyUserId !== accounts.anthonyUserId ||
          covering.ruleVersion !== 1 || covering.materialImpactBps !== baseRates.materialImpactBps ||
          covering.authenticYadrielBps !== baseRates.authenticYadrielBps || covering.installationImpactBps !== baseRates.installationImpactBps) {
        const next = await db.companyProfitPlan.findFirst({ where: { ...publishedPlans, effectiveAt: { gt: at } },
          orderBy: { effectiveAt: 'asc' }, select: { effectiveAt: true } });
        const { _max } = await db.companyProfitPlan.aggregate({ _max: { version: true } });
        const [{ validatedAt }] = await db.$queryRaw<{ validatedAt: Date }[]>`SELECT UTC_TIMESTAMP(3) AS validatedAt`;
        // If a legacy interval covers the cutoff, the base serves only as the explicit
        // fallback for gaps. Otherwise its first interval ends where the next legacy one begins.
        plan = await db.companyProfitPlan.create({ data: { ...accounts, ...baseRates, ruleVersion: 1, version: (_max.version ?? 0) + 1,
          enabled: true, validatedAt, effectiveAt: at, retiredAt: covering ? at : next?.effectiveAt } });
      }
      // The existing audit table references a terms snapshot. Link it in its final state
      // inside this transaction; an admin's previously saved drafts remain independent.
      const existing = await db.companyProfitPlanDraft.findUnique({ where: { publishedPlanId: plan.id }, select: { id: true } });
      const record = existing ?? await db.companyProfitPlanDraft.create({ data: { ...accounts, ...baseRates, publishedPlanId: plan.id },
        select: { id: true } });
      await db.companyProfitEnrollment.update({ where: { id: 1 }, data: { firstConfirmedPlanId: plan.id } });
      return { draftId: record.id, planId: plan.id, result: snapshot(plan) };
    });
    await this.recoverPending();
    return saved;
  }

  save(dto: SaveDraftDto, actorId: number) {
    if ((dto.draftId == null) !== (dto.revision == null)) throw invalid('PLAN_DRAFT_STALE');
    // Prisma applies the published defaults on creation and preserves omitted fields on edit.
    const terms = { yadrielUserId: dto.yadrielUserId, anthonyUserId: dto.anthonyUserId,
      materialImpactBps: dto.materialImpactBps, authenticYadrielBps: dto.authenticYadrielBps,
      installationImpactBps: dto.installationImpactBps };
    const payload = snapshot({ ...terms, draftId: dto.draftId ?? null, revision: dto.revision ?? null });
    return this.change('DRAFT_SAVED', actorId, dto.requestKey, payload, async db => {
      await checkAccounts(db, terms.yadrielUserId, terms.anthonyUserId);
      if (dto.draftId != null) {
        const prior = await db.companyProfitPlanDraft.findUnique({ where: { id: dto.draftId } });
        if (!prior || prior.publishedPlanId != null || prior.revision !== dto.revision) throw conflict('PLAN_DRAFT_STALE');
      }
      const draft = dto.draftId == null ? await db.companyProfitPlanDraft.create({ data: terms }) :
        await db.companyProfitPlanDraft.update({ where: { id: dto.draftId }, data: { ...terms, revision: { increment: 1 } } });
      return { draftId: draft.id, result: snapshot(draft) };
    });
  }

  async publish(draftId: number, dto: PublishDraftDto, actorId: number) {
    const { revision, expectedLatestPlanId } = dto;
    const payload = { draftId, revision, expectedLatestPlanId };
    const published = await this.change('PUBLISHED', actorId, dto.requestKey, payload, async db => {
      const draft = await db.companyProfitPlanDraft.findUnique({ where: { id: draftId } });
      if (!draft || draft.publishedPlanId != null || draft.revision !== revision) throw conflict('PLAN_DRAFT_STALE');
      const latest = await latestPublished(db);
      if ((latest?.id ?? null) !== expectedLatestPlanId) throw conflict('PLAN_PUBLICATION_STALE');
      await checkAccounts(db, draft.yadrielUserId, draft.anthonyUserId);
      const [{ validatedAt }] = await db.$queryRaw<{ validatedAt: Date }[]>`SELECT UTC_TIMESTAMP(3) AS validatedAt`;
      const previous = await planAt(db, validatedAt);
      const next = await db.companyProfitPlan.findFirst({ where: { ...publishedPlans, effectiveAt: { gt: validatedAt } },
        orderBy: { effectiveAt: 'asc' }, select: { effectiveAt: true } });
      if (previous) await db.companyProfitPlan.update({ where: { id: previous.id }, data: { retiredAt: validatedAt } });
      const { _max } = await db.companyProfitPlan.aggregate({ _max: { version: true } });
      const plan = await db.companyProfitPlan.create({ data: {
        version: (_max.version ?? 0) + 1, ruleVersion: 1, enabled: true, validatedAt, effectiveAt: validatedAt, retiredAt: next?.effectiveAt,
        yadrielUserId: draft.yadrielUserId, anthonyUserId: draft.anthonyUserId, materialImpactBps: draft.materialImpactBps,
        authenticYadrielBps: draft.authenticYadrielBps, installationImpactBps: draft.installationImpactBps,
      } });
      await db.companyProfitPlanDraft.update({ where: { id: draftId }, data: { publishedPlanId: plan.id } });
      return { draftId, planId: plan.id, result: snapshot(plan) };
    });
    await this.recoverPending();
    return published;
  }

  private async recoverPending() {
    // Release the publication mutex before locking orders. An idempotent replay
    // retries this work if the process stopped immediately after the version committed.
    try { await recoverCompanyProfitReceipts(this.prisma); }
    catch (error) {
      this.logger.error('Plan publication committed. Pending receipt reconciliation will be retried.', error);
    }
  }
}

@Controller('company-profits/plans')
@Roles('admin')
export class CompanyProfitPlanController {
  constructor(private readonly service: CompanyProfitPlanService) {}
  @Get('editor')
  editor() { return this.service.editor(); }
  @Post('accounts')
  saveAccounts(@Body() dto: SaveAccountsDto, @Req() req: { user: AuthUser }) { return this.service.saveAccounts(dto, req.user.id); }
  @Post('drafts')
  save(@Body() dto: SaveDraftDto, @Req() req: { user: AuthUser }) { return this.service.save(dto, req.user.id); }
  @Post('drafts/:id/publish')
  publish(@Param('id', ParseIntPipe) id: number, @Body() dto: PublishDraftDto, @Req() req: { user: AuthUser }) {
    return this.service.publish(id, dto, req.user.id);
  }
}
