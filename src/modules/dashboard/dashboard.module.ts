import { Module } from '@nestjs/common';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';
import { RadarAtendimentoService } from './radar-atendimento.service';

@Module({
  controllers: [DashboardController],
  providers: [DashboardService, RadarAtendimentoService],
  exports: [DashboardService],
})
export class DashboardModule {}
