import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { ConfigService } from '@nestjs/config';
import { NestExpressApplication } from '@nestjs/platform-express';
import { join } from 'path';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const configService = app.get(ConfigService);

  app.disable('x-powered-by');
  // Behind an ingress/reverse proxy, set AUTH_TRUST_PROXY (number of proxies,
  // e.g. 1) so req.ip is the real client for the login rate limit.
  const trustProxy = configService.get<string>('AUTH_TRUST_PROXY', '').trim();
  if (trustProxy) {
    app.set(
      'trust proxy',
      /^\d+$/.test(trustProxy)
        ? Number(trustProxy)
        : trustProxy === 'true'
          ? true
          : trustProxy === 'false'
            ? false
            : trustProxy,
    );
  }

  // Enable CORS for frontend (development)
  app.enableCors({
    origin: configService.get('CORS_ORIGIN', '*'),
    credentials: true,
  });

  // Serve static frontend files in production
  const publicPath = join(__dirname, '..', 'public');
  app.useStaticAssets(publicPath);

  const port = configService.get('PORT', 3001);
  await app.listen(port);
  console.log(`🚀 Application running on http://localhost:${port}`);
  console.log(`📁 Serving static files from: ${publicPath}`);
}
bootstrap();
