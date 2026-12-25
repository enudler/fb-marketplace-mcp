#!/usr/bin/env node
import { createServer as createHttpServer } from "node:http";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PlaywrightBrowserAdapter } from "./browser.js";
import { loadConfig, type Config } from "./config.js";
import { createHttpHandler, stdioMaxBufferSize } from "./http.js";
import { createServer, type Deps } from "./server.js";
import { createShutdown } from "./shutdown.js";
import { Store } from "./store.js";

// stdout carries the stdio protocol, so all logging goes to stderr.
const log = (message: string) => process.stderr.write(`${message}\n`);

function readConfig(): Config {
  try {
    return loadConfig(process.env);
  } catch (error) {
    log(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

async function main(): Promise<void> {
  const config = readConfig();
  const store = new Store(config.dataDir);
  const browser = new PlaywrightBrowserAdapter({ dataDir: config.dataDir, loginUrl: config.loginUrl });
  const deps: Deps = { config, store, browser, clock: () => new Date() };

  let closeTransport: () => unknown;
  if (config.transport === "http") {
    const http = createHttpServer(createHttpHandler(deps));
    http.on("error", (error) => {
      log(`http server error: ${error.message}`);
      process.exit(1);
    });
    http.listen(config.port, config.host, () => log(`listening on ${config.host}:${config.port}`));
    closeTransport = () => {
      // Do not wait for in-flight requests here: browser.close() waits for the running operation.
      http.close();
      http.closeIdleConnections();
    };
  } else {
    const server = createServer(deps);
    await server.connect(
      new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: stdioMaxBufferSize(config) }),
    );
    closeTransport = () => server.close();
  }

  const shutdown = createShutdown({
    steps: [closeTransport, () => browser.close(), () => store.close()],
    exit: (code) => process.exit(code),
    log,
  });
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  if (config.transport === "stdio") process.stdin.on("end", () => void shutdown());
}

main().catch((error: unknown) => {
  log(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
