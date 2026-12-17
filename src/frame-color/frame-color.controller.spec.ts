import { Test, TestingModule } from '@nestjs/testing';
import { FrameColorController } from './frame-color.controller';
import { FrameColorService } from './frame-color.service';

describe('FrameColorController', () => {
  const updateColor = jest.fn();
  let controller: FrameColorController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [FrameColorController],
      providers: [{ provide: FrameColorService, useValue: { updateColor } }],
    }).compile();

    controller = module.get<FrameColorController>(FrameColorController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('removes a frame color from global defaults without disabling it', async () => {
    const color = { id: 5, isGlobal: false, isActive: true };
    updateColor.mockResolvedValueOnce(color);

    await expect(
      controller.updateFColor(5, { isGlobal: false }),
    ).resolves.toEqual(color);
    expect(updateColor).toHaveBeenCalledWith({
      where: { id: 5 },
      data: { isGlobal: false },
    });
  });
});
