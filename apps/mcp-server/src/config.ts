import { z } from "zod";

const configSchema = z.object({
  MCP_RESPONSE_MODE: z.enum(["json", "sse"]).default("json"),
  PORT: z
    .string()
    .regex(/^(0|[1-9]\d{0,4})$/)
    .default("3000")
    .transform(Number)
    .refine((port) => port <= 65535, "PORT must be between 0 and 65535"),
});

export type AppConfig = {
  host: "127.0.0.1";
  port: number;
  responseMode: "json" | "sse";
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = configSchema.parse({
    MCP_RESPONSE_MODE: env.MCP_RESPONSE_MODE,
    PORT: env.PORT,
  });

  return {
    // Authentication is intentionally absent in this walking skeleton.
    // Do not make this configurable until the resource-server phase lands.
    host: "127.0.0.1",
    port: parsed.PORT,
    responseMode: parsed.MCP_RESPONSE_MODE,
  };
}
