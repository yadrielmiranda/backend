import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '@/prisma/prisma.service';
import { LogsService } from './logs.service';

describe('LogsService', () => {
  const tx = {
    eventLog: { create: jest.fn() },
    tempLog: { create: jest.fn() },
  };
  const prisma = {
    $transaction: jest.fn((write: (db: typeof tx) => Promise<unknown>) =>
      write(tx),
    ),
  };
  let service: LogsService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [LogsService, { provide: PrismaService, useValue: prisma }],
    }).compile();

    service = module.get<LogsService>(LogsService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('links the temporary details to the event in the same transaction', async () => {
    tx.eventLog.create.mockResolvedValueOnce({ id: 17 });
    const meta = { reason: 'correction' };
    await service.log({ action: 'UPDATE', entityType: 'Estimate', meta });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.tempLog.create).toHaveBeenCalledWith({
      data: { eventId: 17, before: null, after: null, meta },
    });
  });
});
