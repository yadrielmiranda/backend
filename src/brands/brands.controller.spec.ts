import { Test, TestingModule } from '@nestjs/testing';
import { BrandsController } from './brands.controller';
import { BrandsService } from './brands.service';

describe('BrandsController', () => {
  const brands = jest.fn();
  let controller: BrandsController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [BrandsController],
      providers: [{ provide: BrandsService, useValue: { brands } }],
    }).compile();

    controller = module.get<BrandsController>(BrandsController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('passes numeric pagination to the brand list', async () => {
    const page = [{ id: 21, name: 'Example' }];
    brands.mockResolvedValueOnce(page);

    await expect(controller.getAllBrands('10', '20')).resolves.toEqual(page);
    expect(brands).toHaveBeenCalledWith({ take: 10, skip: 20 });
  });
});
