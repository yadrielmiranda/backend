import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { CoatingService } from './coating.service';

describe('CoatingService', () => {
  const findUnique = jest.fn();
  let service: CoatingService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CoatingService,
        { provide: PrismaService, useValue: { coating: { findUnique } } },
      ],
    }).compile();

    service = module.get<CoatingService>(CoatingService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('returns 404 when the coating does not exist', async () => {
    findUnique.mockResolvedValueOnce(null);
    await expect(service.coating({ id: 17 })).rejects.toThrow(
      NotFoundException,
    );
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 17 } }),
    );
  });
});
