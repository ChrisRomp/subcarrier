import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import { z } from "zod";

const healthResponseSchema = z.object({
  status: z.literal("ok"),
  service: z.literal("subcarrier"),
});

export function resolveWebRoot(moduleUrl: string = import.meta.url): string {
  const moduleDir = path.dirname(fileURLToPath(moduleUrl));
  return path.resolve(moduleDir, "../../web/dist");
}

export function buildApp() {
  const app = Fastify({ logger: process.env.NODE_ENV === "production" });

  app.get("/api/health", async () =>
    healthResponseSchema.parse({ status: "ok", service: "subcarrier" }),
  );

  const webRoot = resolveWebRoot();
  if (existsSync(webRoot)) {
    void app.register(fastifyStatic, { root: webRoot, prefix: "/" });
    app.get("/", async (_request, reply) => reply.sendFile("index.html"));
  }

  return app;
}
