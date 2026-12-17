import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { CrystalService } from './crystals.service';

describe('CrystalService', () => {
  const findUnique = jest.fn();
  let service: CrystalService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CrystalService,
        { provide: PrismaService, useValue: { crystal: { findUnique } } },
      ],
    }).compile();

    service = module.get<CrystalService>(CrystalService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('returns 404 when the crystal does not exist', async () => {
    findUnique.mockResolvedValueOnce(null);
    await expect(service.crystal({ id: 17 })).rejects.toThrow(
      NotFoundException,
    );
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 17 } }),
    );
  });
});
