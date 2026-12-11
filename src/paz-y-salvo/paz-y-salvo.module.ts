import { Module } from '@nestjs/common';
import { FirebaseModule } from '../firebase/firebase.module';
import { PaymentsModule } from '../payments/payments.module';
import { AvisosModule } from '../avisos/avisos.module';
import { PazYSalvoService } from './paz-y-salvo.service';
import { PazYSalvoController } from './paz-y-salvo.controller';

@Module({
  imports: [FirebaseModule, PaymentsModule, AvisosModule],
  controllers: [PazYSalvoController],
  providers: [PazYSalvoService],
})
export class PazYSalvoModule {}
