import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { RatingsController } from './ratings.controller';
import { RatingsService, CSAT_QUEUE } from './ratings.service';
import { CsatInviteProcessor } from './csat-invite.processor';

@Module({
  imports: [BullModule.registerQueue({ name: 'outbound-messages' }, { name: CSAT_QUEUE })],
  controllers: [RatingsController],
  providers: [RatingsService, CsatInviteProcessor],
  exports: [RatingsService],
})
export class RatingsModule {}
