import { Module } from '@nestjs/common';
import { FirebaseModule } from '../firebase/firebase.module';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { PaymentsModule } from '../payments/payments.module';
import { PropertiesModule } from '../properties/properties.module';
import { AvisosModule } from '../avisos/avisos.module';
import { GuestsService } from './guests.service';
import { GuestsController } from './guests.controller';

@Module({
  imports: [FirebaseModule, WhatsappModule, PaymentsModule, PropertiesModule, AvisosModule],
  controllers: [GuestsController],
  providers: [GuestsService],
  exports: [GuestsService],
})
export class GuestsModule {}
