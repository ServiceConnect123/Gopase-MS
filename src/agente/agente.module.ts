import { Module } from '@nestjs/common';
import { FirebaseModule } from '../firebase/firebase.module';
import { PaymentsModule } from '../payments/payments.module';
import { PropertiesModule } from '../properties/properties.module';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { AgenteService } from './agente.service';

/** Agente de atención al cliente en el WhatsApp global de GoPase. */
@Module({
  imports: [FirebaseModule, PaymentsModule, PropertiesModule, WhatsappModule],
  providers: [AgenteService],
})
export class AgenteModule {}
