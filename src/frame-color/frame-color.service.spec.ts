import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { FrameColorService } from './frame-color.service';

describe('FrameColorService', () => {
  const findUnique = jest.fn();
  let service: FrameColorService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FrameColorService,
        { provide: PrismaService, useValue: { frameColor: { findUnique } } },
      ],
    }).compile();

    service = module.get<FrameColorService>(FrameColorService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('returns 404 when the frame color does not exist', async () => {
    findUnique.mockResolvedValueOnce(null);
    await expect(service.color({ id: 17 })).rejects.toThrow(NotFoundException);
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 17 } }),
    );
  });
});
