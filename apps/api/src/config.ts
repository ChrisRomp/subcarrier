import { z } from "zod";

const serverConfigSchema = z.object({
  HOST: z.string().trim().min(1).default("0.0.0.0"),
  PORT: z.coerce.number().int().min(1).max(65_535).default(8080),
});

export function loadServerConfig(env: NodeJS.ProcessEnv = process.env) {
  const config = serverConfigSchema.parse(env);

  return { host: config.HOST, port: config.PORT };
}
