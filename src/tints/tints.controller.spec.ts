import { Test, TestingModule } from '@nestjs/testing';
import { TintController } from './tints.controller';
import { TintService } from './tints.service';

describe('TintController', () => {
  const tint = jest.fn();
  let controller: TintController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [TintController],
      providers: [{ provide: TintService, useValue: { tint } }],
    }).compile();

    controller = module.get<TintController>(TintController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('looks up the requested tint by ID', async () => {
    const glassTint = { id: 8, color: 'Grey' };
    tint.mockResolvedValueOnce(glassTint);

    await expect(controller.getTintById(8)).resolves.toEqual(glassTint);
    expect(tint).toHaveBeenCalledWith({ id: 8 });
  });
});
