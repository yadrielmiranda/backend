import { Test, TestingModule } from '@nestjs/testing';
import { CoatingController } from './coating.controller';
import { CoatingService } from './coating.service';

describe('CoatingController', () => {
  const updateCoating = jest.fn();
  let controller: CoatingController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [CoatingController],
      providers: [{ provide: CoatingService, useValue: { updateCoating } }],
    }).compile();

    controller = module.get<CoatingController>(CoatingController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('deactivates the requested coating without replacing its other fields', async () => {
    const coating = { id: 14, name: 'Low-E', isActive: false };
    updateCoating.mockResolvedValueOnce(coating);

    await expect(
      controller.updateCoating(14, { isActive: false }),
    ).resolves.toEqual(coating);
    expect(updateCoating).toHaveBeenCalledWith({
      where: { id: 14 },
      data: { isActive: false },
    });
  });
});
