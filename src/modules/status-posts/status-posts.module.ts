import { Module } from '@nestjs/common';
import { ZappfyModule } from '../channel-hub/adapters/zappfy/zappfy.module';
import { StatusPostsController } from './status-posts.controller';
import { StatusPostsService } from './status-posts.service';

@Module({
  imports: [ZappfyModule],
  controllers: [StatusPostsController],
  providers: [StatusPostsService],
})
export class StatusPostsModule {}
