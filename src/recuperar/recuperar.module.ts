import { Module } from '@nestjs/common';
import { FirebaseModule } from '../firebase/firebase.module';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { AuthModule } from '../auth/auth.module';
import { RecuperarService } from './recuperar.service';
import { RecuperarController } from './recuperar.controller';

@Module({
  imports: [FirebaseModule, WhatsappModule, AuthModule],
  controllers: [RecuperarController],
  providers: [RecuperarService],
})
export class RecuperarModule {}
