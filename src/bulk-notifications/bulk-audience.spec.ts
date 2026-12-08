import { parseBulkAudience, resolveBulkAudience, searchBulkUsers, ownBulkTestDestination } from './bulk-audience';

const at = new Date('2026-12-01T10:00:00Z');
const phone = '+13055550123';
const proof = JSON.stringify({ source: 'PROFILE', channel: 'SMS' });

function account(id: number, contact = phone) {
  return {
    id, username: 'example' + id, firstName: 'Example', lastName: String(id), role: { name: 'client' }, dealerMode: null,
    parentDealer: null, parentDealerId: null, email: 'example' + id + '@example.test', phone: contact, isActive: true,
    deletedAt: null, smsConsent: { phone: contact, enabled: true, revokedAt: null, consentText: proof, consentVersion: 'service',
      consentedAt: at, promotionsEnabled: true, promotionsRevokedAt: null, promotionsConsentedAt: at,
      promotionsConsentText: proof, promotionsConsentVersion: 'promotion' },
    smsConsentEvents: [{ phone: contact, action: 'OPT_IN', createdAt: at, consentText: proof, consentVersion: 'promotion' }],
    registrationConsent: null,
  };
}

function fixture(rows: any[], blocks: string[] = []) {
  const findMany = jest.fn(async (options: any) => {
    const ids = options.where.id;
    return rows.filter(user => ids.in ? ids.in.includes(user.id) : user.id > ids.gt).slice(0, options.take);
  });
  const db = { user: { findMany, findUnique: jest.fn(async ({ where }) => rows.find(u => u.id === where.id)) },
    smsPhoneBlock: { findMany: jest.fn(async ({ where }) => blocks.filter(p => where.phone.in.includes(p)).map(phone => ({ phone }))),
      findUnique: jest.fn(async ({ where }) => blocks.includes(where.phone) ? { phone: where.phone } : null) } };
  return { db: db as any, findMany };
}

const clients = parseBulkAudience({ CLIENT: { mode: 'ALL', userIds: [] } });

describe('bulk audience evaluation', () => {
  it('counts each destination once and accounts for exclusions separately in both channels', async () => {
    const inactive = { ...account(3), isActive: false };
    const users = [{ ...account(1), email: ' Accounts@Example.test ' }, { ...account(2), email: 'accounts@example.test' }, inactive];
    const { db } = fixture(users);
    const { summary, eligible } = await resolveBulkAudience(db, clients, 'SERVICE', ['EMAIL', 'SMS']);
    expect(eligible).toEqual([{ userId: 1, channel: 'EMAIL', destination: 'accounts@example.test' },
      { userId: 1, channel: 'SMS', destination: phone }]);
    expect(summary).toEqual({ selected: 3, eligibleUsers: 1, overlap: 1, excludedUsers: 2, channels: {
      EMAIL: { eligible: 1, excluded: 2, reasons: { DUPLICATE: 1, INACTIVE: 1 } },
      SMS: { eligible: 1, excluded: 2, reasons: { DUPLICATE: 1, INACTIVE: 1 } },
    } });
    const confirmed = await resolveBulkAudience(db, clients, 'SERVICE', ['EMAIL', 'SMS'], c => c.userId === 1);
    expect(confirmed).toEqual({ summary, eligible });
    const blocked = await resolveBulkAudience(fixture(users, [phone]).db, clients, 'SERVICE', ['EMAIL', 'SMS']);
    expect(blocked.summary.channels.SMS.reasons).toEqual({ SMS_STOP: 2, INACTIVE: 1 });
    expect(blocked.eligible).toEqual([{ userId: 1, channel: 'EMAIL', destination: 'accounts@example.test' }]);
    expect(blocked.summary.overlap).toBe(0);
  });

  it('revalidates current permission, blocks shared STOP, and requires proof of a separate promotional opt-in', async () => {
    const first = account(1);
    const second = account(2, '+13055550124');
    const vague = { ...account(3, '+13055550127'), smsConsentEvents: [] };
    first.smsConsent.promotionsEnabled = false;
    second.smsConsent.enabled = false;
    const { db } = fixture([first, second, vague]);
    expect((await resolveBulkAudience(db, clients, 'SERVICE', ['SMS'])).eligible.map(c => c.userId)).toEqual([1, 3]);
    expect((await resolveBulkAudience(db, clients, 'PROMOTION', ['SMS'])).eligible.map(c => c.userId)).toEqual([2]);
    second.smsConsent.promotionsRevokedAt = at;
    const revoked = await resolveBulkAudience(db, clients, 'PROMOTION', ['SMS'], () => true);
    expect(revoked.eligible).toEqual([]);
    expect(revoked.summary.channels.SMS.reasons.NO_PROMOTION_CONSENT).toBe(3);
  });

  it('honors attributable migrated SMS promotion evidence and evaluates the email address independently', async () => {
    const text = JSON.stringify({ source: 'REGISTRATION', promotionsConsent: true,
      program: { registration: { promotionsConsentText: 'I would also like to receive promotional SMS and emails.' } } });
    const user = account(1);
    Object.assign(user, { smsConsentEvents: [], registrationConsent: { phone, consentVersion: 'promotion',
      consentText: text, createdAt: at, promotionalSmsAccepted: true, promotionalEmailAccepted: true } });
    user.smsConsent.promotionsConsentText = text;
    const { db } = fixture([user]);
    const checked = await resolveBulkAudience(db, clients, 'PROMOTION', ['EMAIL', 'SMS']);
    expect(checked.eligible.map(c => c.channel)).toEqual(['EMAIL', 'SMS']);
    user.smsConsent.phone = '+13055550128';
    expect((await resolveBulkAudience(db, clients, 'PROMOTION', ['SMS'])).eligible).toEqual([]);
  });

  it('checks valid active email addresses for both purposes, and requires a new review after an address changes', async () => {
    const user = { ...account(1), smsConsent: null, smsConsentEvents: [], email: ' PERSON@example.test ' };
    const invalid = { ...account(2), email: 'invalid address' };
    const { db } = fixture([user, invalid]);
    for (const purpose of ['SERVICE', 'PROMOTION'] as const) {
      const result = await resolveBulkAudience(db, clients, purpose, ['EMAIL']);
      expect(result.eligible).toEqual([{ userId: 1, channel: 'EMAIL', destination: 'person@example.test' }]);
      expect(result.summary.channels.EMAIL).toEqual({ eligible: 1, excluded: 1, reasons: { INVALID_DESTINATION: 1 } });
    }
    user.email = 'changed@example.test';
    const end = await resolveBulkAudience(db, clients, 'PROMOTION', ['EMAIL'], c => c.destination === 'person@example.test', [1]);
    expect(end.eligible).toEqual([]);
    expect(end.summary.channels.EMAIL.reasons).toEqual({ NOT_REVIEWED: 1, INVALID_DESTINATION: 1 });
  });

  it('does not acquire a new destination at dispatch and preserves the reviewed owner of a duplicate', async () => {
    const { db } = fixture([account(1), account(2)]);
    const checked = await resolveBulkAudience(db, clients, 'SERVICE', ['SMS'], c => c.userId === 2 && c.destination === phone);
    expect(checked.summary.channels.SMS.reasons).toEqual({ NOT_REVIEWED: 1 });
    expect(checked.eligible.map(c => c.userId)).toEqual([2]);
  });

  it('normalizes point selections, rejects invalid modes/IDs, and excludes moved or missing accounts', async () => {
    const audience = parseBulkAudience({ DEALER: { mode: 'SELECTED', userIds: [2, 2, 9] } });
    expect(audience.DEALER.userIds).toEqual([2, 9]);
    expect(() => parseBulkAudience({ STAFF: { mode: 'ALL' } })).toThrow();
    expect(() => parseBulkAudience({ CLIENT: { mode: 'ALL', userIds: [1] } })).toThrow();
    expect(() => parseBulkAudience({ CLIENT: { mode: 'SELECTED', userIds: ['1'] } })).toThrow();
    const { db } = fixture([account(2)]);
    expect((await resolveBulkAudience(db, audience, 'SERVICE', ['SMS'])).summary.channels.SMS.reasons).toEqual({ ROLE_CHANGED: 2 });
  });

  it('retains previously eligible ALL users in the final exclusion count after they leave the group', async () => {
    const first = account(1);
    const second = account(2, '+13055550124');
    const review = await resolveBulkAudience(fixture([first, second]).db, clients, 'SERVICE', ['EMAIL', 'SMS']);
    expect(review.eligible).toHaveLength(4);
    const moved = { ...first, role: { name: 'dealer' } };
    const { db, findMany } = fixture([moved]);
    // The ALL query now finds neither ID. A lookup by ID finds only the account whose role changed.
    findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([moved]);
    const ids = review.eligible.map(item => item.userId);
    const end = await resolveBulkAudience(db, clients, 'SERVICE', ['EMAIL', 'SMS'],
      candidate => review.eligible.some(old => old.userId === candidate.userId && old.destination === candidate.destination), ids);
    expect(end.eligible).toEqual([]);
    expect(end.summary).toEqual({ selected: 2, excludedUsers: 2, eligibleUsers: 0, overlap: 0, channels: {
      EMAIL: { eligible: 0, excluded: 2, reasons: { ROLE_CHANGED: 2 } },
      SMS: { eligible: 0, excluded: 2, reasons: { ROLE_CHANGED: 2 } },
    } });
  });

  it('pages ALL by account ID and limits the selected accounts to their own network depth', async () => {
    const { db, findMany } = fixture(Array.from({ length: 201 }, (_, n) => account(n + 1)));
    const audience = parseBulkAudience({ SUBDEALER: { mode: 'ALL', userIds: [] } });
    await resolveBulkAudience(db, audience, 'SERVICE', ['EMAIL']);
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany.mock.calls.map(args => args[0].where)).toEqual([0, 200].map(after => ({ id: { gt: after },
      OR: [{ role: { name: 'dealer' }, parentDealer: { is: { parentDealerId: null } } }] })));
  });

  it('searches contact fields but returns names, usernames and IDs only', async () => {
    const findMany = jest.fn(async () => [account(1)]);
    const result = await searchBulkUsers({ user: { findMany } } as any, 'DISTRIBUTOR', 'example1@example.test');
    expect(result).toEqual({ users: [{ id: 1, name: 'Example 1', username: 'example1' }], nextCursor: null });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      parentDealer: { is: { parentDealerId: { not: null } } },
      AND: [{ OR: expect.arrayContaining([{ email: { contains: 'example1@example.test' } }]) }],
    }) }));
  });

  it('permits only the current admin’s own valid test contact and enforces a STOP or individual withdrawal', async () => {
    const admin = { ...account(1), role: { name: 'admin' } };
    const { db } = fixture([admin, account(2)], [phone]);
    expect(await ownBulkTestDestination(db, 2, 'EMAIL')).toBeNull();
    expect(await ownBulkTestDestination(db, 1, 'EMAIL')).toBe(admin.email);
    expect(await ownBulkTestDestination(db, 1, 'SMS', 'SERVICE')).toBeNull();
    const free = fixture([admin]).db;
    expect(await ownBulkTestDestination(free, 1, 'SMS', 'SERVICE')).toBe(phone);
    admin.smsConsent.promotionsRevokedAt = at;
    expect(await ownBulkTestDestination(free, 1, 'SMS', 'PROMOTION')).toBeNull();
  });
});
