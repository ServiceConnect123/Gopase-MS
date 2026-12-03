import { Module } from '@nestjs/common';
import { FirebaseModule } from '../firebase/firebase.module';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { AccesosService } from './accesos.service';

/** Entrega de accesos por el WhatsApp global cuando el residente escribe primero. */
@Module({
  imports: [FirebaseModule, WhatsappModule],
  providers: [AccesosService],
  exports: [AccesosService],
})
export class AccesosModule {}
