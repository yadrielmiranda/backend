import { NotificationsModule } from '@/notifications/notifications.module';
import { Module } from '@nestjs/common';
import { MaterialRevisionsModule } from '@/estimates/material-revisions/material-revisions.module';
import { PrismaModule } from '@/prisma/prisma.module';
import {
  ContractsController,
  PublicContractsController,
} from './contracts.controller';
import { ContractsService } from './contracts.service';
import { ContractPdfService } from './contract-pdf.service';
import { ContractStorageService } from './contract-storage.service';

@Module({
  imports: [PrismaModule, MaterialRevisionsModule, NotificationsModule],
  controllers: [ContractsController, PublicContractsController],
  providers: [ContractsService, ContractPdfService, ContractStorageService],
  exports: [ContractsService],
})
export class ContractsModule {}
