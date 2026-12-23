import { Logger } from '@nestjs/common';
import axios from 'axios';
import { NotificationSmsService } from './notification-sms.service';

jest.mock('axios');
const post = jest.mocked(axios.post);
const account = `AC${'1'.repeat(32)}`;
const key = `SK${'2'.repeat(32)}`;
const messagingService = `MG${'3'.repeat(32)}`;
const messageSid = `SM${'4'.repeat(32)}`;
const phone = '+13055551234';
const acceptedAt = new Date('2026-09-08T12:00:00Z');
const creditReviewKey = 'estimate:104:order-review:credit:admin';

function recipient() {
  return {
    phone,
    isActive: true,
    deletedAt: null as Date | null,
    dealerMode: null as 'EXTERNAL' | 'INTERNAL' | null,
    role: { name: 'client' },
    smsConsent: {
      enabled: true,
      phone,
      consentedAt: acceptedAt,
      revokedAt: null as Date | null,
      consentVersion: 'version',
      consentText: 'accepted service notifications',
    },
  };
}

function fixture() {
  const user = recipient();
  const notification = {
    id: 10,
    recipientId: 7,
    message: 'Your order #190974 is ready.',
    actionUrl: '/orders/20',
    actionLabel: 'Open order',
    dedupeKey: 'order:20:ready',
    isRead: false,
    createdAt: new Date(),
    recipient: user,
  };
  const row = {
    notificationId: 10,
    phone,
    consentedAt: acceptedAt,
    status: 'PENDING',
    attempts: 0,
    nextAttemptAt: new Date(),
    attemptedAt: null as Date | null,
    providerMessageSid: null as string | null,
    errorCode: null as string | null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const values: Record<string, string> = {
    NODE_ENV: 'production',
    TWILIO_ACCOUNT_SID: account,
    TWILIO_API_KEY_SID: key,
    TWILIO_API_KEY_SECRET: 'fake-api-secret',
    TWILIO_AUTH_TOKEN: 'must-not-be-used-to-send',
    TWILIO_MESSAGING_SERVICE_SID: messagingService,
    PUBLIC_FRONTEND_URL: 'https://portal.example.test',
  };
  const config = { get: jest.fn((name: string) => values[name]) };
  const consent = {
    getProgram: jest.fn().mockResolvedValue({ companyName: 'Example Company' }),
    recordProviderChoice: jest.fn().mockResolvedValue(undefined),
  };
  const matches = (where: any) =>
    (!where.status || row.status === where.status) &&
    (!where.notificationId || where.notificationId === row.notificationId) &&
    (where.attempts === undefined || row.attempts === where.attempts) &&
    (!where.nextAttemptAt?.lte ||
      row.nextAttemptAt <= where.nextAttemptAt.lte) &&
    (!where.createdAt?.lt || row.createdAt < where.createdAt.lt) &&
    (!where.attemptedAt?.lt ||
      Boolean(row.attemptedAt && row.attemptedAt < where.attemptedAt.lt));
  const db = {
    user: { findUnique: jest.fn().mockResolvedValue(user) },
    notification: { findUnique: jest.fn().mockResolvedValue(notification) },
    smsPhoneBlock: { findUnique: jest.fn().mockResolvedValue(null) },
    notificationSms: {
      create: jest.fn().mockResolvedValue(row),
      findMany: jest.fn(async ({ where }: any) =>
        matches(where) ? [{ ...row }] : [],
      ),
      // Simula las condiciones atómicas de updateMany, compartidas por dos workers.
      updateMany: jest.fn(async ({ where, data }: any) => {
        if (!matches(where)) return { count: 0 };
        const { attempts, ...rest } = data;
        Object.assign(row, rest);
        if (attempts?.increment) row.attempts += attempts.increment;
        return { count: 1 };
      }),
    },
  };
  const createService = () =>
    new NotificationSmsService(db as never, config as never, consent as never);
  return {
    db,
    user,
    notification,
    row,
    values,
    consent,
    service: createService(),
    createService,
  };
}

describe('NotificationSmsService', () => {
  it.each(['client', 'dealer', 'admin', 'operator'])('never texts the Materials administrative broadcast to %s', async role => {
    const f = fixture();
    f.user.role.name = role;
    f.notification.dedupeKey = 'material-sale:21:paid';
    await f.service.enqueue(f.notification as never, f.db as never);
    await f.service.processPending();
    expect(f.db.notificationSms.create).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(f.row.status).toBe('SKIPPED');
  });
  beforeEach(() => {
    jest.resetAllMocks();
    jest.useFakeTimers().setSystemTime(new Date('2026-09-08T13:00:00Z'));
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    post.mockResolvedValue({
      status: 201,
      data: { sid: messageSid, status: 'accepted' },
    } as never);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('new account alerts', () => {
    const message = 'New account created\nUsername: jbel\nRole: Subdealer\nType: External';

    it('texts an opted-in admin the account details', async () => {
      const f = fixture();
      f.user.role.name = 'admin';
      Object.assign(f.notification, { dedupeKey: 'account:34:created:admin', message });
      await f.service.enqueue(f.notification, f.db as never);
      await f.service.processPending();
      expect(f.db.notificationSms.create).toHaveBeenCalledTimes(1);
      const form = new URLSearchParams(post.mock.calls[0][1] as string);
      expect(form.get('Body')).toMatch(/New account created\s+Username: jbel\s+Role: Subdealer\s+Type: External/);
      expect(form.get('To')).toBe(phone);
    });

    it.each(['development', 'no service consent', 'STOP', 'operator'])('suppresses the SMS for %s', async reason => {
      const f = fixture();
      f.notification.dedupeKey = 'account:34:created:admin';
      f.user.role.name = reason === 'operator' ? 'operator' : 'admin';
      if (reason === 'development') f.values.NODE_ENV = 'development';
      if (reason === 'no service consent') Object.assign(f.user.smsConsent, { enabled: false, promotionsEnabled: true });
      if (reason === 'STOP') f.db.smsPhoneBlock.findUnique.mockResolvedValue({ phone });
      await f.service.enqueue(f.notification, f.db as never);
      await f.service.processPending();
      expect(f.db.notificationSms.create).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    });
  });

  describe('pending order payments', () => {
    it.each([
      ['INTERNAL', 'estimate:22:due:installment:2', '#estimate-payment',
        'Order #ORD-1021. Material release $700.00 due. Share the payment link with your customer.'],
      ['EXTERNAL', 'estimate:22:due:extra:3', '#order-additional-payments',
        'Order #ORD-1021. Extra charge #3 $250.00 due. Review and pay in the portal.'],
      ['INTERNAL', 'order:21:status:4:2026-11-18T14:30:00.000Z', '#pickup-delivery',
        'The status of your order #ORD-1021 has changed to "Preparing for pickup". Material release $700.00 due. Choose Pickup or Delivery. Share the payment link with your customer.'],
    ] as const)('texts the authorized %s dealer the portal action for %s', async (mode, key, anchor, message) => {
      const f = fixture();
      const recipientId = mode === 'INTERNAL' ? 7 : 91;
      f.user.role.name = 'dealer';
      f.user.dealerMode = mode;
      Object.assign(f.notification, { recipientId, dedupeKey: key, message, actionUrl: '/orders/21' + anchor });
      await f.service.enqueue(f.notification, f.db as never);
      expect(f.db.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: recipientId } }));
      expect(f.db.notificationSms.create).toHaveBeenCalledWith({
        data: { notificationId: 10, phone, consentedAt: acceptedAt },
      });
      await f.service.processPending();
      expect(post).toHaveBeenCalledTimes(1);
      const form = new URLSearchParams(post.mock.calls[0][1] as string);
      expect(form.get('To')).toBe(phone);
      expect(form.get('Body')).toContain(message);
      expect(form.get('Body')).toContain('https://portal.example.test/orders/21' + anchor);
      expect(form.get('Body')).toContain('Reply STOP');
    });

    it.each(['missing consent', 'revoked after enqueue', 'provider STOP'])('suppresses installment SMS for %s', async reason => {
      const f = fixture();
      f.user.role.name = 'dealer';
      f.user.dealerMode = 'INTERNAL';
      f.notification.dedupeKey = 'estimate:22:due:installment:2';
      if (reason === 'missing consent') f.user.smsConsent.enabled = false;
      await f.service.enqueue(f.notification, f.db as never);
      expect(f.db.notificationSms.create).toHaveBeenCalledTimes(reason === 'missing consent' ? 0 : 1);
      if (reason === 'revoked after enqueue') f.user.smsConsent.revokedAt = new Date();
      if (reason === 'provider STOP') f.db.smsPhoneBlock.findUnique.mockResolvedValue({ phone });
      await f.service.processPending();
      expect(post).not.toHaveBeenCalled();
      expect(f.row.status).toBe('SKIPPED');
    });
  });

  describe('unchanged remeasurement before order creation', () => {
    const path = '/estimates/22/edit#estimate-payment';

    it.each([
      ['installation:5:remeasurement-unchanged:owner', path, true],
      ['estimate:22:due:installment:1', path, true],
      ['estimate:22:due:material:1', path, true],
      ['installation:5:remeasurement-unchanged:owner', '/estimates/22/edit', false],
      ['estimate:22:due:installment:1', '/estimates/33/edit#estimate-payment', false],
      ['estimate:22:due:delivery:1', path, false],
      ['installation:5:completed:owner', path, false],
      ['estimate:22:due:material:1', 'https://outside.example.test' + path, false],
    ] as const)('links the estimate payment action only for the matching event (%s, %s)', async (key, actionUrl, linked) => {
      const f = fixture();
      f.user.role.name = 'dealer';
      f.user.dealerMode = key.startsWith('estimate:') ? 'EXTERNAL' : 'INTERNAL';
      Object.assign(f.notification, { dedupeKey: key, actionUrl, message: 'Remeasurement completed for Estimate #190931.' });
      await f.service.enqueue(f.notification, f.db as never);
      await f.service.processPending();
      expect(post).toHaveBeenCalledTimes(1);
      const body = new URLSearchParams(post.mock.calls[0][1] as string).get('Body')!;
      expect(body).toContain(f.notification.message);
      expect(body.includes('https://')).toBe(linked);
      if (linked) expect(body).toContain('https://portal.example.test' + path);
      expect(body).toContain('Reply STOP');
    });

    it.each(['revoked', 'STOP'])('skips an already queued parent installment SMS after %s', async reason => {
      const f = fixture();
      f.user.role.name = 'dealer';
      f.user.dealerMode = 'EXTERNAL';
      Object.assign(f.notification, { recipientId: 91, dedupeKey: 'estimate:22:due:installment:1', actionUrl: path });
      await f.service.enqueue(f.notification, f.db as never);
      expect(f.db.notificationSms.create).toHaveBeenCalledTimes(1);
      if (reason === 'STOP') f.db.smsPhoneBlock.findUnique.mockResolvedValue({ phone });
      else f.user.smsConsent.revokedAt = new Date();
      await f.service.processPending();
      expect(post).not.toHaveBeenCalled();
      expect(f.row.status).toBe('SKIPPED');
    });
  });

  describe('accepted dealer measurements SMS', () => {
    function acceptedMeasurements() {
      const f = fixture();
      f.user.role.name = 'dealer';
      f.user.dealerMode = 'EXTERNAL';
      Object.assign(f.notification, {
        recipientId: 12,
        dedupeKey: 'installation:5:dealer-measurements-accepted',
        message: 'Installation for Estimate #190931 is ready. No installation deposit or remeasurement is required.',
        actionUrl: '/estimates/22/edit',
      });
      return f;
    }

    it('texts only the addressed external dealer who has service consent, once', async () => {
      const f = acceptedMeasurements();
      await f.service.enqueue(f.notification as never, f.db as never);
      expect(f.db.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 12 } }));
      expect(f.db.notificationSms.create).toHaveBeenCalledTimes(1);
      await f.service.processPending();
      await f.service.processPending();
      expect(post).toHaveBeenCalledTimes(1);
      const fields = new URLSearchParams(post.mock.calls[0][1] as string);
      expect(fields.get('To')).toBe(phone);
      expect(fields.get('Body')).toContain(f.notification.message);
    });

    it.each(['revoked', 'STOP'] as const)('does not queue an SMS when %s', async reason => {
      const f = acceptedMeasurements();
      if (reason === 'revoked') f.user.smsConsent.revokedAt = new Date();
      if (reason === 'STOP') f.db.smsPhoneBlock.findUnique.mockResolvedValue({ phone });
      await f.service.enqueue(f.notification as never, f.db as never);
      expect(f.db.notificationSms.create).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    });
  });

  describe('dealer application reviewers', () => {
    function reviewerFixture(audience: string) {
      const f = fixture();
      f.user.role.name = audience === 'admin' ? 'admin' : 'dealer';
      Object.assign(f.notification, {
        dedupeKey: 'dealer-registration:27:submitted:' + audience,
        message: 'alex submitted a dealer application.',
        actionUrl: '/dealers?registrationRequest=27', actionLabel: 'Review application',
      });
      return f;
    }

    it.each([['admin', null], ['inviter', 'INTERNAL'], ['inviter', 'EXTERNAL']] as const)(
      'texts the opted-in %s/%s reviewer with a direct review link', async (audience, mode) => {
        const f = reviewerFixture(audience);
        f.user.dealerMode = mode;
        await f.service.enqueue(f.notification, f.db as never);
        await f.service.processPending();
        expect(f.db.notificationSms.create).toHaveBeenCalledTimes(1);
        const body = new URLSearchParams(post.mock.calls[0][1] as string).get('Body');
        expect(body).toContain(f.notification.message);
        expect(body).toContain('Review application: https://portal.example.test/dealers?registrationRequest=27');
        expect(body).toContain('Reply STOP');
      },
    );

    it.each([['admin', 'inviter'], ['dealer', 'admin'], ['operator', 'admin'], ['client', 'inviter'],
      ['technician', 'inviter']])('excludes a %s from the %s reviewer SMS', async (role, audience) => {
      const f = reviewerFixture(audience);
      f.user.role.name = role;
      await f.service.enqueue(f.notification, f.db as never);
      await f.service.processPending();
      expect(f.db.notificationSms.create).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    });

    it.each(['no consent', 'STOP', 'development'])('suppresses reviewer SMS with %s', async condition => {
      const f = reviewerFixture('admin');
      if (condition === 'no consent') f.user.smsConsent.enabled = false;
      if (condition === 'STOP') f.db.smsPhoneBlock.findUnique.mockResolvedValue({ phone });
      if (condition === 'development') f.values.NODE_ENV = 'development';
      await f.service.enqueue(f.notification, f.db as never);
      await f.service.processPending();
      expect(f.db.notificationSms.create).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    });
  });

  describe('Materials buyer payment confirmation', () => {
    function buyerFixture() {
      const f = fixture();
      f.notification.dedupeKey = 'material-sale:21:paid:customer';
      f.notification.message = 'Your material order #MS-TEST is paid in full (USD 100.00). Show your order number or invoice at warehouse pickup.';
      f.notification.actionUrl = '/public/material-sales/buyer-order-token';
      f.user.role.name = 'dealer';
      f.user.dealerMode = 'INTERNAL';
      return f;
    }

    it.each([
      ['client', null], ['dealer', 'EXTERNAL'], ['dealer', 'INTERNAL'],
      ['dealer', null], ['admin', null], ['operator', null],
    ])('queues and sends once to the opted-in buyer %s / %s', async (role, mode) => {
      const f = buyerFixture();
      f.user.role.name = role as string;
      f.user.dealerMode = mode as typeof f.user.dealerMode;
      await f.service.enqueue(f.notification as never, f.db as never);
      expect(f.db.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 7 } }));
      expect(f.db.notificationSms.create).toHaveBeenCalledWith({ data: {
        notificationId: f.notification.id, phone, consentedAt: acceptedAt,
      } });
      await f.service.processPending();
      await f.service.processPending();
      expect(post).toHaveBeenCalledTimes(1);
      const body = new URLSearchParams(post.mock.calls[0][1] as string);
      expect(body.get('To')).toBe(phone);
      expect(body.get('Body')).toBe(`Example Company: ${f.notification.message}\nReply STOP to unsubscribe.`);
      expect(f.row.status).toBe('ACCEPTED');
    });

    it.each(['technician', 'unknown'])('does not extend buyer notifications to unsupported role %s', async role => {
      const f = buyerFixture();
      f.user.role.name = role;
      await f.service.enqueue(f.notification as never, f.db as never);
      await f.service.processPending();
      expect(f.db.notificationSms.create).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
      expect(f.row.status).toBe('SKIPPED');
    });

    it.each(['missing-consent', 'disabled', 'revoked', 'blocked', 'inactive', 'deleted', 'changed-phone'])(
      'does not queue or send an ineligible Materials buyer: %s', async reason => {
        const f = buyerFixture();
        if (reason === 'missing-consent') f.user.smsConsent = null as never;
        if (reason === 'disabled') f.user.smsConsent.enabled = false;
        if (reason === 'revoked') f.user.smsConsent.revokedAt = new Date();
        if (reason === 'blocked') f.db.smsPhoneBlock.findUnique.mockResolvedValue({ phone });
        if (reason === 'inactive') f.user.isActive = false;
        if (reason === 'deleted') f.user.deletedAt = new Date();
        if (reason === 'changed-phone') f.user.phone = '+13055559876';
        await f.service.enqueue(f.notification as never, f.db as never);
        await f.service.processPending();
        expect(f.db.notificationSms.create).not.toHaveBeenCalled();
        expect(post).not.toHaveBeenCalled();
        expect(f.row.status).toBe('SKIPPED');
      },
    );

    it.each(['disabled', 'revoked', 'blocked', 'changed-phone', 'new-consent'])(
      'rechecks Materials buyer consent before sending: %s', async reason => {
        const f = buyerFixture();
        await f.service.enqueue(f.notification as never, f.db as never);
        expect(f.db.notificationSms.create).toHaveBeenCalledTimes(1);
        if (reason === 'disabled') f.user.smsConsent.enabled = false;
        if (reason === 'revoked') f.user.smsConsent.revokedAt = new Date();
        if (reason === 'blocked') f.db.smsPhoneBlock.findUnique.mockResolvedValue({ phone });
        if (reason === 'changed-phone') f.user.phone = '+13055559876';
        if (reason === 'new-consent') f.user.smsConsent.consentedAt = new Date();
        await f.service.processPending();
        expect(post).not.toHaveBeenCalled();
        expect(f.row.status).toBe('SKIPPED');
      },
    );

    it.each([undefined, 'development', 'test', 'staging'])(
      'blocks Materials SMS outside production (%s), even with the sending flag enabled', async environment => {
        const f = buyerFixture();
        if (environment === undefined) delete f.values.NODE_ENV;
        else f.values.NODE_ENV = environment;
        f.values.SMS_DELIVERY_ENABLED = 'true';
        await f.service.enqueue(f.notification as never, f.db as never);
        await f.service.processPending();
        expect(f.db.notificationSms.create).not.toHaveBeenCalled();
        expect(f.db.notificationSms.findMany).not.toHaveBeenCalled();
        expect(post).not.toHaveBeenCalled();
      },
    );
  });

  it('sends the personalized welcome exactly once without the ordinary notification wrapper', async () => {
    const f = fixture();
    expect(f.service.canSendAccountWelcomeSms()).toBe(true);
    await expect(f.service.sendAccountWelcomeSms({ phone, firstName: 'Yadriel' })).resolves.toEqual({
      status: 'ACCEPTED', providerMessageSid: messageSid,
    });
    expect(post).toHaveBeenCalledTimes(1);
    const body = new URLSearchParams(post.mock.calls[0][1] as string);
    expect(body.get('To')).toBe(phone);
    expect(body.get('MessagingServiceSid')).toBe(messagingService);
    expect(body.get('Body')).toBe('Authentic Evolution: Welcome, Yadriel! Your account is ready. Access the portal to get started. Reply STOP to unsubscribe.');
    expect(body.get('Body')!.length).toBeLessThanOrEqual(160);
    expect(f.consent.getProgram).not.toHaveBeenCalled();
  });

  it.each([undefined, 'development', 'test', 'staging'])(
    'blocks direct welcome SMS outside production (%s), even with credentials and the flag enabled', async environment => {
      const f = fixture();
      if (environment === undefined) delete f.values.NODE_ENV;
      else f.values.NODE_ENV = environment;
      f.values.SMS_DELIVERY_ENABLED = 'true';
      expect(f.service.canSendAccountWelcomeSms()).toBe(false);
      await expect(f.service.sendAccountWelcomeSms({ phone, firstName: 'Yadriel' })).resolves.toMatchObject({ status: 'UNAVAILABLE' });
      expect(post).not.toHaveBeenCalled();
    },
  );

  it('blocks welcome SMS when production sending is disabled or configuration is incomplete', async () => {
    const f = fixture();
    f.values.SMS_DELIVERY_ENABLED = 'false';
    await expect(f.service.sendAccountWelcomeSms({ phone, firstName: null })).resolves.toMatchObject({ status: 'UNAVAILABLE' });
    delete f.values.SMS_DELIVERY_ENABLED;
    delete f.values.TWILIO_API_KEY_SECRET;
    await expect(f.service.sendAccountWelcomeSms({ phone, firstName: null })).resolves.toMatchObject({ status: 'UNAVAILABLE' });
    expect(post).not.toHaveBeenCalled();
  });

  it('does not send a welcome to an unsupported phone', async () => {
    const f = fixture();
    await expect(f.service.sendAccountWelcomeSms({ phone: '+34612345678', firstName: 'Ana' })).resolves.toMatchObject({ status: 'FAILED' });
    expect(post).not.toHaveBeenCalled();
  });

  it('records provider STOP for welcome messages through the existing consent service', async () => {
    const f = fixture();
    post.mockResolvedValue({ status: 400, data: { code: 21610 } } as never);
    await expect(f.service.sendAccountWelcomeSms({ phone, firstName: 'Ana' })).resolves.toMatchObject({ status: 'FAILED', errorCode: '21610' });
    expect(f.consent.recordProviderChoice).toHaveBeenCalledWith(phone, null, 'STOP');
  });

  it.each([undefined, 'development', 'test', 'staging'])(
    'never reads, changes or sends restored SMS queues outside production (%s)',
    async (environment) => {
      for (const override of [undefined, 'true', 'false']) {
        const f = fixture();
        if (environment === undefined) delete f.values.NODE_ENV;
        else f.values.NODE_ENV = environment;
        if (override !== undefined) f.values.SMS_DELIVERY_ENABLED = override;
        f.row.createdAt = new Date('2026-09-01T12:00:00Z');
        const originalRow = { ...f.row };
        await f.service.enqueue(f.notification as never, f.db as never);
        await f.service.processPending();
        expect(f.db.user.findUnique).not.toHaveBeenCalled();
        expect(f.db.notificationSms.create).not.toHaveBeenCalled();
        expect(f.db.notificationSms.findMany).not.toHaveBeenCalled();
        expect(f.db.notificationSms.updateMany).not.toHaveBeenCalled();
        expect(f.consent.getProgram).not.toHaveBeenCalled();
        expect(post).not.toHaveBeenCalled();
        expect(f.row).toEqual(originalRow);
      }
    },
  );

  it.each(['false', '', '1', 'TRUE', 'yes'])(
    'keeps production SMS disabled when SMS_DELIVERY_ENABLED is %j',
    async (enabled) => {
      const f = fixture();
      f.values.SMS_DELIVERY_ENABLED = enabled;
      await f.service.enqueue(f.notification as never, f.db as never);
      await f.service.processPending();
      expect(f.db.notificationSms.create).not.toHaveBeenCalled();
      expect(f.db.notificationSms.findMany).not.toHaveBeenCalled();
      expect(f.db.notificationSms.updateMany).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, 'true'])(
    'permits configured production SMS with SMS_DELIVERY_ENABLED=%s',
    async (enabled) => {
      const f = fixture();
      if (enabled !== undefined) f.values.SMS_DELIVERY_ENABLED = enabled;
      await f.service.enqueue(f.notification as never, f.db as never);
      await f.service.processPending();
      expect(f.db.notificationSms.create).toHaveBeenCalledTimes(1);
      expect(post).toHaveBeenCalledTimes(1);
      expect(f.row.status).toBe('ACCEPTED');
    },
  );

  describe('referral withdrawal notifications', () => {
    function withdrawalFixture() {
      const f = fixture();
      f.user.role.name = 'admin';
      Object.assign(f.notification, {
        dedupeKey: 'referral-payout:18:requested:admin',
        message: 'Example Dealer requested a referral withdrawal of USD 125.50 (request #18).',
        actionUrl: '/settings/referrals',
        actionLabel: 'Review withdrawals',
      });
      return f;
    }

    it('queues and sends the admin SMS with active service consent', async () => {
      const f = withdrawalFixture();
      Object.assign(f.user.smsConsent, { promotionsEnabled: false });
      await f.service.enqueue(f.notification as never, f.db as never);
      expect(f.db.notificationSms.create).toHaveBeenCalledWith({ data: {
        notificationId: 10, phone, consentedAt: acceptedAt,
      } });
      expect(post).not.toHaveBeenCalled();
      await f.service.processPending();
      expect(post).toHaveBeenCalledTimes(1);
      const body = new URLSearchParams(post.mock.calls[0][1] as string).get('Body');
      expect(body).toBe(`Example Company: ${f.notification.message}\nReply STOP to unsubscribe.`);
      expect(f.row.status).toBe('ACCEPTED');
    });

    it.each(['missing-consent', 'opted-out', 'revoked', 'STOP', 'inactive', 'operator', 'client', 'dealer', 'technician'])(
      'rejects new and queued withdrawal SMS after eligibility changes: %s', async change => {
        const f = withdrawalFixture();
        await f.service.enqueue(f.notification as never, f.db as never);
        expect(f.db.notificationSms.create).toHaveBeenCalledTimes(1);
        f.db.notificationSms.create.mockClear();
        if (change === 'missing-consent') f.user.smsConsent = null as never;
        if (change === 'opted-out') f.user.smsConsent.enabled = false;
        if (change === 'revoked') f.user.smsConsent.revokedAt = new Date();
        if (change === 'STOP') f.db.smsPhoneBlock.findUnique.mockResolvedValue({ phone });
        if (change === 'inactive') f.user.isActive = false;
        if (['operator', 'client', 'dealer', 'technician'].includes(change)) f.user.role.name = change;
        f.user.dealerMode = 'EXTERNAL';
        await f.service.enqueue(f.notification as never, f.db as never);
        await f.service.processPending();
        expect(f.db.notificationSms.create).not.toHaveBeenCalled();
        expect(post).not.toHaveBeenCalled();
        expect(f.row.status).toBe('SKIPPED');
      },
    );

    it('keeps withdrawal SMS disabled in development even with the delivery flag enabled', async () => {
      const f = withdrawalFixture();
      f.values.NODE_ENV = 'development';
      f.values.SMS_DELIVERY_ENABLED = 'true';
      await f.service.enqueue(f.notification as never, f.db as never);
      await f.service.processPending();
      expect(f.db.notificationSms.create).not.toHaveBeenCalled();
      expect(f.db.notificationSms.findMany).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
      expect(f.row.status).toBe('PENDING');
    });
  });

  it.each([
    'payment:42:paid:admin',
    'payment:42:partial:pi_example:admin',
    'payment:42:partial:2026-11-18T12:00:00.000Z:admin',
    'payment:42:received:stripe:ch_example:admin',
    'payment:42:received:checkout:cs_test_example:admin',
    'payment:42:received:manual:12345678-1234-4234-8234-123456789abc:admin',
    'refund:re_example:review',
    'order:20:created:admin',
    'order:20:pickup:selected:admin',
    'order:20:delivery:8:selected:admin',
    'installation:3:quote:8:customer:APPROVED:admin',
    'installation:3:quote:8:customer:REJECTED:admin',
    'installation:3:appointment:7:response:ACCEPT',
    'installation:3:appointment:7:response:REQUEST_RESCHEDULE:admin',
    'order:20:extra:7:response:PAYMENT_DUE:creator',
    'order:20:extra:7:response:REJECTED:admin',
    'network-business:13:requested',
    'network-business:13:applied:admin',
    'estimate-note-storage:warning:abf48bb0-ffad-4eb7-a4bf-c8347a7d3f7d',
  ])('queues and sends the selected admin event %s', async (event) => {
    const f = fixture();
    f.user.role.name = 'admin';
    f.notification.dedupeKey = event;
    await f.service.enqueue(f.notification as never, f.db as never);
    await f.service.processPending();
    expect(f.db.notificationSms.create).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(1);
    expect(f.row.status).toBe('ACCEPTED');
  });

  it.each([
    'installation:3:appointment:7:response:ACCEPT',
    'installation:3:appointment:7:response:REQUEST_RESCHEDULE',
    'order:20:extra:7:response:PAYMENT_DUE:creator',
    'order:20:extra:7:response:REJECTED:creator',
  ])('allows the operator who proposed a date or created a charge: %s', async (event) => {
    const f = fixture();
    f.user.role.name = 'operator';
    f.notification.dedupeKey = event;
    await f.service.enqueue(f.notification as never, f.db as never);
    await f.service.processPending();
    expect(f.db.notificationSms.create).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['admin', 'order:20:status:3:2026-11-18'],
    ['admin', 'installation:3:quote:8:admin-approval'],
    ['admin', 'installation:3:remeasurement-completed:admin'],
    ['admin', 'material-revision:8:applied'],
    ['operator', 'payment:42:paid:admin'],
    ['operator', 'payment:42:received:stripe:ch_example:admin'],
    ['client', 'payment:42:received:stripe:ch_example:admin'],
    ['dealer', 'payment:42:received:stripe:ch_example:admin'],
    ['technician', 'payment:42:received:stripe:ch_example:admin'],
    ['operator', 'order:20:created:admin'],
    ['client', 'order:20:created:admin'],
    ['dealer', 'order:20:created:admin'],
    ['technician', 'order:20:created:admin'],
    ['operator', 'installation:3:appointment:7:response:ACCEPT:admin'],
    ['operator', 'order:20:extra:7:response:REJECTED:admin'],
    ['technician', 'installation:3:appointment:7:response:ACCEPT'],
    ['client', 'payment:42:paid:admin'],
    ['dealer', 'installation:3:appointment:7:response:ACCEPT'],
  ])('does not broaden %s delivery to an unrequested event %s', async (role, event) => {
    const f = fixture();
    f.user.role.name = role;
    f.notification.dedupeKey = event;
    await f.service.enqueue(f.notification as never, f.db as never);
    await f.service.processPending();
    expect(f.db.notificationSms.create).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(f.row.status).toBe('SKIPPED');
  });

  it.each([
    'installation:3:deposit-due:owner',
    'installation:3:no-deposit:owner',
    'installation:3:canceled:admin',
  ])('drops new and already-queued installation preparation noise: %s', async (event) => {
    const f = fixture();
    f.notification.dedupeKey = event;
    await f.service.enqueue(f.notification as never, f.db as never);
    await f.service.processPending();
    expect(f.db.notificationSms.create).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(f.row.status).toBe('SKIPPED');
  });

  it('preserves the owner notification when a paid installation is canceled', async () => {
    const f = fixture();
    f.notification.dedupeKey = 'installation:3:canceled:owner';
    await f.service.enqueue(f.notification as never, f.db as never);
    await f.service.processPending();
    expect(f.db.notificationSms.create).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('texts the opted-in admin the credit review notice once without a private link', async () => {
    const f = fixture();
    f.user.role.name = 'admin';
    Object.assign(f.notification, {
      dedupeKey: creditReviewKey,
      message: 'Estimate #191013 is pending order review. The required payment was completed using account credit.',
      actionUrl: '/estimates/104/edit',
      actionLabel: 'Review order',
    });
    await f.service.enqueue(f.notification as never, f.db as never);
    expect(f.db.notificationSms.create).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
    await f.service.processPending();
    await f.service.processPending();
    expect(post).toHaveBeenCalledTimes(1);
    expect(new URLSearchParams(post.mock.calls[0][1] as string).get('Body'))
      .toBe(`Example Company: ${f.notification.message}\nReply STOP to unsubscribe.`);
    expect(f.row.status).toBe('ACCEPTED');
  });

  it.each(['payment:42:paid:admin', 'payment:42:received:stripe:ch_example:admin', 'order:20:created:admin', creditReviewKey].flatMap(key =>
    ['no-consent', 'revoked', 'blocked', 'changed-phone', 'new-consent', 'inactive', 'operator'].map(reason => [key, reason]),
  ))(
    'retains SMS consent, account and role checks for admin event %s: %s',
    async (dedupeKey, reason) => {
      const f = fixture();
      f.user.role.name = 'admin';
      f.notification.dedupeKey = dedupeKey;
      await f.service.enqueue(f.notification as never, f.db as never);
      expect(f.db.notificationSms.create).toHaveBeenCalledTimes(1);
      f.db.notificationSms.create.mockClear();
      if (reason === 'no-consent') f.user.smsConsent.enabled = false;
      if (reason === 'revoked') f.user.smsConsent.revokedAt = new Date();
      if (reason === 'blocked') f.db.smsPhoneBlock.findUnique.mockResolvedValue({ phone } as never);
      if (reason === 'changed-phone') f.user.phone = '+13055559876';
      if (reason === 'inactive') f.user.isActive = false;
      if (reason === 'new-consent') f.user.smsConsent.consentedAt = new Date();
      if (reason === 'operator') f.user.role.name = 'operator';
      if (reason !== 'new-consent') {
        await f.service.enqueue(f.notification as never, f.db as never);
        expect(f.db.notificationSms.create).not.toHaveBeenCalled();
      }
      await f.service.processPending();
      expect(post).not.toHaveBeenCalled();
      expect(f.row.status).toBe('SKIPPED');
    },
  );

  it.each(['order:20:created:admin', 'payment:42:received:stripe:ch_example:admin', creditReviewKey])(
    'keeps admin event %s disabled in development', async dedupeKey => {
      const f = fixture(); f.user.role.name = 'admin'; f.notification.dedupeKey = dedupeKey;
      f.values.NODE_ENV = 'development';
      f.values.SMS_DELIVERY_ENABLED = 'true';
      await f.service.enqueue(f.notification as never, f.db as never);
      await f.service.processPending();
      expect(f.db.notificationSms.create).not.toHaveBeenCalled();
      expect(f.db.notificationSms.findMany).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
      expect(f.row.status).toBe('PENDING');
    },
  );

  it.each([
    ['admin', 'admin', 'Payment of $450.00 received for Estimate #191013. Remaining balance: $550.00.'],
    ['dealer', 'owner', 'Full payment of $1,000.00 received for Estimate #191013. Remaining balance: $0.00.'],
  ])('sends the %s payment recipient one SMS preserving the amount and balance', async (role, audience, message) => {
    const f = fixture(); f.user.role.name = role; f.user.dealerMode = 'INTERNAL';
    f.notification.dedupeKey = `payment:42:received:stripe:ch_example:${audience}`;
    f.notification.message = message;
    await f.service.enqueue(f.notification as never, f.db as never);
    await f.service.processPending();
    await f.service.processPending();
    expect(f.db.notificationSms.create).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(1);
    expect(new URLSearchParams(post.mock.calls[0][1] as string).get('Body'))
      .toBe(`Example Company: ${message}\nReply STOP to unsubscribe.`);
    expect(f.row.status).toBe('ACCEPTED');
  });

  it.each([
    ['client', null, true],
    ['dealer', 'EXTERNAL', true],
    ['dealer', null, true],
    ['dealer', 'INTERNAL', false],
    ['admin', null, false],
    ['operator', null, false],
    ['unknown', null, false],
  ])('queues %s / %s only when eligible (%s)', async (role, mode, expected) => {
    const f = fixture();
    f.user.role.name = role as string;
    f.user.dealerMode = mode as typeof f.user.dealerMode;
    await f.service.enqueue(f.notification as never, f.db as never);
    expect(f.db.notificationSms.create).toHaveBeenCalledTimes(expected ? 1 : 0);
    expect(post).not.toHaveBeenCalled();
  });

  it('queues and sends order status changes for an internal dealer with active service consent', async () => {
    const f = fixture();
    f.user.role.name = 'dealer';
    f.user.dealerMode = 'INTERNAL';
    f.notification.dedupeKey = 'order:20:status:2:2026-11-18T14:30:00.000Z';
    f.notification.message = 'The status of your order #190974 has changed to "In production".';
    await f.service.enqueue(f.notification as never, f.db as never);
    expect(f.db.notificationSms.create).toHaveBeenCalledWith({ data: {
      notificationId: f.notification.id, phone, consentedAt: acceptedAt,
    } });
    await f.service.processPending();
    expect(post).toHaveBeenCalledTimes(1);
    expect(new URLSearchParams(post.mock.calls[0][1] as string).get('To')).toBe(phone);
    expect(new URLSearchParams(post.mock.calls[0][1] as string).get('Body')).toContain(f.notification.message);
    expect(f.row.status).toBe('ACCEPTED');
  });

  it.each(['disabled', 'revoked', 'blocked', 'inactive', 'deleted', 'changed-phone', 'new-consent'])(
    'rechecks internal dealer status SMS permission before sending: %s', async reason => {
      const f = fixture();
      f.user.role.name = 'dealer';
      f.user.dealerMode = 'INTERNAL';
      f.notification.dedupeKey = 'order:20:status:2:2026-11-18T14:30:00.000Z';
      await f.service.enqueue(f.notification as never, f.db as never);
      expect(f.db.notificationSms.create).toHaveBeenCalledTimes(1);
      if (reason === 'disabled') f.user.smsConsent.enabled = false;
      if (reason === 'revoked') f.user.smsConsent.revokedAt = new Date();
      if (reason === 'blocked') f.db.smsPhoneBlock.findUnique.mockResolvedValue({ phone });
      if (reason === 'inactive') f.user.isActive = false;
      if (reason === 'deleted') f.user.deletedAt = new Date();
      if (reason === 'changed-phone') f.user.phone = '+13055559876';
      if (reason === 'new-consent') f.user.smsConsent.consentedAt = new Date();
      await f.service.processPending();
      expect(post).not.toHaveBeenCalled();
      expect(f.row.status).toBe('SKIPPED');
    },
  );

  it('does not queue internal dealer status SMS without enabled service consent', async () => {
    const f = fixture();
    f.user.role.name = 'dealer';
    f.user.dealerMode = 'INTERNAL';
    f.user.smsConsent.enabled = false;
    f.notification.dedupeKey = 'order:20:status:2:2026-11-18T14:30:00.000Z';
    await f.service.enqueue(f.notification as never, f.db as never);
    expect(f.db.notificationSms.create).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('keeps internal dealer order status SMS blocked in development', async () => {
    const f = fixture();
    f.user.role.name = 'dealer';
    f.user.dealerMode = 'INTERNAL';
    f.notification.dedupeKey = 'order:20:status:2:2026-11-18T14:30:00.000Z';
    f.values.NODE_ENV = 'development';
    f.values.SMS_DELIVERY_ENABLED = 'true';
    await f.service.enqueue(f.notification as never, f.db as never);
    await f.service.processPending();
    expect(f.db.notificationSms.create).not.toHaveBeenCalled();
    expect(f.db.notificationSms.findMany).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    'estimate:5:order-review:owner',
    'order:20:created:owner',
    'order:20:installation-balance-due',
    'order:20:extra:7:approval:owner',
    'order:20:pickup:completed:owner',
    'order:20:delivery:8:payment:owner',
    'order:20:delivery:8:scheduled:2026-11-18T14:30:00.000Z',
    'order:20:delivery:8:completed:owner',
    'material-revision:4:approval',
    'installation:3:dealer-measurements-accepted',
    'installation:3:remeasurement-unchanged:owner',
    'installation:3:quote:8:admin:APPROVED:owner',
    'installation:3:permit:2026-11-18T14:30:00.000Z:owner',
    'installation:3:appointment:7:proposed:owner',
    'installation:3:started:owner',
    'installation:3:completed:owner',
    'installation:3:canceled:owner',
    'payment:42:paid:owner',
    'payment:42:paid:stripe:ch_example:42:owner',
    'payment:42:paid:manual:12345678-1234-4234-8234-123456789abc:owner',
    'payment:42:partial:pi_example:owner',
    'payment:42:partial:manual:12345678-1234-4234-8234-123456789abc:owner',
    'payment:42:received:stripe:ch_example:owner',
    'payment:42:received:checkout:cs_test_example:owner',
    'payment:42:received:manual:12345678-1234-4234-8234-123456789abc:owner',
  ])('queues and sends project event %s only to its internal dealer recipient', async dedupeKey => {
    const f = fixture();
    f.user.role.name = 'dealer';
    f.user.dealerMode = 'INTERNAL';
    f.notification.dedupeKey = dedupeKey;
    await f.service.enqueue(f.notification as never, f.db as never);
    expect(f.db.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 7 } }));
    expect(f.db.notificationSms.create).toHaveBeenCalledWith({ data: {
      notificationId: f.notification.id, phone, consentedAt: acceptedAt,
    } });
    await f.service.processPending();
    expect(post).toHaveBeenCalledTimes(1);
    expect(new URLSearchParams(post.mock.calls[0][1] as string).get('To')).toBe(phone);
    expect(f.row.status).toBe('ACCEPTED');
    await f.service.processPending();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each(['estimate:5:order-review:owner', 'payment:42:partial:manual:12345678-1234-4234-8234-123456789abc:owner', 'payment:42:received:stripe:ch_example:owner'])(
    'retains consent, STOP and development protections for project event %s', async dedupeKey => {
      for (const reason of ['disabled', 'blocked', 'revoked', 'development']) {
        const f = fixture();
        f.user.role.name = 'dealer';
        f.user.dealerMode = 'INTERNAL';
        f.notification.dedupeKey = dedupeKey;
        if (reason === 'disabled') f.user.smsConsent.enabled = false;
        if (reason === 'blocked') f.db.smsPhoneBlock.findUnique.mockResolvedValue({ phone });
        if (reason === 'revoked') f.user.smsConsent.revokedAt = new Date();
        if (reason === 'development') {
          f.values.NODE_ENV = 'development';
          f.values.SMS_DELIVERY_ENABLED = 'true';
        }
        await f.service.enqueue(f.notification as never, f.db as never);
        await f.service.processPending();
        expect(f.db.notificationSms.create).not.toHaveBeenCalled();
        expect(post).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    'payment:42:paid:admin', 'payment:42:partial:pi_example:admin',
    'order:20:pickup:selected:admin', 'order:20:delivery:8:selected:admin',
    'installation:3:appointment:7:response:ACCEPT',
    'installation:3:deposit-due:owner', 'installation:3:no-deposit:owner',
    'installation:3:canceled:admin', 'material-revision:4:applied',
    'material-sale:21:paid', 'network-business:6:reviewed', null,
  ])(
    'does not extend internal dealer SMS to unrelated, staff-only or retired event %s', async dedupeKey => {
      const f = fixture();
      f.user.role.name = 'dealer';
      f.user.dealerMode = 'INTERNAL';
      f.notification.dedupeKey = dedupeKey as never;
      await f.service.enqueue(f.notification as never, f.db as never);
      await f.service.processPending();
      expect(f.db.notificationSms.create).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
      expect(f.row.status).toBe('SKIPPED');
    },
  );

  it.each([
    'missing',
    'disabled',
    'revoked',
    'unrecorded',
    'changed-phone',
    'invalid-phone',
    'unsupported-international-phone',
    'inactive',
    'deleted',
    'blocked',
  ])('does not queue an ineligible recipient: %s', async (reason) => {
    const f = fixture();
    if (reason === 'missing') f.user.smsConsent = null as never;
    if (reason === 'disabled') f.user.smsConsent.enabled = false;
    if (reason === 'revoked') f.user.smsConsent.revokedAt = new Date();
    if (reason === 'unrecorded') f.user.smsConsent.consentedAt = null as never;
    if (reason === 'changed-phone') f.user.phone = '+13055559876';
    if (reason === 'invalid-phone')
      f.user.phone = f.user.smsConsent.phone = '3055551234';
    if (reason === 'unsupported-international-phone')
      f.user.phone = f.user.smsConsent.phone = '+34612345678';
    if (reason === 'inactive') f.user.isActive = false;
    if (reason === 'deleted') f.user.deletedAt = new Date();
    if (reason === 'blocked')
      f.db.smsPhoneBlock.findUnique.mockResolvedValue({ phone } as never);
    await f.service.enqueue(f.notification as never, f.db as never);
    expect(f.db.notificationSms.create).not.toHaveBeenCalled();
  });

  it.each([
    'TWILIO_ACCOUNT_SID',
    'TWILIO_API_KEY_SID',
    'TWILIO_API_KEY_SECRET',
    'TWILIO_MESSAGING_SERVICE_SID',
  ])('keeps SMS disabled without %s', async (name) => {
    const f = fixture();
    delete f.values[name];
    await f.service.enqueue(f.notification as never, f.db as never);
    await f.service.processPending();
    expect(f.db.notificationSms.create).not.toHaveBeenCalled();
    expect(f.db.notificationSms.findMany).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('uses the transaction supplied to enqueue and stores the exact phone/consent snapshot', async () => {
    const f = fixture();
    const tx = { ...f.db, notificationSms: { create: jest.fn() } };
    await f.service.enqueue(f.notification as never, tx as never);
    expect(tx.notificationSms.create).toHaveBeenCalledWith({
      data: { notificationId: 10, phone, consentedAt: acceptedAt },
    });
    expect(f.db.notificationSms.create).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('sends through the Messaging Service with API key credentials and saves acceptance', async () => {
    const f = fixture();
    await f.service.processPending();
    expect(post).toHaveBeenCalledTimes(1);
    const [url, body, options] = post.mock.calls[0];
    expect(url).toBe(
      `https://api.twilio.com/2010-04-01/Accounts/${account}/Messages.json`,
    );
    const params = new URLSearchParams(body as string);
    expect(params.get('To')).toBe(phone);
    expect(params.get('MessagingServiceSid')).toBe(messagingService);
    expect(params.get('From')).toBeNull();
    expect(params.get('Body')).toBe(
      'Example Company: Your order #190974 is ready.\nReply STOP to unsubscribe.',
    );
    expect(options?.auth).toEqual({
      username: key,
      password: 'fake-api-secret',
    });
    expect(options?.maxRedirects).toBe(0);
    expect(options?.timeout).toBe(10000);
    expect(f.row.status).toBe('ACCEPTED');
    expect(f.row.providerMessageSid).toBe(messageSid);
    await f.service.processPending();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each([
    'internal',
    'admin',
    'operator',
    'inactive',
    'deleted',
    'disabled',
    'changed-phone',
    'new-consent',
    'blocked',
  ])(
    'rechecks the recipient immediately before sending: %s',
    async (change) => {
      const f = fixture();
      if (change === 'internal') {
        f.user.role.name = 'dealer';
        f.user.dealerMode = 'INTERNAL';
      }
      if (change === 'admin' || change === 'operator')
        f.user.role.name = change;
      if (change === 'inactive') f.user.isActive = false;
      if (change === 'deleted') f.user.deletedAt = new Date();
      if (change === 'disabled') f.user.smsConsent.enabled = false;
      if (change === 'changed-phone')
        f.user.phone = f.user.smsConsent.phone = '+13055559876';
      if (change === 'new-consent') f.user.smsConsent.consentedAt = new Date();
      if (change === 'blocked')
        f.db.smsPhoneBlock.findUnique.mockResolvedValue({ phone } as never);
      await f.service.processPending();
      expect(post).not.toHaveBeenCalled();
      expect(f.row.status).toBe('SKIPPED');
    },
  );

  it('allows an external dealer to receive SMS', async () => {
    const f = fixture();
    f.user.role.name = 'dealer';
    f.user.dealerMode = 'EXTERNAL';
    await f.service.processPending();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('does not resend when two processes compete for the same notification', async () => {
    const f = fixture();
    await Promise.all([
      f.service.processPending(),
      f.createService().processPending(),
    ]);
    expect(post).toHaveBeenCalledTimes(1);
    expect(f.row.attempts).toBe(1);
  });

  it('does not start a second interval while this process is still sending', async () => {
    const f = fixture();
    await Promise.all([f.service.processPending(), f.service.processPending()]);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('skips pending messages older than 24 hours', async () => {
    const f = fixture();
    f.row.createdAt = new Date('2026-09-06T13:00:00Z');
    await f.service.processPending();
    expect(post).not.toHaveBeenCalled();
    expect(f.row).toMatchObject({ status: 'SKIPPED', errorCode: 'EXPIRED' });
  });

  it('records interrupted attempts as uncertain after a restart instead of sending them twice', async () => {
    const f = fixture();
    f.row.status = 'SENDING';
    f.row.attemptedAt = acceptedAt;
    await f.service.processPending();
    expect(post).not.toHaveBeenCalled();
    expect(f.row).toMatchObject({
      status: 'UNKNOWN',
      errorCode: 'INTERRUPTED_ATTEMPT',
    });
  });

  it('backs off for HTTP 429 and stops after three attempts', async () => {
    const f = fixture();
    post.mockResolvedValue({ status: 429, data: { code: 20429 } } as never);
    await f.service.processPending();
    expect(f.row).toMatchObject({ status: 'PENDING', attempts: 1 });
    await f.service.processPending();
    expect(post).toHaveBeenCalledTimes(1);
    jest.setSystemTime(new Date(Date.now() + 60_000));
    await f.service.processPending();
    expect(f.row.attempts).toBe(2);
    jest.setSystemTime(new Date(Date.now() + 120_000));
    await f.service.processPending();
    expect(post).toHaveBeenCalledTimes(3);
    expect(f.row).toMatchObject({
      status: 'FAILED',
      attempts: 3,
      errorCode: '20429',
    });
  });

  it('does not reclaim a delayed worker snapshot after another process schedules a retry', async () => {
    const f = fixture();
    const snapshot = { ...f.row };
    post.mockResolvedValue({ status: 429, data: { code: 20429 } } as never);
    await f.service.processPending();
    jest.setSystemTime(new Date(Date.now() + 60_000));
    f.db.notificationSms.findMany.mockResolvedValueOnce([snapshot]);
    await f.createService().processPending();
    expect(post).toHaveBeenCalledTimes(1);
    expect(f.row.attempts).toBe(1);
    await f.service.processPending();
    expect(post).toHaveBeenCalledTimes(2);
    expect(f.row.attempts).toBe(2);
  });

  it('does not resend after Twilio accepts a message but saving its result fails', async () => {
    const f = fixture();
    const update = f.db.notificationSms.updateMany.getMockImplementation()!;
    f.db.notificationSms.updateMany.mockImplementation(async (args) => {
      if (args.data.status === 'ACCEPTED')
        throw new Error('Storage unavailable');
      return update(args);
    });
    await f.service.processPending();
    expect(post).toHaveBeenCalledTimes(1);
    expect(f.row.status).toBe('SENDING');
    jest.setSystemTime(new Date(Date.now() + 11 * 60_000));
    await f.createService().processPending();
    expect(post).toHaveBeenCalledTimes(1);
    expect(f.row).toMatchObject({
      status: 'UNKNOWN',
      errorCode: 'INTERRUPTED_ATTEMPT',
    });
  });

  it.each([400, 401, 403])(
    'records HTTP %s as failed without automatic retries',
    async (status) => {
      const f = fixture();
      post.mockResolvedValue({ status, data: { code: 20003 } } as never);
      await f.service.processPending();
      await f.service.processPending();
      expect(post).toHaveBeenCalledTimes(1);
      expect(f.row.status).toBe('FAILED');
    },
  );

  it('synchronizes a provider opt-out rejection without fabricating a MessageSid', async () => {
    const f = fixture();
    post.mockResolvedValue({ status: 400, data: { code: 21610 } } as never);
    await f.service.processPending();
    expect(f.consent.recordProviderChoice).toHaveBeenCalledWith(
      phone,
      null,
      'STOP',
    );
    expect(f.row).toMatchObject({ status: 'FAILED', errorCode: '21610' });
  });

  it('does not retry ambiguous network failures or log secrets/phone/message', async () => {
    const f = fixture();
    post.mockRejectedValue(
      new Error(`secret: fake-api-secret ${phone} ${f.notification.message}`),
    );
    await f.service.processPending();
    await f.service.processPending();
    expect(post).toHaveBeenCalledTimes(1);
    expect(f.row).toMatchObject({
      status: 'UNKNOWN',
      errorCode: 'NETWORK_ERROR',
    });
    const logs = JSON.stringify(
      (Logger.prototype.warn as jest.Mock).mock.calls,
    );
    expect(logs).not.toContain('fake-api-secret');
    expect(logs).not.toContain(phone);
    expect(logs).not.toContain(f.notification.message);
  });

  it.each([
    { status: 503, data: { code: 20500 } },
    { status: 201, data: {} },
  ])('does not retry an ambiguous provider response: %j', async (response) => {
    const f = fixture();
    post.mockResolvedValue(response as never);
    await f.service.processPending();
    await f.service.processPending();
    expect(post).toHaveBeenCalledTimes(1);
    expect(f.row.status).toBe('UNKNOWN');
  });

  it('does not record a failed provider message as accepted', async () => {
    const f = fixture();
    post.mockResolvedValue({
      status: 201,
      data: { sid: messageSid, status: 'failed', error_code: 30032 },
    } as never);
    await f.service.processPending();
    expect(f.row).toMatchObject({
      status: 'FAILED',
      providerMessageSid: messageSid,
      errorCode: '30032',
    });
  });

  it.each([
    '/orders/20',
    '//outside.example/phish',
    '/\\outside.example/phish',
    'https://outside.example/phish',
  ])(
    'omits action links from the SMS: %s',
    async (actionUrl) => {
      const f = fixture();
      f.notification.actionUrl = actionUrl;
      await f.service.processPending();
      const body = new URLSearchParams(post.mock.calls[0][1] as string).get(
        'Body',
      );
      expect(body).not.toContain('outside.example');
      expect(body).not.toContain('https://');
      expect(body).not.toContain('/orders/');
      expect(body).not.toContain('Open order');
    },
  );

  it('keeps the STOP instruction when shortening long text', async () => {
    const f = fixture();
    f.notification.message = 'a'.repeat(1000);
    await f.service.processPending();
    const body = new URLSearchParams(post.mock.calls[0][1] as string).get(
      'Body',
    );
    expect(body).toContain(
      '...\nReply STOP to unsubscribe.',
    );
    expect(body!.length).toBeLessThan(450);
  });
});
