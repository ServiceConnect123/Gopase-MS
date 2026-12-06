import { Module } from '@nestjs/common';
import { FirebaseModule } from '../firebase/firebase.module';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { ConsolaController } from './consola.controller';
import { ConsolaService } from './consola.service';

/**
 * Consola del superadmin. No importa AgenteModule: los casos, pausas e
 * historial del agente se leen/escriben directo en RTDB (sin dependencias
 * circulares). La auditoría (ActivityAuditModule) es global.
 */
@Module({
  imports: [FirebaseModule, WhatsappModule],
  controllers: [ConsolaController],
  providers: [ConsolaService],
})
export class ConsolaModule {}
