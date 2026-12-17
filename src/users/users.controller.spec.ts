import { Test, TestingModule } from '@nestjs/testing';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

describe('UsersController', () => {
  const usersSafe = jest.fn();
  let controller: UsersController;

  beforeEach(async () => {
    usersSafe.mockReset();
    const module: TestingModule = await Test.createTestingModule({
      controllers: [UsersController],
      providers: [{ provide: UsersService, useValue: { usersSafe } }],
    }).compile();

    controller = module.get<UsersController>(UsersController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it.each([
    { query: undefined, includeDeleted: false },
    { query: 'false', includeDeleted: false },
    { query: 'true', includeDeleted: true },
  ])(
    'handles includeDeleted=$query in the user list',
    async ({ query, includeDeleted }) => {
      const users = [{ id: 3, username: 'example' }];
      usersSafe.mockResolvedValueOnce(users);

      await expect(controller.getAllUsers(query)).resolves.toEqual(users);
      expect(usersSafe).toHaveBeenCalledWith({ includeDeleted });
    },
  );
});
