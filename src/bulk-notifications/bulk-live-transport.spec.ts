import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import axios from 'axios';

jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn(), get: jest.fn() } }));
import { BulkLiveTransport } from './bulk-live-transport';

// Match Nodemailer's CommonJS shape. A default export would hide this regression.
jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));

describe('Comunicados phone transport', () => {
  it('submits a single MMS with text and media, tracks its MM SID, and leaves text-only sends unchanged', async () => {
    const sid = 'MM' + 'a'.repeat(32);
    const config = { get: (key: string) => ({
      NODE_ENV: 'production',
      TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32),
      TWILIO_API_KEY_SID: 'SK' + 'b'.repeat(32),
      TWILIO_API_KEY_SECRET: 'fixture',
      TWILIO_MESSAGING_SERVICE_SID: 'MG' + 'c'.repeat(32),
    } as Record<string, string>)[key] } as ConfigService;
    const transport = new BulkLiveTransport(config);
    const content = { text: 'A caption', link: 'https://example.invalid/' };
    const photo = 'https://api.example.invalid/photo?sig=fixture';
    jest.mocked(axios.post).mockResolvedValue({ status: 201, data: { sid } });
    expect(await transport.sms('+13055550123', content, photo)).toEqual({ status: 'ACCEPTED', providerSid: sid });
    expect(axios.post).toHaveBeenCalledTimes(1);
    const data = new URLSearchParams(jest.mocked(axios.post).mock.calls[0][1] as string);
    expect(data.get('Body')).toBe('Authentic Evolution Co: A caption\nhttps://example.invalid/\nReply STOP to opt out.');
    expect(data.getAll('MediaUrl')).toEqual([photo]);
    jest.mocked(axios.get).mockResolvedValue({ data: { sid, status: 'delivered' } });
    expect(await transport.smsStatus(sid)).toEqual({ status: 'DELIVERED' });
    await transport.sms('+13055550123', content);
    expect(new URLSearchParams(jest.mocked(axios.post).mock.calls[1][1] as string).has('MediaUrl')).toBe(false);
  });
});

describe('Comunicados SMTP transport', () => {
  it('calls sendMail and recognizes provider acceptance with an email photo', async () => {
    const env: Record<string, string> = {
      NODE_ENV: 'production',
      EMAIL_DELIVERY_ENABLED: 'true',
      NOTIFICATIONS_SMTP_HOST: 'smtp.example.invalid',
      NOTIFICATIONS_SMTP_USER: 'notifications@example.invalid',
      NOTIFICATIONS_SMTP_PASS: 'not-a-real-password',
      NOTIFICATIONS_SMTP_FROM_EMAIL: 'notifications@example.invalid',
    };
    const config = { get: (key: string) => env[key] } as ConfigService;
    const sendMail = jest.fn().mockResolvedValue({
      accepted: ['recipient@example.invalid'],
      rejected: [],
    });
    jest.mocked(nodemailer.createTransport).mockReturnValue({ sendMail } as never);
    const photo = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

    const result = await new BulkLiveTransport(config).email(
      'recipient@example.invalid',
      { subject: 'Update', text: 'Message', link: 'https://example.invalid/' },
      photo,
    );

    expect(nodemailer.createTransport).toHaveBeenCalledTimes(1);
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
      from: expect.objectContaining({ address: 'notifications@example.invalid' }),
      to: 'recipient@example.invalid',
      subject: 'Update',
      attachments: [{ filename: 'notification.jpg', content: photo, contentType: 'image/jpeg' }],
    }));
    expect(result).toEqual({ status: 'ACCEPTED' });
  });
});
