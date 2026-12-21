import { DealerNetworkModule } from './dealer-network/dealer-network.module';
import { PaymentPlansModule } from './payment-plans/payment-plans.module';
import { EarningsPlansModule } from './earnings-plans/earnings-plans.module';
import { CompanyProfitsModule } from './company-profits/company-profits.module';
import { MyBalanceModule } from './my-balance/my-balance.module';
import { ContractsModule } from './contracts/contracts.module';
import { PlatformTermsModule } from './platform-terms/platform-terms.module';
import { PlatformTermsGuard } from './platform-terms/platform-terms.guard';
import { Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ResponsePrivacyInterceptor } from './common/response-privacy.interceptor';
import { AppController } from './app.controller';
import { DashboardController } from './dashboard/dashboard.controller';
import { AppService } from './app.service';
import { ProductsModule } from './products/products.module';
import { SystemsModule } from './systems/systems.module';
import { UsersModule } from './users/users.module';
import { FrameColorModule } from './frame-color/frame-color.module';
import { CoatingModule } from './coating/coating.module';
import { CrystalsModule } from './crystals/crystals.module';
import { TintsModule } from './tints/tints.module';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { EstimatesModule } from './estimates/estimates.module';
import { PiecesModule } from './pieces/pieces.module';
import { BrandsModule } from './brands/brands.module';
import { ConfigSModule } from './config-s/config-s.module';
import { RolesModule } from './roles/roles.module';
import { OrdersModule } from './orders/orders.module';
import { PricingRulesModule } from './pricing-rules/pricing-rules.module';
import { PricingRangesModule } from './pricing-ranges/pricing-ranges.module';
import { NotificationsModule } from './notifications/notifications.module';
import { BulkNotificationsModule } from './bulk-notifications/bulk-notifications.module';
import { GlobalParametersModule } from './global-parameters/global-parameters.module';
import { DimensionPoliciesModule } from './dimension-policies/dimension-policies.module';
import { GeoModule } from './geo/geo.module';
import { JwtAuthGuard } from './auth/guards/auth/auth.guard';
import { RolesGuard } from './auth/guards/roles/roles.guard';
import { ConfigModule } from '@nestjs/config';
import { SessionTouchGuard } from './auth/guards/auth/session-touch.guard';
import { BrandingsModule } from './brandings/brandings.module';
import { PaymentsModule } from './payments/payments.module';
import { LogsModule } from './logs/logs.module';
import { MuntinPatternsModule } from './muntin-patterns/muntin-patterns.module';
import { MuntinTypesModule } from './muntin-types/muntin-types.module';
import { ActiveOptionsModule } from './active-options/active-options.module';
import { PreparationOptionsModule } from './preparation-options/preparation-options.module';
import { SillOptionsModule } from './sill-options/sill-options.module';
import { ReinforcementOptionsModule } from './reinforcement-options/reinforcement-options.module';
import { ConfigCategoriesModule } from './config-categories/config-categories.module';
import { LinearPricingRulesModule } from "./linear-pricing-rules/linear-pricing-rules.module";
import { ScheduleModule } from '@nestjs/schedule';
import { InstallationModule } from './installation/installation.module';
import { PrivacyModule } from './privacy/privacy.module';
import { DeliveriesModule } from './deliveries/deliveries.module';
import { WarehouseModule } from './warehouse/warehouse.module';
import { MaterialsModule } from './materials/materials.module';
import { SmsConsentModule } from './sms/sms-consent.module';
import { ReferralsModule } from './referrals/referrals.module';
import { EnergyRatingsModule } from './energy-ratings/energy-ratings.module';
import { GarageDesignsModule } from './garage-designs/garage-designs.module';
import { DoorDesignsModule } from './door-designs/door-designs.module';
import { FactoryPaymentsModule } from './factory-payments/factory-payments.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true, // para que ConfigService funcione en todo el app
    }),
    ScheduleModule.forRoot(),

    PrismaModule,
    ContractsModule,
    PlatformTermsModule,
    ProductsModule,
    SystemsModule,
    UsersModule,
    DealerNetworkModule,
    FrameColorModule,
    ConfigSModule,
    CoatingModule,
    PrivacyModule,
    CrystalsModule,
    TintsModule,
    AuthModule,
    EstimatesModule,
    PiecesModule,
    BrandsModule,
    RolesModule,
    OrdersModule,
    PricingRulesModule,
    PricingRangesModule,
    NotificationsModule,
    BulkNotificationsModule,
    GlobalParametersModule,
    DimensionPoliciesModule,
    GeoModule,
    BrandingsModule,
    PaymentsModule,
    PaymentPlansModule,
    EarningsPlansModule,
    CompanyProfitsModule,
    MyBalanceModule,
    LogsModule,
    MuntinPatternsModule,
    MuntinTypesModule,
    ActiveOptionsModule,
    PreparationOptionsModule,
    SillOptionsModule,
    ReinforcementOptionsModule,
    ConfigCategoriesModule,
    LinearPricingRulesModule,
    InstallationModule,
    DeliveriesModule,
    SmsConsentModule,
    ReferralsModule,
    WarehouseModule,
    MaterialsModule,
    EnergyRatingsModule,
    GarageDesignsModule,
    DoorDesignsModule,
    FactoryPaymentsModule,
  ],
  controllers: [AppController, DashboardController],
  providers: [
    AppService,
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_GUARD, useClass: SessionTouchGuard },
    { provide: APP_GUARD, useClass: PlatformTermsGuard },
    { provide: APP_INTERCEPTOR, useClass: ResponsePrivacyInterceptor },
  ],
})
export class AppModule { }
