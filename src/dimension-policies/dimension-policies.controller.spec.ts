import { Test, TestingModule } from '@nestjs/testing';
import { DimensionPoliciesController } from './dimension-policies.controller';
import { DimensionPoliciesService } from './dimension-policies.service';

describe('DimensionPoliciesController', () => {
  const previewValidate = jest.fn();
  let controller: DimensionPoliciesController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [DimensionPoliciesController],
      providers: [
        { provide: DimensionPoliciesService, useValue: { previewValidate } },
      ],
    }).compile();

    controller = module.get<DimensionPoliciesController>(
      DimensionPoliciesController,
    );
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('preserves fractional dimensions and omits an empty reinforcement option', async () => {
    const result = { ok: false, reason: 'NOT_RATED' };
    previewValidate.mockResolvedValueOnce(result);

    await expect(
      controller.preview(10, 3, 7, '', '35.25', '80.5'),
    ).resolves.toEqual(result);
    expect(previewValidate).toHaveBeenCalledWith({
      idSystem: 10,
      idConfig: 3,
      idCrystal: 7,
      idReinforcementOption: undefined,
      widthIn: 35.25,
      heightIn: 80.5,
    });
  });
});
