import { Test, TestingModule } from '@nestjs/testing';
import { PricingRulesController } from './pricing-rules.controller';
import { PricingRulesService } from './pricing-rules.service';

describe('PricingRulesController', () => {
  const findAvailableCrystals = jest.fn();
  let controller: PricingRulesController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [PricingRulesController],
      providers: [
        { provide: PricingRulesService, useValue: { findAvailableCrystals } },
      ],
    }).compile();

    controller = module.get<PricingRulesController>(PricingRulesController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('passes the system, configuration and current rule to the glass lookup', async () => {
    const glass = [{ id: 7, glass: 'Laminated', isActive: true }];
    findAvailableCrystals.mockResolvedValueOnce(glass);

    await expect(
      controller.findAvailableCrystals({
        idSystem: 10,
        idConfig: 3,
        excludeRuleId: 12,
      }),
    ).resolves.toEqual(glass);
    expect(findAvailableCrystals).toHaveBeenCalledWith({
      idSystem: 10,
      idConfig: 3,
      excludeRuleId: 12,
    });
  });
});
