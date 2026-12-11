import { Module } from '@nestjs/common';
import { SheetsModule } from '../sheets/sheets.module';
import { PaymentsModule } from '../payments/payments.module';
import { FirebaseModule } from '../firebase/firebase.module';
import { PropertiesModule } from '../properties/properties.module';
import { HomeService } from './home.service';
import { HomeController } from './home.controller';

@Module({
  imports: [SheetsModule, PaymentsModule, FirebaseModule, PropertiesModule],
  controllers: [HomeController],
  providers: [HomeService],
  exports: [HomeService],
})
export class HomeModule {}
