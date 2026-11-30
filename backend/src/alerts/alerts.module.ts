import { Module } from '@nestjs/common';
import { AlertsGateway } from './alerts.gateway';
import { GrafanaService } from './grafana.service';
import { AlertsService } from './alerts.service';
import { AlertsController } from './alerts.controller';
import { AuthModule } from '../auth/auth.module';

@Module({
  imports: [AuthModule],
  controllers: [AlertsController],
  providers: [AlertsGateway, GrafanaService, AlertsService],
})
export class AlertsModule {}
