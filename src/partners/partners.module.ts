import { Module } from '@nestjs/common';
import { FirebaseModule } from '../firebase/firebase.module';
import { UsersModule } from '../users/users.module';
import { PlansModule } from '../plans/plans.module';
import { PartnersCoreModule } from './partners-core.module';
import { PartnersService } from './partners.service';
import { PartnerController, PartnerPublicoController, PartnersController } from './partners.controller';

@Module({
  imports: [FirebaseModule, UsersModule, PlansModule, PartnersCoreModule],
  controllers: [PartnersController, PartnerController, PartnerPublicoController],
  providers: [PartnersService],
})
export class PartnersModule {}
