import {
  GenericContainer,
  Wait,
  type StartedTestContainer,
} from "testcontainers";

export type ValkeyFixture = {
  /** Connection URL for the ephemeral Valkey instance. */
  url: string;
  close: () => Promise<void>;
};

/**
 * Starts an ephemeral Valkey container for rate-limiter integration tests.
 *
 * No credentials are configured: the container is reachable only on a random
 * loopback-mapped port for the lifetime of the test, keeping the fixture free
 * of credential material.
 */
export async function startValkey(): Promise<ValkeyFixture> {
  const container: StartedTestContainer = await new GenericContainer(
    "valkey/valkey:8-alpine",
  )
    .withExposedPorts(6379)
    .withWaitStrategy(Wait.forLogMessage("Ready to accept connections", 1))
    // Allow a generous budget for pulling the image on a cold runner.
    .withStartupTimeout(120_000)
    .start();

  const host = container.getHost();
  const port = container.getMappedPort(6379);

  return {
    url: `redis://${host}:${port}`,
    close: async () => {
      await container.stop();
    },
  };
}
