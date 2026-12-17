import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { ConfigSService } from './config-s.service';

describe('ConfigSService', () => {
  const findUnique = jest.fn();
  let service: ConfigSService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ConfigSService,
        { provide: PrismaService, useValue: { config: { findUnique } } },
      ],
    }).compile();

    service = module.get<ConfigSService>(ConfigSService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('returns 404 when the configuration does not exist', async () => {
    findUnique.mockResolvedValueOnce(null);
    await expect(service.config({ id: 17 })).rejects.toThrow(NotFoundException);
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 17 } }),
    );
  });
});
