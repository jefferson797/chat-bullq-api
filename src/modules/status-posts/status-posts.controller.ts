import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard, OrgGuard, RolesGuard } from '../../common/guards';
import { CurrentChannelAccess, CurrentOrg, CurrentUser } from '../../common/decorators';
import type { ChannelAccess } from '../iam/channel-access/channel-access.service';
import { StatusPostsService } from './status-posts.service';
import { CreateStatusPostDto } from './dto/create-status-post.dto';

@ApiTags('Status posts (stories)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, OrgGuard, RolesGuard)
@Controller('status-posts')
export class StatusPostsController {
  constructor(private readonly service: StatusPostsService) {}

  @Get('channels')
  @ApiOperation({ summary: 'Canais que podem publicar stories (Zappfy)' })
  channels(
    @CurrentOrg('id') orgId: string,
    @CurrentChannelAccess() access: ChannelAccess,
  ) {
    return this.service.listChannels(orgId, access);
  }

  @Get()
  @ApiOperation({ summary: 'Histórico de stories publicados' })
  list(
    @CurrentOrg('id') orgId: string,
    @CurrentChannelAccess() access: ChannelAccess,
    @Query('limit') limit?: string,
  ) {
    return this.service.list(orgId, access, limit ? Number(limit) : undefined);
  }

  @Post()
  @ApiOperation({ summary: 'Publicar um story (status do WhatsApp)' })
  create(
    @CurrentOrg('id') orgId: string,
    @CurrentUser() user: { id?: string; name?: string },
    @CurrentChannelAccess() access: ChannelAccess,
    @Body() dto: CreateStatusPostDto,
  ) {
    return this.service.create(orgId, user, dto, access);
  }
}
