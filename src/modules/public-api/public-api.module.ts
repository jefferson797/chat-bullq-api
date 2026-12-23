import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { PublicMeController } from './controllers/public-me.controller';
import { PublicDashboardController } from './controllers/public-dashboard.controller';
import { PublicContactsController } from './controllers/public-contacts.controller';
import { PublicMessagesController } from './controllers/public-messages.controller';
import { PublicMessagesService } from './services/public-messages.service';
import { PublicInboxController } from './controllers/public-inbox.controller';
import { PublicInboxService } from './services/public-inbox.service';
import { PublicConversationsController } from './controllers/public-conversations.controller';
import { PublicRatingsController } from './controllers/public-ratings.controller';
import { MessagingModule } from '../messaging/messaging.module';
import { DashboardModule } from '../dashboard/dashboard.module';
import { AuthModule } from '../auth/auth.module';

@Module({
  imports: [
    AuthModule,
    DashboardModule,
    MessagingModule,
    BullModule.registerQueue({ name: 'outbound-messages' }),
  ],
  controllers: [
    PublicMeController,
    PublicDashboardController,
    PublicContactsController,
    PublicMessagesController,
    PublicInboxController,
    PublicConversationsController,
    PublicRatingsController,
  ],
  providers: [PublicMessagesService, PublicInboxService],
})
export class PublicApiModule {}
