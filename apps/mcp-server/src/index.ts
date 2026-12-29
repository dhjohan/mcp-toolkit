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

let shuttingDown = false;

function shutdown(signal: string) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  process.stderr.write(`${JSON.stringify({ event: "shutdown", signal })}\n`);
  // Never let a stuck connection or pool prevent process exit.
  const forceExit = setTimeout(() => {
    process.exit(1);
  }, 10_000);
  forceExit.unref();
  server.close(() => {
    void close().then(
      () => {
        process.exit(0);
      },
      (error: unknown) => {
        process.stderr.write(
          `${JSON.stringify({
            event: "shutdown_error",
            name: error instanceof Error ? error.name : "unknown",
          })}\n`,
        );
        process.exit(1);
      },
    );
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
