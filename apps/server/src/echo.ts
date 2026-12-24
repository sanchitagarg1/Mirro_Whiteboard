import { WS_PATHS } from '@mirro/shared';
import type { WebSocketRoute } from './websocket';

/**
 * P0 connectivity check: every message is sent straight back. The web page uses it to prove that a browser,
 * including a phone through the tunnel, can open a WebSocket to this server and measure the round trip.
 */
export const echoRoute: WebSocketRoute = {
  path: WS_PATHS.echo,
  maxPayload: 16 * 1024,
  onConnection(socket) {
    socket.on('message', (data, isBinary) => socket.send(data, { binary: isBinary }));
  },
};
