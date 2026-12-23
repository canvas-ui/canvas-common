import { Server } from 'socket.io';

export function attachSocketIO(app, options) {
  const io = new Server(app.server, options);
  app.decorate('io', io);
  app.addHook('preClose', async () => { io.local.disconnectSockets(true); });
  app.addHook('onClose', async () => { await io.close(); });
}
