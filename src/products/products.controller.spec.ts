import { Test, TestingModule } from '@nestjs/testing';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';

describe('ProductsController', () => {
  const findAllWithBrands = jest.fn();
  let controller: ProductsController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [ProductsController],
      providers: [
        { provide: ProductsService, useValue: { findAllWithBrands } },
      ],
    }).compile();

    controller = module.get<ProductsController>(ProductsController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('passes the requested page size and zero offset when listing products with brands', async () => {
    const page = [{ id: 1, name: 'Fixed Window', brandProducts: [] }];
    findAllWithBrands.mockResolvedValueOnce(page);

    await expect(controller.findAllWithBrands('20', '0')).resolves.toEqual(
      page,
    );
    expect(findAllWithBrands).toHaveBeenCalledWith({ take: 20, skip: 0 });
  });
});
