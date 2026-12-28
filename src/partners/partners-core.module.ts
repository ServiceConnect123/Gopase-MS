import { Module } from '@nestjs/common';
import { FirebaseModule } from '../firebase/firebase.module';
import { PartnersCoreService } from './partners-core.service';

/** Atribución y comisiones. Lo importan Billing y Onboarding. */
@Module({ imports: [FirebaseModule], providers: [PartnersCoreService], exports: [PartnersCoreService] })
export class PartnersCoreModule {}
