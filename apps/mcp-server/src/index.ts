import { createApp } from "./app.js";
import { loadConfig } from "./config.js";

const config = loadConfig();
const { app, close } = createApp(config);

const server = app.listen(config.port, config.host, () => {
  process.stderr.write(
    `${JSON.stringify({
      event: "listening",
      host: config.host,
      port: config.port,
      responseMode: config.responseMode,
      database: config.databaseUrl ? "configured" : "disabled",
    })}\n`,
  );
});

function shutdown(signal: string) {
  process.stderr.write(`${JSON.stringify({ event: "shutdown", signal })}\n`);
  server.close(() => {
    void close().then(() => {
      process.exit(0);
    });
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
