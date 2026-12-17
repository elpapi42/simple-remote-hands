import { createServer, type Server, type Socket } from "node:net";

/** Whether a hub address is reached over a WebSocket (through a proxy that carries TCP that way) instead of plain TCP. */
export function isWebSocketAddress(address: string): boolean {
  return /^wss?:\/\//.test(address);
}

/** A local port that stands for the hub while `close` is not called. */
export interface Route {
  /** What the ZeroMQ socket connects to. */
  endpoint: string;
  close(): Promise<void>;
}

/** Above this much unsent data, reading from the local connection waits. */
const HIGH_WATER = 8 * 1024 * 1024;
const MAX_RETRY_DELAY_MS = 5000;

/**
 * Carries TCP to a hub that is only reachable as a WebSocket, as it is behind a Cloudflare Tunnel or another proxy
 * that turns a WebSocket into a TCP connection. Each connection to the local port becomes one WebSocket, and bytes are
 * copied both ways unread: the encryption and the key check stay between this machine and the hub. ZeroMQ connects
 * to the local port and reconnects by itself when a WebSocket ends.
 */
export async function openRoute(address: string): Promise<Route> {
  if (!isWebSocketAddress(address)) return { endpoint: address, close: async () => {} };
  const sockets = new Set<Socket>();
  let failures = 0;

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    const ws = new WebSocket(address);
    ws.binaryType = "arraybuffer";
    let opened = false;
    let early: Buffer[] | undefined = [];
    let waiting: NodeJS.Timeout | undefined;

    const forward = (chunk: Buffer) => {
      // Node's buffers from a socket are never shared memory, which is all the type objects to.
      ws.send(chunk as Uint8Array<ArrayBuffer>);
      if (ws.bufferedAmount > HIGH_WATER && !waiting) {
        socket.pause();
        waiting = setInterval(() => {
          if (ws.bufferedAmount > HIGH_WATER / 2) return;
          clearInterval(waiting);
          waiting = undefined;
          socket.resume();
        }, 20);
      }
    };
    const end = () => {
      if (waiting) clearInterval(waiting);
      // A hub that cannot be reached would otherwise be dialed again at once: the local connection always succeeds,
      // so ZeroMQ sees no reason to wait. Holding it a moment is what spaces the attempts.
      const delay = opened ? 0 : Math.min(250 * 2 ** failures++, MAX_RETRY_DELAY_MS);
      setTimeout(() => socket.destroy(), delay).unref();
    };

    socket.on("data", (chunk: Buffer) => (early ? early.push(chunk) : forward(chunk)));
    ws.addEventListener("open", () => {
      opened = true;
      failures = 0;
      for (const chunk of early ?? []) forward(chunk);
      early = undefined;
    });
    ws.addEventListener("message", (event) => {
      if (!socket.destroyed) socket.write(Buffer.from(event.data as ArrayBuffer));
    });
    ws.addEventListener("close", end);
    ws.addEventListener("error", end);
    socket.on("error", () => {});
    socket.on("close", () => {
      sockets.delete(socket);
      if (waiting) clearInterval(waiting);
      if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) ws.close();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as { port: number };
  return {
    endpoint: `tcp://127.0.0.1:${port}`,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
