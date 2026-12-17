import { Test, TestingModule } from '@nestjs/testing';
import { CrystalController } from './crystals.controller';
import { CrystalService } from './crystals.service';

describe('CrystalController', () => {
  const crystal = jest.fn();
  let controller: CrystalController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [CrystalController],
      providers: [{ provide: CrystalService, useValue: { crystal } }],
    }).compile();

    controller = module.get<CrystalController>(CrystalController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('looks up the requested glass by ID', async () => {
    const glass = { id: 7, glass: 'Laminated' };
    crystal.mockResolvedValueOnce(glass);

    await expect(controller.getCrystalById(7)).resolves.toEqual(glass);
    expect(crystal).toHaveBeenCalledWith({ id: 7 });
  });
});
