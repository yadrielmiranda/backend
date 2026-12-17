import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { LogsService } from '@/logs/logs.service';
import { PrismaService } from '@/prisma/prisma.service';
import { PricingRulesService } from './pricing-rules.service';

describe('PricingRulesService', () => {
  const findUnique = jest.fn();
  let service: PricingRulesService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PricingRulesService,
        { provide: PrismaService, useValue: { pricingRule: { findUnique } } },
        { provide: LogsService, useValue: { log: jest.fn() } },
      ],
    }).compile();

    service = module.get<PricingRulesService>(PricingRulesService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('returns 404 when the pricing rule does not exist', async () => {
    findUnique.mockResolvedValueOnce(null);
    await expect(service.findOne(17)).rejects.toThrow(NotFoundException);
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 17 } }),
    );
  });
});
