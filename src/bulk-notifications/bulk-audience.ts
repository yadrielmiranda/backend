import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isEmail } from 'class-validator';
import { networkAccessBlocked, networkParentSelect } from '@/dealer-network/network-access';
import { referralRole } from '@/referrals/referral-terms';
import { supportsSmsPhone } from '@/sms/sms-phone-support';
import { hasActiveServiceSmsConsent } from '@/sms/sms-recipient-policy';

export const bulkRoles = ['CLIENT', 'DEALER', 'SUBDEALER', 'DISTRIBUTOR'] as const;
export type BulkRole = typeof bulkRoles[number];
export type BulkPurpose = 'SERVICE' | 'PROMOTION';
export type BulkChannel = 'EMAIL' | 'SMS';
type RoleSelection = { mode: 'NONE' | 'ALL' | 'SELECTED'; userIds: number[] };
export type BulkAudience = Record<BulkRole, RoleSelection>;
export type BulkRecipient = { userId: number; channel: BulkChannel; destination: string };
export type BulkExclusion = 'INACTIVE' | 'ROLE_CHANGED' | 'INVALID_DESTINATION'
  | 'SMS_STOP' | 'NO_SERVICE_CONSENT' | 'NO_PROMOTION_CONSENT' | 'DUPLICATE' | 'NOT_REVIEWED';
type ChannelSummary = { eligible: number; excluded: number; reasons: Partial<Record<BulkExclusion, number>> };
export type BulkSummary = { selected: number; eligibleUsers: number; excludedUsers: number; overlap: number;
  channels: Partial<Record<BulkChannel, ChannelSummary>> };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const validId = (id: unknown): id is number => typeof id === 'number' && Number.isInteger(id) && id > 0 && id <= 2147483647;
const validRole = (role: unknown): role is BulkRole => bulkRoles.some(r => r === role);

export function parseBulkAudience(value: unknown): BulkAudience {
  if (!isRecord(value) || Object.keys(value).some(key => !validRole(key))) throw new BadRequestException('Invalid audience.');
  const result = {} as BulkAudience;
  for (const role of bulkRoles) {
    const rule = value[role] === undefined ? { mode: 'NONE', userIds: [] } : value[role];
    if (!isRecord(rule) || Object.keys(rule).some(key => key !== 'mode' && key !== 'userIds')) throw new BadRequestException('Invalid audience selection.');
    const { mode, userIds } = rule;
    if ((mode !== 'NONE' && mode !== 'ALL' && mode !== 'SELECTED') || !Array.isArray(userIds) ||
        !userIds.every(validId) || (mode !== 'SELECTED' && userIds.length)) throw new BadRequestException('Invalid audience selection.');
    result[role] = { mode, userIds: [...new Set(userIds)].sort((a, b) => a - b) };
  }
  return result;
}

// Mirror the portal's referralRole network depth in the database so ALL and search are paginated by exact role.
function roleWhere(role: BulkRole): Prisma.UserWhereInput {
  if (role === 'CLIENT') return { role: { name: 'client' } };
  const dealer = { role: { name: 'dealer' } };
  if (role === 'DEALER') return { ...dealer, parentDealerId: null };
  return { ...dealer, parentDealer: { is: { parentDealerId: role === 'SUBDEALER' ? null : { not: null } } } };
}

export async function searchBulkUsers(db: Prisma.TransactionClient, role: unknown, query: unknown = '', after?: unknown) {
  const cursor = after == null ? undefined : typeof after === 'number' ? after :
    typeof after === 'string' && /^[1-9]\d*$/.test(after) ? Number(after) : NaN;
  if (!validRole(role) || typeof query !== 'string' || query.length > 254 || (cursor != null && !validId(cursor)))
    throw new BadRequestException('Invalid audience search.');
  // Prisma translates contains to LIKE on MySQL. Treat wildcard characters in names and emails literally.
  const terms = query.trim().split(/\s+/).filter(Boolean).map(term => term.replace(/[\\%_]/g, '\\$&'));
  const take = 25;
  const rows = await db.user.findMany({
    where: { ...roleWhere(role), deletedAt: null, ...(cursor == null ? {} : { id: { gt: cursor } }),
      AND: terms.map(term => ({ OR: [{ username: { contains: term } }, { firstName: { contains: term } },
        { lastName: { contains: term } }, { email: { contains: term } }] })) },
    orderBy: { id: 'asc' }, take: take + 1, select: { id: true, firstName: true, lastName: true, username: true },
  });
  return { users: rows.slice(0, take).map(({ id, firstName, lastName, username }) => ({
    id, name: [firstName, lastName].filter(Boolean).join(' '), username,
  })), nextCursor: rows.length > take ? rows[take - 1].id : null };
}

const recipientSelect = {
  id: true, role: { select: { name: true } }, parentDealerId: true, parentDealer: { select: networkParentSelect }, dealerMode: true,
  isActive: true, deletedAt: true, phone: true, email: true,
  smsConsent: { select: { phone: true, enabled: true, consentedAt: true, revokedAt: true, consentVersion: true, consentText: true,
    promotionsEnabled: true, promotionsConsentedAt: true, promotionsRevokedAt: true, promotionsConsentVersion: true, promotionsConsentText: true } },
  smsConsentEvents: { where: { category: 'PROMOTIONAL' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1,
    select: { action: true, phone: true, consentVersion: true, consentText: true, createdAt: true } },
  registrationConsent: { select: { promotionalSmsAccepted: true, phone: true, consentVersion: true, consentText: true, createdAt: true } },
} satisfies Prisma.UserSelect;
type LoadedAccount = Prisma.UserGetPayload<{ select: typeof recipientSelect }>;
type ConsentFields = 'smsConsent' | 'smsConsentEvents' | 'registrationConsent';
type RecipientAccount = Omit<LoadedAccount, ConsentFields> & Partial<Pick<LoadedAccount, ConsentFields>>;

function roleFor(user: RecipientAccount): BulkRole | null {
  switch (referralRole(user)) {
    case 'DEALER_INTERNAL': case 'DEALER_EXTERNAL': return 'DEALER';
    case 'SUBDEALER_INTERNAL': case 'SUBDEALER_EXTERNAL': return 'SUBDEALER';
    case 'CLIENT': return 'CLIENT';
    case 'DISTRIBUTOR': return 'DISTRIBUTOR';
    default: return null;
  }
}

function hasPromotionPermission(user: RecipientAccount) {
  const grant = user.smsConsent;
  if (!grant?.promotionsEnabled || !grant.promotionsConsentedAt || !grant.promotionsConsentVersion?.trim()
      || !grant.promotionsConsentText?.trim() || grant.promotionsRevokedAt || grant.phone !== user.phone) return false;
  const event = user.smsConsentEvents?.[0];
  if (event) return event.action === 'OPT_IN' && event.phone === grant.phone &&
    +event.createdAt === +grant.promotionsConsentedAt && event.consentVersion === grant.promotionsConsentVersion &&
    event.consentText === grant.promotionsConsentText;

  // The migration could copy an explicit SMS promotion choice made before categorized events existed.
  // Only accept the original matching affirmative choice and the actual promotional SMS disclosure.
  const original = user.registrationConsent;
  if (!original?.promotionalSmsAccepted || original.phone !== grant.phone || +original.createdAt !== +grant.promotionsConsentedAt ||
      original.consentVersion !== grant.promotionsConsentVersion || original.consentText !== grant.promotionsConsentText) return false;
  try {
    const proof = JSON.parse(original.consentText);
    const disclosure = proof?.program?.registration?.promotionsConsentText;
    return proof?.source === 'REGISTRATION' && proof.promotionsConsent === true && typeof disclosure === 'string' &&
      /promotional SMS/i.test(disclosure);
  } catch { return false; }
}

function emailDestination(email: string | null) {
  const normalized = email?.trim().toLowerCase();
  return normalized && isEmail(normalized) ? normalized : null;
}

function classify(user: RecipientAccount, channel: BulkChannel, purpose: BulkPurpose, blocked: Set<string>):
  { destination: string } | { reason: BulkExclusion } {
  if (networkAccessBlocked(user)) return { reason: 'INACTIVE' };
  if (channel === 'EMAIL') {
    const destination = emailDestination(user.email);
    return destination ? { destination } : { reason: 'INVALID_DESTINATION' };
  }
  if (!supportsSmsPhone(user.phone)) return { reason: 'INVALID_DESTINATION' };
  if (blocked.has(user.phone)) return { reason: 'SMS_STOP' };
  if (purpose === 'SERVICE' && !hasActiveServiceSmsConsent({ phone: user.phone, isActive: user.isActive, deletedAt: user.deletedAt,
    smsConsent: user.smsConsent ?? null })) return { reason: 'NO_SERVICE_CONSENT' };
  if (purpose === 'PROMOTION' && !hasPromotionPermission(user)) return { reason: 'NO_PROMOTION_CONSENT' };
  return { destination: user.phone };
}

/** Read-only evaluation. The caller owns the transaction and restricts dispatch to its reviewed destinations. */
export async function resolveBulkAudience(db: Prisma.TransactionClient, audience: BulkAudience, purpose: BulkPurpose,
  channels: BulkChannel[], wasReviewed?: (recipient: BulkRecipient) => boolean, reviewedUserIds: Iterable<number> = []) {
  if (!['SERVICE', 'PROMOTION'].includes(purpose) || channels.some(channel => channel !== 'EMAIL' && channel !== 'SMS') ||
      new Set(channels).size !== channels.length) throw new BadRequestException('Invalid purpose or channels.');
  const summary: BulkSummary = { selected: 0, eligibleUsers: 0, excludedUsers: 0, overlap: 0, channels: {} };
  for (const channel of channels) summary.channels[channel] = { eligible: 0, excluded: 0, reasons: {} };
  const remaining = new Set(bulkRoles.flatMap(role => audience[role].userIds));
  // The ALL query no longer finds a reviewed account that moved out of its role or was deleted.
  // Retain its ID for the normal identity/role check so the final exclusions explain the loss.
  for (const id of reviewedUserIds) remaining.add(id);
  const selected = new Map(bulkRoles.map(role => [role, new Set(audience[role].userIds)]));
  const eligible: BulkRecipient[] = [];
  const unique = new Set<string>();
  const sms = channels.includes('SMS');
  const promotion = sms && purpose === 'PROMOTION';
  const select = { ...recipientSelect, smsConsent: sms && recipientSelect.smsConsent,
    smsConsentEvents: promotion && recipientSelect.smsConsentEvents, registrationConsent: promotion && recipientSelect.registrationConsent };
  function exclude(channel: BulkChannel, reason: BulkExclusion) {
    const counts = summary.channels[channel]!;
    counts.excluded++;
    counts.reasons[reason] = (counts.reasons[reason] ?? 0) + 1;
  }
  function missing() {
    summary.selected++;
    summary.excludedUsers++;
    for (const channel of channels) exclude(channel, 'ROLE_CHANGED');
  }
  async function evaluate(rows: RecipientAccount[]) {
    const phones = sms ? rows.map(u => u.phone).filter(supportsSmsPhone) : [];
    const blocks = phones.length ? await db.smsPhoneBlock.findMany({ where: { phone: { in: phones } }, select: { phone: true } }) : [];
    const blocked = new Set(blocks.map(b => b.phone));
    for (const user of rows) {
      remaining.delete(user.id);
      const role = roleFor(user);
      if (!role || (audience[role].mode !== 'ALL' && !selected.get(role)!.has(user.id))) { missing(); continue; }
      summary.selected++;
      let received = 0;
      for (const channel of channels) {
        const result = classify(user, channel, purpose, blocked);
        if ('reason' in result) { exclude(channel, result.reason); continue; }
        const candidate = { channel, userId: user.id, destination: result.destination };
        const key = channel + ':' + result.destination;
        if (unique.has(key)) { exclude(channel, 'DUPLICATE'); continue; }
        if (wasReviewed && !wasReviewed(candidate)) { exclude(channel, 'NOT_REVIEWED'); continue; }
        unique.add(key);
        eligible.push(candidate);
        summary.channels[channel]!.eligible++;
        received++;
      }
      if (received) summary.eligibleUsers++;
      else summary.excludedUsers++;
      if (received > 1) summary.overlap++;
    }
  }
  const pageSize = 200;
  const all = bulkRoles.filter(role => audience[role].mode === 'ALL').map(roleWhere);
  if (all.length) {
    let after = 0;
    for (;;) {
      const rows = await db.user.findMany({ where: { id: { gt: after }, OR: all },
        select, orderBy: { id: 'asc' }, take: pageSize });
      await evaluate(rows);
      if (rows.length < pageSize) break;
      after = rows[rows.length - 1].id;
    }
  }
  const ids = [...remaining].sort((a, b) => a - b);
  for (let start = 0; start < ids.length; start += pageSize) {
    await evaluate(await db.user.findMany({ where: { id: { in: ids.slice(start, start + pageSize) } },
      select, orderBy: { id: 'asc' } }));
  }
  for (const _id of remaining) missing();
  return { summary, eligible };
}

/** A confirmed self-test is an admin's own simulated preview, outside audience consent and counts. */
export async function ownBulkTestDestination(db: Prisma.TransactionClient, adminId: number, channel: BulkChannel, purpose?: BulkPurpose) {
  const user = await db.user.findUnique({ where: { id: adminId }, select: { role: { select: { name: true } },
    isActive: true, deletedAt: true, email: true, phone: true,
    smsConsent: { select: { phone: true, revokedAt: true, promotionsRevokedAt: true } } } });
  if (!user?.isActive || user.deletedAt || user.role.name !== 'admin') return null;
  if (channel === 'EMAIL') return emailDestination(user.email);
  if (channel !== 'SMS' || !supportsSmsPhone(user.phone)) return null;
  if (user.smsConsent?.phone === user.phone &&
      ((purpose !== 'PROMOTION' && user.smsConsent.revokedAt) || (purpose !== 'SERVICE' && user.smsConsent.promotionsRevokedAt))) return null;
  if (await db.smsPhoneBlock.findUnique({ where: { phone: user.phone }, select: { phone: true } })) return null;
  return user.phone;
}
