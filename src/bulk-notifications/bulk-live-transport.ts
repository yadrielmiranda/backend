import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isEmail } from 'class-validator';
import axios from 'axios';
import * as nodemailer from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport';
import { isEmailDeliveryEnabled } from '@/mail/email-delivery-policy';
import { isSmsDeliveryEnabled } from '@/sms/sms-delivery-policy';
import { deliverSms, type SmsSettings } from '@/sms/sms-transport';
import type { BulkContent } from './bulk-content';
import type { BulkChannel } from './bulk-audience';
import type { Prisma } from '@prisma/client';

export async function bulkPromotionAddress(db: Prisma.TransactionClient) {
  const branding = await db.branding.findFirst({ where: { type: 'COMPANY', isActive: true }, orderBy: { id: 'asc' },
    select: { street: true, addressLine2: true, city: true, state: true, postalCode: true } });
  if (!branding?.street?.trim() || !branding.city?.trim() || !branding.state?.trim() || !branding.postalCode?.trim()) return null;
  return [branding.street, branding.addressLine2, [branding.city, branding.state, branding.postalCode].join(' ')].filter(Boolean).join(', ');
}

export type BulkOutcome = { status: 'ACCEPTED' | 'DELIVERED' | 'FAILED' | 'UNKNOWN' | 'SKIPPED'; errorCode?: string; providerSid?: string };
const escape = (text: string) => text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const validSid = (sid: string) => /^(?:SM|MM)[\da-f]{32}$/i.test(sid);

@Injectable()
export class BulkLiveTransport {
  constructor(private readonly config: ConfigService) {}

  get production() { return this.config.get<string>('NODE_ENV') === 'production'; }

  smsSettings(): SmsSettings | null {
    if (!isSmsDeliveryEnabled(this.config)) return null;
    const account = this.config.get<string>('TWILIO_ACCOUNT_SID')?.trim() ?? '';
    const key = this.config.get<string>('TWILIO_API_KEY_SID')?.trim() ?? '';
    const secret = this.config.get<string>('TWILIO_API_KEY_SECRET')?.trim() ?? '';
    const service = this.config.get<string>('TWILIO_MESSAGING_SERVICE_SID')?.trim() ?? '';
    return /^AC[\da-f]{32}$/i.test(account) && /^SK[\da-f]{32}$/i.test(key) && secret && /^MG[\da-f]{32}$/i.test(service)
      ? { account, key, secret, service } : null;
  }

  private emailSettings() {
    if (!isEmailDeliveryEnabled(this.config)) return null;
    const get = (name: string) => this.config.get<string>('NOTIFICATIONS_SMTP_' + name);
    const host = get('HOST')?.trim(), user = get('USER')?.trim(), pass = get('PASS'), from = get('FROM_EMAIL')?.trim();
    const port = Number(get('PORT') ?? 465), secure = get('SECURE') ?? 'true', replyTo = get('REPLY_TO')?.trim();
    if (!host || /\s/.test(host) || !user || !pass || !from || !isEmail(from) || (replyTo && !isEmail(replyTo)) ||
      !Number.isInteger(port) || port < 1 || port > 65535 || !['true','false'].includes(secure)) return null;
    return { host, port, secure: secure === 'true', user, pass, from, replyTo,
      name: (get('FROM_NAME') || 'Authentic Evolution Co').replace(/[\r\n]/g, ' ').trim().slice(0, 80) || 'Authentic Evolution Co' };
  }

  ready(channel: BulkChannel) { return channel === 'EMAIL' ? !!this.emailSettings() : !!this.smsSettings(); }
  emailLimit() {
    const limit = Number(this.config.get<string>('BULK_EMAIL_DAILY_LIMIT') ?? 50);
    return Number.isSafeInteger(limit) && limit >= 1 && limit <= 3000 ? limit : 0;
  }

  messageForSms(content: NonNullable<BulkContent['sms']>) {
    const unsigned = ['Authentic Evolution Co: ' + content.text, content.link].filter(Boolean).join('\n');
    return unsigned + '\nReply STOP to opt out.';
  }

  async email(destination: string, content: NonNullable<BulkContent['email']>, photo?: Buffer, promotionAddress?: string): Promise<BulkOutcome> {
    const settings = this.emailSettings();
    if (!settings) return { status: 'SKIPPED', errorCode: 'EMAIL_UNAVAILABLE' };
    const reply = settings.replyTo || settings.from;
    const footer = promotionAddress ? [
      'Advertisement / Publicidad',
      settings.name + ' - ' + promotionAddress,
      'To stop promotional emails, reply with Unsubscribe. / Para dejar de recibir promociones, responde con Baja.',
    ] : [];
    const text = [content.text, content.link, ...footer].filter(Boolean).join('\n\n');
    const link = content.link ? '<p><a href="' + escape(content.link) + '">' + escape(content.link) + '</a></p>' : '';
    const html = '<!doctype html><html><body><p>' + escape(settings.name) + '</p><p>' + escape(content.text).replace(/\n/g, '<br>') + '</p>' + link + footer.map(line => '<p>' + escape(line) + '</p>').join('') + '</body></html>';
    try {
      const transport = nodemailer.createTransport<SMTPTransport.SentMessageInfo>({
        host: settings.host, port: settings.port, secure: settings.secure, requireTLS: !settings.secure,
        auth: { user: settings.user, pass: settings.pass }, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
        disableFileAccess: true, disableUrlAccess: true,
      } as SMTPTransport.Options);
      const sent = await transport.sendMail({ from: { name: settings.name, address: settings.from }, replyTo: settings.replyTo || (promotionAddress ? reply : undefined),
        to: destination, subject: content.subject, text, html,
        ...(promotionAddress ? { list: { unsubscribe: 'mailto:' + reply + '?subject=Unsubscribe' } } : {}),
        ...(photo ? { attachments: [{ filename: 'notification.jpg', content: photo, contentType: 'image/jpeg' }] } : {}) });
      const matches = (address: string | { address: string }) => (typeof address === 'string' ? address : address.address)?.toLowerCase() === destination;
      if (sent.rejected?.some(matches)) return { status: 'FAILED', errorCode: 'RECIPIENT_REJECTED' };
      return sent.accepted?.some(matches) ? { status: 'ACCEPTED' } : { status: 'UNKNOWN', errorCode: 'SMTP_UNCONFIRMED' };
    } catch (error) {
      const code = Number((error as { responseCode?: number })?.responseCode);
      return Number.isInteger(code) && code >= 400 && code < 600
        ? { status: 'FAILED', errorCode: 'SMTP_' + code } : { status: 'UNKNOWN', errorCode: 'SMTP_UNCONFIRMED' };
    }
  }

  async sms(destination: string, content: NonNullable<BulkContent['sms']>, mediaUrl?: string): Promise<BulkOutcome> {
    const settings = this.smsSettings();
    if (!settings) return { status: 'SKIPPED', errorCode: 'SMS_UNAVAILABLE' };
    const message = this.messageForSms(content);
    if (message.length > 1600) return { status: 'FAILED', errorCode: 'SMS_TOO_LONG' };
    const result = await (mediaUrl ? deliverSms(settings, destination, message, mediaUrl) : deliverSms(settings, destination, message));
    const sid = result.providerMessageSid;
    if (result.status === 'ACCEPTED') return validSid(result.providerMessageSid)
      ? { status: 'ACCEPTED', providerSid: result.providerMessageSid } : { status: 'UNKNOWN', errorCode: 'INVALID_PROVIDER_RESPONSE' };
    return { status: result.status === 'UNKNOWN' ? 'UNKNOWN' : result.status === 'UNAVAILABLE' ? 'SKIPPED' : 'FAILED',
      errorCode: result.errorCode, providerSid: sid && validSid(sid) ? sid : undefined };
  }

  async smsStatus(sid: string): Promise<BulkOutcome | null> {
    const settings = this.smsSettings();
    if (!settings || !validSid(sid)) return null;
    try {
      const { data } = await axios.get<{ sid?: string; status?: string; error_code?: number }>(
        'https://api.twilio.com/2010-04-01/Accounts/' + settings.account + '/Messages/' + sid + '.json',
        { auth: { username: settings.key, password: settings.secret }, timeout: 8000, maxRedirects: 0 });
      if (data?.sid !== sid) return null;
      if (data.status === 'delivered') return { status: 'DELIVERED' };
      if (['undelivered','failed','canceled'].includes(data.status ?? ''))
        return { status: 'FAILED', errorCode: Number.isInteger(data.error_code) ? String(data.error_code) : 'PROVIDER_' + data.status!.toUpperCase() };
    } catch { /* A status query is not another send. Leave acceptance unconfirmed. */ }
    return null;
  }
}
