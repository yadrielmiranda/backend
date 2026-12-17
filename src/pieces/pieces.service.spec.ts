import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { PiecesService } from './pieces.service';

describe('PiecesService', () => {
  const findUnique = jest.fn();
  let service: PiecesService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PiecesService,
        { provide: PrismaService, useValue: { piece: { findUnique } } },
      ],
    }).compile();

    service = module.get<PiecesService>(PiecesService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('returns 404 when the piece does not exist', async () => {
    findUnique.mockResolvedValueOnce(null);
    await expect(service.piece({ id: 17 })).rejects.toThrow(NotFoundException);
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 17 } }),
    );
  });
});
