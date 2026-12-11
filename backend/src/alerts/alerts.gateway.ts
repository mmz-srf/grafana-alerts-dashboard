import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
} from '@nestjs/websockets';
import { Logger, Inject, forwardRef, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Server, Socket } from 'socket.io';
import { DisplayAlert } from './grafana.service';
import { AlertsService } from './alerts.service';
import { getDefaultSettings } from '../config/default-settings';
import { SessionService } from '../auth/session.service';

// How often open sockets are checked for an expired session.
const SESSION_SWEEP_MS = 60 * 1000;

@WebSocketGateway({
  cors: {
    origin: '*',
  },
})
export class AlertsGateway
  implements
    OnGatewayInit,
    OnGatewayConnection,
    OnGatewayDisconnect,
    OnModuleDestroy
{
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(AlertsGateway.name);
  private readonly allowedOrigins: string[];
  private sweepTimer?: NodeJS.Timeout;
  private unsubscribe?: () => void;

  constructor(
    @Inject(forwardRef(() => AlertsService))
    private alertsService: AlertsService,
    private readonly sessions: SessionService,
    config: ConfigService,
  ) {
    this.allowedOrigins = config
      .get<string>('CORS_ORIGIN', '')
      .split(',')
      .map((o) => o.trim())
      .filter((o) => o && o !== '*');
  }

  afterInit(server: Server) {
    // Authenticate at the handshake. The browser sends the session cookie with
    // it because the socket is same-origin. A rejected client receives
    // `connect_error` with message 'unauthorized'.
    server.use((socket, next) => {
      if (!this.sessions.enabled) return next();
      // Cookies are sent along with cross-site websocket requests as well, and
      // CORS does not apply to them, so check the Origin ourselves.
      if (!this.isOriginAllowed(socket.handshake.headers)) {
        return next(new Error('unauthorized'));
      }
      const session = this.sessions.resolveSession(socket.handshake.headers.cookie);
      if (!session) return next(new Error('unauthorized'));
      socket.data.user = session.user;
      socket.data.sid = session.sid;
      socket.data.expiresAt = session.expiresAt;
      next();
    });

    if (this.sessions.enabled) {
      // Logout closes that session's sockets right away; the sweep below
      // closes sockets whose session ran out (or was revoked on a path that
      // didn't notify us, e.g. loaded from the revocation file).
      this.unsubscribe = this.sessions.onRevoked((sid) =>
        this.disconnectWhere((socket) => socket.data.sid === sid),
      );
      this.sweepTimer = setInterval(
        () => this.disconnectWhere((socket) => this.isSessionOver(socket)),
        SESSION_SWEEP_MS,
      );
      this.sweepTimer.unref();
    }
    this.logger.log('WebSocket Gateway initialized');
  }

  onModuleDestroy() {
    clearInterval(this.sweepTimer);
    this.unsubscribe?.();
  }

  handleConnection(client: Socket) {
    this.logger.log(`Client connected: ${client.id}`);
    // Send default settings to newly connected client
    this.sendDefaultSettings(client);
    // Send current alerts to newly connected client
    this.sendInitialAlerts(client);
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`Client disconnected: ${client.id}`);
  }

  @SubscribeMessage('getAlerts')
  async handleGetAlerts(client: Socket) {
    try {
      const alerts = await this.alertsService.getAlerts();
      client.emit('alerts', alerts);
    } catch (error) {
      client.emit('error', { message: 'Failed to fetch alerts' });
    }
  }

  @SubscribeMessage('getSettings')
  handleGetSettings(client: Socket) {
    this.sendDefaultSettings(client);
  }

  broadcastAlerts(alerts: DisplayAlert[]) {
    this.server.emit('alerts', alerts);
  }

  broadcastError(message: string) {
    this.server.emit('error', { message });
  }

  private isSessionOver(socket: Socket): boolean {
    const sid: string = socket.data.sid;
    // The cookie is renewed over HTTP while the socket stays open, so prefer
    // the newest expiry this instance has seen for the session.
    const expiresAt = Math.max(
      socket.data.expiresAt ?? 0,
      this.sessions.expiryOf(sid) ?? 0,
    );
    return expiresAt <= Date.now() || this.sessions.isRevoked(sid);
  }

  private disconnectWhere(predicate: (socket: Socket) => boolean) {
    for (const socket of this.server.sockets.sockets.values()) {
      if (!predicate(socket)) continue;
      this.logger.log(`Closing socket ${socket.id}: session ended`);
      socket.emit('sessionEnded');
      socket.disconnect(true);
    }
  }

  /** Same host as the request, a configured CORS_ORIGIN, or a local dev origin. */
  private isOriginAllowed(headers: Record<string, string | string[] | undefined>) {
    const origin = headers.origin;
    if (typeof origin !== 'string') return true; // not a browser
    if (this.allowedOrigins.includes(origin)) return true;
    try {
      const url = new URL(origin);
      if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return true;
      const forwardedHost = headers['x-forwarded-host'];
      const host = (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost) ?? headers.host;
      return typeof host === 'string' && url.host === host.split(',')[0].trim();
    } catch {
      return false;
    }
  }

  private sendDefaultSettings(client: Socket) {
    const settings = getDefaultSettings();
    client.emit('defaultSettings', settings);
  }

  private async sendInitialAlerts(client: Socket) {
    try {
      const alerts = await this.alertsService.getAlerts();
      client.emit('alerts', alerts);
    } catch (error) {
      client.emit('error', { message: 'Failed to fetch initial alerts' });
    }
  }
}
