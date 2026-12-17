import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { TintService } from './tints.service';

describe('TintService', () => {
  const findUnique = jest.fn();
  let service: TintService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TintService,
        { provide: PrismaService, useValue: { tint: { findUnique } } },
      ],
    }).compile();

    service = module.get<TintService>(TintService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('returns 404 when the tint does not exist', async () => {
    findUnique.mockResolvedValueOnce(null);
    await expect(service.tint({ id: 17 })).rejects.toThrow(NotFoundException);
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 17 } }),
    );
  });
});
