import { Module } from '@nestjs/common';
import { FirebaseModule } from '../firebase/firebase.module';
import { PropertiesModule } from '../properties/properties.module';
import { ReportsService } from './reports.service';
import { ReportsController } from './reports.controller';
import { FinanceImportService } from './finance-import.service';

@Module({
  imports: [FirebaseModule, PropertiesModule],
  controllers: [ReportsController],
  providers: [ReportsService, FinanceImportService],
  exports: [ReportsService],
})
export class ReportsModule {}
