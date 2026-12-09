import { Module } from '@nestjs/common';
import { FirebaseModule } from '../firebase/firebase.module';
import { PaymentsModule } from '../payments/payments.module';
import { BillingModule } from '../billing/billing.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PasarelasService } from './pasarelas.service';
import { PasarelasController } from './pasarelas.controller';

@Module({
  imports: [FirebaseModule, PaymentsModule, BillingModule, NotificationsModule],
  controllers: [PasarelasController],
  providers: [PasarelasService],
  exports: [PasarelasService],
})
export class PasarelasModule {}
