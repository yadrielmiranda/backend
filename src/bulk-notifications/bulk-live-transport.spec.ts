import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { BulkLiveTransport } from './bulk-live-transport';

// Match Nodemailer's CommonJS shape. A default export would hide this regression.
jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));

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
