import { Test, TestingModule } from '@nestjs/testing';
import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { DeliveryCoverageService } from '@/deliveries/delivery-coverage.service';
import { LogsService } from '@/logs/logs.service';
import { AccountWelcomeService } from '@/mail/account-welcome.service';
import { MailService } from '@/mail/mail.service';
import { PrismaService } from '@/prisma/prisma.service';
import { SmsConsentService } from '@/sms/sms-consent.service';
import { UsersService } from '@/users/users.service';
import { AuthService } from './auth.service';

describe('AuthService', () => {
  const findOneByIdentifier = jest.fn();
  let service: AuthService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: UsersService, useValue: { findOneByIdentifier } },
        { provide: PrismaService, useValue: {} },
        { provide: JwtService, useValue: {} },
        { provide: LogsService, useValue: {} },
        { provide: MailService, useValue: {} },
        { provide: SmsConsentService, useValue: {} },
        { provide: DeliveryCoverageService, useValue: {} },
        { provide: AccountWelcomeService, useValue: {} },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('rejects an inactive account before checking the password', async () => {
    findOneByIdentifier.mockResolvedValueOnce({ isActive: false });
    await expect(service.validateUser('inactive', 'test')).rejects.toThrow(
      UnauthorizedException,
    );
    expect(findOneByIdentifier).toHaveBeenCalledWith('inactive');
  });
});
