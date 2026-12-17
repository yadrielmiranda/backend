import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { LogsService } from '@/logs/logs.service';
import { PrismaService } from '@/prisma/prisma.service';
import { DimensionPoliciesService } from './dimension-policies.service';

describe('DimensionPoliciesService', () => {
  const findUnique = jest.fn();
  let service: DimensionPoliciesService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DimensionPoliciesService,
        {
          provide: PrismaService,
          useValue: { dimensionPolicy: { findUnique } },
        },
        { provide: LogsService, useValue: { log: jest.fn() } },
      ],
    }).compile();

    service = module.get<DimensionPoliciesService>(DimensionPoliciesService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('returns 404 when the dimension policy does not exist', async () => {
    findUnique.mockResolvedValueOnce(null);
    await expect(service.getPolicy(17)).rejects.toThrow(NotFoundException);
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 17 } }),
    );
  });
});
