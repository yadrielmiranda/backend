import { assertPaymentPlanAvailable } from '@/payment-plans/payment-plans.module';
import { loadActiveEarningsPlan } from '@/earnings-plans/earnings-plan';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { DealerMode, Prisma, User } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { CreateTechnicianDto, UpdateTechnicianDto } from './dto/create-technician.dto';
import { LogsService } from '@/logs/logs.service';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { getRoleName } from '@/auth/utils/get-role-name';
import { assertUsernameNotReserved } from '@/auth/client-username';
import { revokeSmsConsent } from '@/sms/sms-consent.helpers';
import { networkParentSelect } from '@/dealer-network/network-access';
import { normalizeAddressLine2 } from '@/common/address-line2';
import { isEmail } from 'class-validator';
import { AccountWelcomeService } from '@/mail/account-welcome.service';
import {
  isValidUsername,
  USERNAME_VALIDATION_MESSAGE,
} from '@/common/username-policy';

export type UserSafe = Omit<User,
  'password' | 'hideBalanceInHeader' | 'networkSuspendedByAdmin' | 'networkTaxRate' |
  'companyName' | 'estimatedMonthlySales' | 'yearsOfExperience'
> & {
  role: Prisma.RoleGetPayload<{
    include: { installationPriceProfile: true };
  }>;
  installationPriceProfile: Prisma.InstallationPriceProfileGetPayload<{}> | null;
};

type UserWithRoleAndPassword = Prisma.UserGetPayload<{
  include: { role: true };
}>;

@Injectable()
export class UsersService {
  constructor(
    private prisma: PrismaService,
    private logs: LogsService,
    private welcome: AccountWelcomeService,
  ) {}

  private normalizeMarkupOverride(value: string | null): Prisma.Decimal | null {
    if (value === null) return null;

    const markup = new Prisma.Decimal(value);

    if (markup.lte(-1)) {
      throw new BadRequestException(
        'Custom markup must be greater than -100%.',
      );
    }

    return markup;
  }

  private resolveDealerMode(params: {
    roleName: string;
    dealerMode?: DealerMode | null;
    fallbackMode?: DealerMode | null;
  }) {
    if (params.roleName !== 'dealer') return null;

    return params.dealerMode ?? params.fallbackMode ?? DealerMode.EXTERNAL;
  }

  private readonly safeSelect = {
    id: true,
    parentDealerId: true,
    networkMarkup: true,
    subdealerEarningsMode: true,
    subdealerEarningsPercent: true,
    parentDealer: { select: networkParentSelect },
    networkSuspended: true,
    username: true,
    firstName: true,
    lastName: true,
    email: true,
    contactEmail: true,
    phone: true,
    street: true,
    addressLine2: true,
    city: true,
    state: true,
    postalCode: true,
    markupOverride: true,
    isTaxExempt: true,
    dealerMode: true,
    dealerEarningsPlanId: true,
    dealerEarningsPlan: true,
    noInstallationDeposit: true,
    isActive: true,
    deletedAt: true,
    idRole: true,
    paymentPlanId: true,
    paymentPlan: true,
    installationPriceProfileId: true,
    installationPriceProfile: true,
    passwordUpdatedAt: true,
    createdAt: true,
    updatedAt: true,
    role: { include: { installationPriceProfile: true } },
  } satisfies Prisma.UserSelect;

  private userSnapshot(u: UserSafe) {
    return {
      id: u.id,
      username: u.username,
      email: u.email,
      contactEmail: u.contactEmail,
      firstName: u.firstName,
      lastName: u.lastName,
      phone: u.phone,
      street: u.street,
      addressLine2: u.addressLine2,
      city: u.city,
      state: u.state,
      postalCode: u.postalCode,
      idRole: u.idRole,
      roleName: u.role?.name ?? null,
      paymentPlanId: u.paymentPlanId,
      installationPriceProfileId: u.installationPriceProfileId ?? null,
      installationPriceProfileName: u.installationPriceProfile?.name ?? null,
      markupOverride: u.markupOverride ?? null,
      isTaxExempt: u.isTaxExempt ?? null,
      dealerMode: u.dealerMode ?? null,
      parentDealerId: u.parentDealerId ?? null,
      dealerEarningsPlanId: u.dealerEarningsPlanId ?? null,
      noInstallationDeposit: u.noInstallationDeposit,
      isActive: u.isActive ?? null,
      deletedAt: u.deletedAt ?? null,
      passwordUpdatedAt: u.passwordUpdatedAt ?? null,
    };
  }

  private diffChangedFields(
    before: UserSafe,
    after: UserSafe,
    dto: UpdateUserDto,
  ) {
    const changed: string[] = [];
    const cmp = (a: any, b: any) => (a ?? null) !== (b ?? null);

    if ('username' in dto && cmp(before.username, after.username))
      changed.push('username');
    if ('email' in dto && cmp(before.email, after.email)) changed.push('email');
    if ('contactEmail' in dto && cmp(before.contactEmail, after.contactEmail)) changed.push('contactEmail');
    if ('firstName' in dto && cmp(before.firstName, after.firstName))
      changed.push('firstName');
    if ('lastName' in dto && cmp(before.lastName, after.lastName))
      changed.push('lastName');
    if ('phone' in dto && cmp(before.phone, after.phone)) changed.push('phone');
    if ('street' in dto && cmp(before.street, after.street))
      changed.push('street');
    if ('addressLine2' in dto && cmp(before.addressLine2, after.addressLine2))
      changed.push('addressLine2');
    if ('city' in dto && cmp(before.city, after.city)) changed.push('city');
    if ('state' in dto && cmp(before.state, after.state)) changed.push('state');
    if ('postalCode' in dto && cmp(before.postalCode, after.postalCode))
      changed.push('postalCode');
    if ('paymentPlanId' in dto && cmp(before.paymentPlanId, after.paymentPlanId)) changed.push('paymentPlanId');
    if ('idRole' in dto && cmp(before.idRole, after.idRole))
      changed.push('idRole');
    if (
      'installationPriceProfileId' in dto &&
      cmp(before.installationPriceProfileId, after.installationPriceProfileId)
    ) {
      changed.push('installationPriceProfileId');
    }

    if (
      'markupOverride' in dto &&
      (before.markupOverride?.toString() ?? null) !==
        (after.markupOverride?.toString() ?? null)
    ) {
      changed.push('markupOverride');
    }

    if ('isTaxExempt' in dto && cmp(before.isTaxExempt, after.isTaxExempt)) {
      changed.push('isTaxExempt');
    }

    if ('dealerMode' in dto && cmp(before.dealerMode, after.dealerMode)) {
      changed.push('dealerMode');
    }
    if (cmp(before.dealerEarningsPlanId, after.dealerEarningsPlanId)) changed.push('dealerEarningsPlanId');

    if (cmp(before.noInstallationDeposit, after.noInstallationDeposit)) {
      changed.push('noInstallationDeposit');
    }

    if ('isActive' in dto && cmp(before.isActive, after.isActive)) {
      changed.push('isActive');
    }

    const passwordChanged = Boolean((dto as any)?.password);
    if (passwordChanged) changed.push('password');

    return { changedFields: changed, passwordChanged };
  }

  async userSafe(
    userWhereUniqueInput: Prisma.UserWhereUniqueInput,
  ): Promise<UserSafe> {
    const user = await this.prisma.user.findFirst({
      where: {
        ...userWhereUniqueInput,
        deletedAt: null,
      },
      select: this.safeSelect,
    });

    if (!user) {
      throw new NotFoundException(
        `User with ID #${userWhereUniqueInput.id} not found.`,
      );
    }

    return user as UserSafe;
  }

  async usersSafe(params: {
    skip?: number;
    take?: number;
    cursor?: Prisma.UserWhereUniqueInput;
    where?: Prisma.UserWhereInput;
    orderBy?: Prisma.UserOrderByWithRelationInput;
    includeDeleted?: boolean;
  }): Promise<UserSafe[]> {
    const { skip, take, cursor, where, orderBy } = params;

    const users = await this.prisma.user.findMany({
      skip,
      take,
      cursor,
      where: {
        ...(params.includeDeleted ? {} : { deletedAt: null }),
        ...(where ?? {}),
      },
      orderBy,
      select: this.safeSelect,
    });

    return users as UserSafe[];
  }

  async createUser(userData: CreateUserDto): Promise<UserSafe> {
    const { idRole, installationPriceProfileId, paymentPlanId, dealerMode, noInstallationDeposit, dealerEarningsPlanId, ...rest } =
      userData;
    const hashedPassword = await bcrypt.hash(rest.password, 10);

    const role = await this.prisma.role.findUnique({
      where: { id: idRole },
      select: { id: true, name: true },
    });
    if (!role) {
      throw new BadRequestException('The selected role does not exist.');
    }

    if (role.name === 'technician')
      throw new BadRequestException('Create a separate technician account using New technician.');
    if ('contactEmail' in userData)
      throw new BadRequestException('Contact email is only available for technician accounts.');
    this.assertCommercialContact(userData);

    const resolvedDealerMode = this.resolveDealerMode({
      roleName: role.name,
      dealerMode,
    });

    if (resolvedDealerMode !== DealerMode.INTERNAL && dealerEarningsPlanId != null)
      throw new BadRequestException('Earnings plans are only available for internal dealers.');

    if (installationPriceProfileId != null) {
      const profile = await this.prisma.installationPriceProfile.findFirst({
        where: { id: installationPriceProfileId, isActive: true },
        select: { id: true },
      });
      if (!profile) {
        throw new BadRequestException(
          'The selected installation price profile is unavailable.',
        );
      }
    }

    await assertPaymentPlanAvailable(this.prisma, paymentPlanId);
    const created = await this.prisma.$transaction(async tx => {
      const earningsPlan = resolvedDealerMode === DealerMode.INTERNAL
        ? await loadActiveEarningsPlan(tx, dealerEarningsPlanId) : null;
      const account = await tx.user.create({
        data: {
          ...rest,
          addressLine2: normalizeAddressLine2(userData.addressLine2),
          password: hashedPassword,
          ...(paymentPlanId ? { paymentPlan: { connect: { id: paymentPlanId } } } : {}),
          dealerMode: resolvedDealerMode,
          ...(earningsPlan ? { dealerEarningsPlan: { connect: { id: earningsPlan.planId } } } : {}),
          noInstallationDeposit: role.name === 'dealer' && noInstallationDeposit === true,
          role: { connect: { id: idRole } },
          ...(installationPriceProfileId
            ? { installationPriceProfile: { connect: { id: installationPriceProfileId } } }
            : {}),
        },
        select: this.safeSelect,
      });
      await this.welcome.enqueue(account.id, tx);
      return account;
    });

    return created as UserSafe;
  }

  async updateUser(params: {
    where: Prisma.UserWhereUniqueInput;
    data: UpdateUserDto;
  }): Promise<UserSafe> {
    const { where, data: userData } = params;
    const {
      idRole,
      installationPriceProfileId,
      paymentPlanId,
      markupOverride,
      dealerMode,
      noInstallationDeposit,
      dealerEarningsPlanId,
      ...rest
    } = userData;

    const existing = await this.prisma.user.findFirst({
      where: {
        ...where,
        deletedAt: null,
      },
      select: {
        id: true,
        idRole: true,
        parentDealerId: true,
        dealerMode: true,
        dealerEarningsPlanId: true,
        role: { select: { name: true } },
      },
    });

    if (!existing) {
      throw new NotFoundException(`User with ID #${where.id} not found.`);
    }

    if (existing.role.name === 'technician') {
      const allowed = new Set(['username', 'firstName', 'lastName', 'password', 'isActive', 'contactEmail']);
      if (Object.keys(userData).some((key) => !allowed.has(key)))
        throw new BadRequestException('Technician accounts cannot have a commercial role, contact or pricing settings.');
      Object.assign(rest, this.technicianFields(userData, true));
      if (userData.isActive !== undefined && typeof userData.isActive !== 'boolean')
        throw new BadRequestException('isActive must be a boolean.');
    } else {
      if ('contactEmail' in userData)
        throw new BadRequestException('Contact email is only available for technician accounts.');
      // PartialType omite null: la validación de servicio impide borrar contactos obligatorios.
      this.assertCommercialContact(userData, true);
    }

    const dataForPrisma: Prisma.UserUpdateInput = {
      ...rest,
      ...(userData.addressLine2 !== undefined ? { addressLine2: normalizeAddressLine2(userData.addressLine2) } : {}),
    };

    await assertPaymentPlanAvailable(this.prisma, paymentPlanId);
    if (paymentPlanId !== undefined) dataForPrisma.paymentPlan = paymentPlanId === null ? { disconnect: true } : { connect: { id: paymentPlanId } };
    let nextRoleName = existing.role.name;

    if (rest.password) {
      dataForPrisma.password = await bcrypt.hash(rest.password, 10);
      dataForPrisma.passwordUpdatedAt = new Date();
    }

    if (idRole) {
      const selectedRole = await this.prisma.role.findUnique({
        where: { id: idRole },
        select: { name: true },
      });
      if (!selectedRole) {
        throw new BadRequestException('The selected role does not exist.');
      }
      if (selectedRole.name === 'technician')
        throw new BadRequestException('Create a separate technician account instead of changing this account role.');
      nextRoleName = selectedRole.name;
      dataForPrisma.role = { connect: { id: idRole } };
    }

    if (existing.parentDealerId && (nextRoleName !== 'dealer' || (dealerMode != null && dealerMode !== existing.dealerMode) || dealerEarningsPlanId != null || markupOverride != null)) {
      throw new BadRequestException('Manage network account type, markup and earnings in My dealers.');
    }

    dataForPrisma.dealerMode = this.resolveDealerMode({
      roleName: nextRoleName,
      dealerMode,
      fallbackMode: existing.dealerMode,
    });
    if (nextRoleName !== 'dealer') {
      dataForPrisma.noInstallationDeposit = false;
    } else if (noInstallationDeposit !== undefined) {
      dataForPrisma.noInstallationDeposit = noInstallationDeposit === true;
    }

    if (installationPriceProfileId != null) {
      const profile = await this.prisma.installationPriceProfile.findFirst({
        where: { id: installationPriceProfileId, isActive: true },
        select: { id: true },
      });
      if (!profile) {
        throw new BadRequestException(
          'The selected installation price profile is unavailable.',
        );
      }
    }

    if (installationPriceProfileId !== undefined) {
      dataForPrisma.installationPriceProfile =
        installationPriceProfileId === null
          ? { disconnect: true }
          : { connect: { id: installationPriceProfileId } };
    }

    if (markupOverride !== undefined) {
      dataForPrisma.markupOverride =
        this.normalizeMarkupOverride(markupOverride);
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      if (existing.role.name === 'client' && rest.username !== undefined) {
        // Public client and dealer registrations hold this row exclusively while claiming a name.
        await tx.$queryRaw`SELECT id FROM PlatformTermsState WHERE id = 1 LOCK IN SHARE MODE`;
      }
      await tx.$queryRaw`SELECT id FROM User WHERE id = ${existing.id} FOR UPDATE`;
      const current = await tx.user.findUniqueOrThrow({
        where: { id: existing.id },
        select: { username: true, phone: true, dealerEarningsPlanId: true, dealerMode: true, role: { select: { name: true } } },
      });
      if (current.role.name === 'client' && rest.username !== undefined && rest.username !== current.username)
        dataForPrisma.username = await assertUsernameNotReserved(tx, rest.username);
      // Client profiles can contain the ZIP+4 validated for delivery. Other accounts use the existing five-digit format.
      if (current.role.name !== 'client' && rest.postalCode?.includes('-'))
        dataForPrisma.postalCode = rest.postalCode.split('-')[0];
      dataForPrisma.dealerMode = this.resolveDealerMode({
        roleName: idRole ? nextRoleName : current.role.name,
        dealerMode, fallbackMode: current.dealerMode,
      });
      if (current.role.name === 'dealer' && nextRoleName !== 'dealer' && await tx.user.count({ where: { parentDealerId: existing.id } }))
        throw new BadRequestException('An account with a dealer network must keep the dealer role.');
      const internalDealer = !existing.parentDealerId && dataForPrisma.dealerMode === DealerMode.INTERNAL;
      if (!existing.parentDealerId && current.dealerMode === 'INTERNAL' && dataForPrisma.dealerMode !== 'INTERNAL' &&
          await tx.user.count({ where: { parentDealerId: existing.id, dealerMode: 'INTERNAL' } }))
        throw new BadRequestException('Change internal subdealers to external before changing their parent dealer.');
      if (!internalDealer && dealerEarningsPlanId != null)
        throw new BadRequestException('Earnings plans are only available for internal dealers.');
      const planId = internalDealer
        ? dealerEarningsPlanId !== undefined ? dealerEarningsPlanId : current.dealerEarningsPlanId
        : null;
      const earningsChanged = planId !== (current.dealerEarningsPlanId ?? null);
      const needsPlan = internalDealer && (earningsChanged || dealerEarningsPlanId !== undefined || current.dealerMode !== DealerMode.INTERNAL);
      if (needsPlan) await loadActiveEarningsPlan(tx, planId);
      if (earningsChanged || dealerEarningsPlanId !== undefined) {
        dataForPrisma.dealerEarningsPlan = planId == null ? { disconnect: true } : { connect: { id: planId } };
      }
      const saved = await tx.user.update({ where, data: dataForPrisma, select: this.safeSelect });
      if (rest.isActive === false) {
        await revokeSmsConsent(tx, existing.id, 'ACCOUNT_DISABLED');
      } else if (rest.phone !== undefined && rest.phone !== current.phone) {
        await revokeSmsConsent(tx, existing.id, 'PHONE_CHANGED');
      }
      return saved;
    });

    return updated as UserSafe;
  }

  async deleteUser(where: Prisma.UserWhereUniqueInput): Promise<UserSafe> {
    const userId = where.id;

    if (!userId) {
      throw new BadRequestException('User id is required.');
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM User WHERE id = ${userId} FOR UPDATE`;
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          username: true,
          email: true,
          phone: true,
          deletedAt: true,
          _count: { select: { childDealers: { where: { deletedAt: null } } } },
        },
      });

      if (!user || user.deletedAt) {
        throw new NotFoundException(`User with ID #${userId} not found.`);
      }

      if (user._count?.childDealers) throw new BadRequestException('Delete the child accounts before deleting their parent dealer.');
      const now = new Date();

      await tx.session.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: now },
      });

      await tx.branding.updateMany({
        where: { userId },
        data: { isActive: false },
      });

      const deleted = await tx.user.update({
        where: { id: userId },
        data: {
          isActive: false,
          deletedAt: now,
          username: `deleted_${user.id}_${user.username}`,
          email: user.email === null ? null : `deleted_${user.id}_${user.email}`,
          contactEmail: null,
          phone: user.phone === null ? null : `+1000000${String(user.id).padStart(4, '0')}`,
        },
        select: this.safeSelect,
      });

      await revokeSmsConsent(tx, userId, 'ACCOUNT_DISABLED');

      return deleted as UserSafe;
    });
  }

  private assertCommercialContact(data: Partial<CreateUserDto>, partial = false) {
    for (const field of ['email', 'phone', 'street', 'city', 'state', 'postalCode'] as const) {
      if (partial && !(field in data)) continue;
      if (typeof data[field] !== 'string' || !data[field].trim())
        throw new BadRequestException(`${field} is required for non-technician accounts.`);
    }
  }

  private assertTechnicianPassword(password: string) {
    if (typeof password !== 'string' || password.length < 8 || Buffer.byteLength(password, 'utf8') > 72)
      throw new BadRequestException('Use a password with at least 8 characters and at most 72 UTF-8 bytes.');
  }

  private technicianFields(dto: CreateTechnicianDto | UpdateTechnicianDto, partial = false) {
    const data: Partial<CreateTechnicianDto> = {};
    for (const field of ['username', 'firstName', 'lastName'] as const) {
      if (partial && dto[field] === undefined) continue;
      const value = dto[field];
      if (field === 'username') {
        if (!isValidUsername(value))
          throw new BadRequestException(USERNAME_VALIDATION_MESSAGE);
        data.username = value.trim();
        continue;
      }
      if (typeof value !== 'string' || !value.trim() || value.trim().length > 100)
        throw new BadRequestException(`Enter a valid ${field}.`);
      data[field] = value.trim();
    }
    if (!partial || dto.password !== undefined) {
      this.assertTechnicianPassword(dto.password);
      data.password = dto.password;
    }
    if (dto.contactEmail !== undefined) {
      const value = dto.contactEmail;
      if (value !== null && typeof value !== 'string')
        throw new BadRequestException('Enter a valid contact email.');
      const normalized = value?.trim().toLowerCase() || null;
      if (normalized && (normalized.length > 254 || !isEmail(normalized)))
        throw new BadRequestException('Enter a valid contact email.');
      data.contactEmail = normalized;
    }
    return data;
  }

  async createTechnicianAsAdmin(dto: CreateTechnicianDto, actor: AuthUser): Promise<UserSafe> {
    const data = this.technicianFields(dto) as CreateTechnicianDto;
    const role = await this.prisma.role.findUnique({ where: { name: 'technician' }, select: { id: true } });
    if (!role) throw new BadRequestException('Apply the technician account migration before creating an account.');
    let created: UserSafe;
    const password = await bcrypt.hash(data.password, 10);
    try {
      created = await this.prisma.$transaction(async tx => {
        const account = await tx.user.create({
          data: {
            username: data.username, firstName: data.firstName, lastName: data.lastName,
            password, contactEmail: data.contactEmail ?? null,
            email: null, phone: null, street: null, addressLine2: null, city: null, state: null, postalCode: null,
            role: { connect: { id: role.id } },
            dealerMode: null, isTaxExempt: false, noInstallationDeposit: false,
          }, select: this.safeSelect,
        });
        await this.welcome.enqueue(account.id, tx);
        return account as UserSafe;
      });
    } catch (error) {
      if (error?.code === 'P2002') throw new ConflictException('This username is already in use. Choose another username.');
      throw error;
    }
    await this.logs.log({
      action: 'CREATE', entityType: 'User', entityId: created.id, userId: actor.id,
      message: `Technician account created (#${created.id})`, after: this.userSnapshot(created),
      meta: { source: 'UsersService.createTechnicianAsAdmin', actorUserId: actor.id, actorRole: getRoleName(actor) },
    });
    return created;
  }

  async updateTechnicianAsAdmin(id: number, dto: UpdateTechnicianDto, actor: AuthUser): Promise<UserSafe> {
    const existing = await this.userSafe({ id });
    if (existing.role.name !== 'technician')
      throw new BadRequestException('This is not a technician account.');
    const data = this.technicianFields(dto, true);
    try { return await this.updateUserAsAdmin(id, data, actor); }
    catch (error) {
      if (error?.code === 'P2002') throw new ConflictException('This username is already in use. Choose another username.');
      throw error;
    }
  }

  async createUserAsAdmin(
    userData: CreateUserDto,
    actor: AuthUser,
  ): Promise<UserSafe> {
    const created = await this.createUser(userData);

    await this.logs.log({
      action: 'CREATE',
      entityType: 'User',
      entityId: created.id,
      userId: actor.id,
      message: `User created (#${created.id})`,
      after: this.userSnapshot(created),
      meta: {
        source: 'UsersService.createUserAsAdmin',
        actorUserId: actor.id,
        actorRole: getRoleName(actor) ?? null,
      },
    });

    return created;
  }

  async updateUserAsAdmin(
    userId: number,
    userData: UpdateUserDto,
    actor: AuthUser,
  ): Promise<UserSafe> {
    if (userId === actor.id && userData.isActive === false) {
      throw new BadRequestException('You cannot deactivate your own user.');
    }

    const before = await this.userSafe({ id: userId });

    const updated = await this.updateUser({
      where: { id: userId },
      data: userData,
    });

    const { changedFields, passwordChanged } = this.diffChangedFields(
      before,
      updated,
      userData,
    );

    await this.logs.log({
      action: 'UPDATE',
      entityType: 'User',
      entityId: updated.id,
      userId: actor.id,
      message: `User updated (#${updated.id})`,
      before: this.userSnapshot(before),
      after: this.userSnapshot(updated),
      meta: {
        source: 'UsersService.updateUserAsAdmin',
        actorUserId: actor.id,
        actorRole: getRoleName(actor) ?? null,
        changedFields,
        targetUserId: updated.id,
      },
    });

    if (passwordChanged) {
      const sessions = await this.prisma.session.findMany({
        where: { userId, revokedAt: null },
        select: { id: true },
      });

      await this.prisma.session.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });

      for (const s of sessions) {
        await this.logs.log({
          action: 'LOGOUT',
          entityType: 'Session',
          entityId: 0,
          userId,
          message: `Session ended (password changed by admin) (sid: ${s.id})`,
          meta: {
            source: 'UsersService.updateUserAsAdmin',
            reason: 'PASSWORD_CHANGED',
            sessionId: s.id,
            actorUserId: actor.id,
            actorRole: getRoleName(actor) ?? null,
            targetUserId: userId,
          },
        });
      }
    }

    return updated;
  }

  async setUserActiveAsAdmin(
    userId: number,
    isActive: boolean,
    actor: AuthUser,
  ): Promise<UserSafe> {
    if (userId === actor.id && !isActive) {
      throw new BadRequestException('You cannot deactivate your own user.');
    }

    const before = await this.userSafe({ id: userId });

    const updated = await this.updateUser({
      where: { id: userId },
      data: { isActive },
    });

    if (!isActive) {
      const sessions = await this.prisma.session.findMany({
        where: { userId, revokedAt: null },
        select: { id: true },
      });

      await this.prisma.session.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });

      for (const s of sessions) {
        await this.logs.log({
          action: 'LOGOUT',
          entityType: 'Session',
          entityId: 0,
          userId,
          message: `Session ended (user deactivated by admin) (sid: ${s.id})`,
          meta: {
            source: 'UsersService.setUserActiveAsAdmin',
            reason: 'USER_DEACTIVATED',
            sessionId: s.id,
            actorUserId: actor.id,
            actorRole: getRoleName(actor) ?? null,
            targetUserId: userId,
          },
        });
      }
    }

    await this.logs.log({
      action: 'UPDATE',
      entityType: 'User',
      entityId: updated.id,
      userId: actor.id,
      message: isActive
        ? `User activated (#${updated.id})`
        : `User deactivated (#${updated.id})`,
      before: this.userSnapshot(before),
      after: this.userSnapshot(updated),
      meta: {
        source: 'UsersService.setUserActiveAsAdmin',
        actorUserId: actor.id,
        actorRole: getRoleName(actor) ?? null,
        targetUserId: updated.id,
        changedFields: ['isActive'],
      },
    });

    return updated;
  }

  async deleteOwnUser(actor: AuthUser): Promise<UserSafe> {
    const actorRole = getRoleName(actor);

    if (actorRole === 'admin') {
      throw new BadRequestException('Admins cannot delete themselves.');
    }

    const before = await this.userSafe({ id: actor.id });

    const sessions = await this.prisma.session.findMany({
      where: { userId: actor.id, revokedAt: null },
      select: { id: true },
    });

    const deleted = await this.deleteUser({ id: actor.id });

    await this.logs.log({
      action: 'DELETE',
      entityType: 'User',
      entityId: before.id,
      userId: before.id,
      message: `User deleted own account (#${before.id})`,
      before: this.userSnapshot(before),
      after: this.userSnapshot(deleted),
      meta: {
        source: 'UsersService.deleteOwnUser',
        actorUserId: actor.id,
        actorRole,
        targetUserId: before.id,
        revokedSessionIds: sessions.map((s) => s.id),
      },
    });

    for (const s of sessions) {
      await this.logs.log({
        action: 'LOGOUT',
        entityType: 'Session',
        entityId: 0,
        userId: actor.id,
        message: `Session ended (user deleted own account) (sid: ${s.id})`,
        meta: {
          source: 'UsersService.deleteOwnUser',
          reason: 'USER_SELF_DELETED',
          sessionId: s.id,
          actorUserId: actor.id,
          actorRole,
          targetUserId: actor.id,
        },
      });
    }

    return deleted;
  }

  async deleteUserAsAdmin(userId: number, actor: AuthUser): Promise<UserSafe> {
    if (userId === actor.id) {
      throw new BadRequestException('You cannot delete your own user.');
    }

    const before = await this.userSafe({ id: userId });

    const sessions = await this.prisma.session.findMany({
      where: { userId, revokedAt: null },
      select: { id: true },
    });

    const deleted = await this.deleteUser({ id: userId });

    await this.logs.log({
      action: 'DELETE',
      entityType: 'User',
      entityId: before.id,
      userId: actor.id,
      message: `User deleted (#${before.id})`,
      before: this.userSnapshot(before),
      after: this.userSnapshot(deleted),
      meta: {
        source: 'UsersService.deleteUserAsAdmin',
        actorUserId: actor.id,
        actorRole: getRoleName(actor) ?? null,
        targetUserId: before.id,
        revokedSessionIds: sessions.map((s) => s.id),
      },
    });

    for (const s of sessions) {
      await this.logs.log({
        action: 'LOGOUT',
        entityType: 'Session',
        entityId: 0,
        userId,
        message: `Session ended (user deleted by admin) (sid: ${s.id})`,
        meta: {
          source: 'UsersService.deleteUserAsAdmin',
          reason: 'USER_DELETED',
          sessionId: s.id,
          actorUserId: actor.id,
          actorRole: getRoleName(actor) ?? null,
          targetUserId: userId,
        },
      });
    }

    return deleted;
  }

  async userWithPassword(
    where: Prisma.UserWhereUniqueInput,
  ): Promise<UserWithRoleAndPassword> {
    const user = await this.prisma.user.findFirst({
      where: {
        ...where,
        deletedAt: null,
        isActive: true,
      },
      include: { role: true },
    });

    if (!user) {
      throw new NotFoundException(`User with ID #${where.id} not found.`);
    }

    return user;
  }

  async findOneByIdentifier(
    identifier: string,
  ): Promise<UserWithRoleAndPassword | null> {
    return this.prisma.user.findFirst({
      where: {
        deletedAt: null,
        isActive: true,
        OR: [{ username: identifier }, { email: identifier }],
      },
      include: { role: true },
    });
  }
}
