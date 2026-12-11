import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { ConfigService } from '@nestjs/config';
import { NestExpressApplication } from '@nestjs/platform-express';
import { configureApp, configureStaticAssets } from './app-setup';
import { PUBLIC_PATH } from './config/public-path';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const configService = app.get(ConfigService);

  configureApp(app);

  // Serve static frontend files in production
  configureStaticAssets(app, PUBLIC_PATH);

  const port = configService.get('PORT', 3001);
  await app.listen(port);
  console.log(`🚀 Application running on http://localhost:${port}`);
  console.log(`📁 Serving static files from: ${PUBLIC_PATH}`);
}
bootstrap();
