import type { Server } from "node:http";

/**
 * Stops accepting connections and waits for open requests to finish. After
 * `timeoutMs` the rest are cut off. Resolves to whether everything finished.
 */
export function closeServer(server: Server, timeoutMs: number): Promise<{ drained: boolean }> {
  return new Promise((resolve, reject) => {
    let drained = true;
    const timer = setTimeout(() => {
      drained = false;
      server.closeAllConnections();
    }, timeoutMs);

    server.close((error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve({ drained });
    });
  });
}
