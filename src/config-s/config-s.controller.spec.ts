import { Test, TestingModule } from '@nestjs/testing';
import { ConfigSController } from './config-s.controller';
import { ConfigSService } from './config-s.service';

describe('ConfigSController', () => {
  const updateConfig = jest.fn();
  let controller: ConfigSController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [ConfigSController],
      providers: [{ provide: ConfigSService, useValue: { updateConfig } }],
    }).compile();

    controller = module.get<ConfigSController>(ConfigSController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('disconnects the category when it is explicitly cleared', async () => {
    const config = { id: 12, categoryId: null };
    updateConfig.mockResolvedValueOnce(config);

    await expect(
      controller.updateConfig(12, { categoryId: null }),
    ).resolves.toEqual(config);
    expect(updateConfig).toHaveBeenCalledWith({
      where: { id: 12 },
      categoryId: null,
      data: { category: { disconnect: true } },
    });
  });
});
