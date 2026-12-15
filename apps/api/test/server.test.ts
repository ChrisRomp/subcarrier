import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { startServer } from "../src/server.js";

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not determine free port")));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

describe("startServer", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it("writes startup errors to stderr when NODE_ENV is not production", async () => {
    const app = buildApp();
    const listenError = new Error("EADDRINUSE");
    vi.spyOn(app, "listen").mockRejectedValue(listenError);
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const started = await startServer({
      app,
      env: { HOST: "127.0.0.1", PORT: "8080", NODE_ENV: "development" },
    });

    expect(started).toBeUndefined();
    expect(consoleErrorSpy).toHaveBeenCalledWith(listenError);
    expect(process.exitCode).toBe(1);
    await app.close();
  });

  it.each(["SIGTERM", "SIGINT"] as const)(
    "closes Fastify gracefully on %s and detaches signal handlers",
    async (signal) => {
      const app = buildApp();
      const signalTarget = new EventEmitter();
      const closeSpy = vi.spyOn(app, "close");
      const port = await getFreePort();

      try {
        const started = await startServer({
          app,
          env: { HOST: "127.0.0.1", PORT: String(port), NODE_ENV: "test" },
          signalTarget,
        });

        expect(started).toBe(app);
        expect(signalTarget.listenerCount("SIGTERM")).toBe(1);
        expect(signalTarget.listenerCount("SIGINT")).toBe(1);

        signalTarget.emit(signal);
        await vi.waitFor(() => {
          expect(closeSpy).toHaveBeenCalledTimes(1);
        });

        expect(signalTarget.listenerCount("SIGTERM")).toBe(0);
        expect(signalTarget.listenerCount("SIGINT")).toBe(0);
      } finally {
        await app.close();
      }
    },
  );
});
