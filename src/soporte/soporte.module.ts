import { Module } from '@nestjs/common';
import { FirebaseModule } from '../firebase/firebase.module';
import { DriveModule } from '../drive/drive.module';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { SoporteService } from './soporte.service';
import { SoporteConsolaController, SoporteController } from './soporte.controller';

@Module({
  imports: [FirebaseModule, DriveModule, WhatsappModule],
  controllers: [SoporteController, SoporteConsolaController],
  providers: [SoporteService],
  exports: [SoporteService],
})
export class SoporteModule {}
