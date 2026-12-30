/**
 * Collects the machine/runtime details PLAN.md requires alongside every
 * benchmark report: CPU, memory, OS, Node runtime, container engine versions,
 * and the exact repository state. Pure Node builtins; no dependencies.
 *
 * Usage:
 *   node benchmarks/collect-env.mjs
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { arch, cpus, platform, release, totalmem } from "node:os";

function inside(command, args) {
  try {
    return execFileSync(command, args, { encoding: "utf8" }).trim();
  } catch {
    return "NOT AVAILABLE";
  }
}

const rootPackage = JSON.parse(readFileSync("package.json", "utf8"));
const appPackage = JSON.parse(
  readFileSync("apps/mcp-server/package.json", "utf8"),
);

const firstCpu = cpus()[0] ?? { model: "unknown", speed: 0 };

const report = {
  generatedAt: new Date().toISOString(),
  repository: {
    commit: inside("git", ["rev-parse", "HEAD"]),
    branch: inside("git", ["rev-parse", "--abbrev-ref", "HEAD"]),
    dirty: inside("git", ["status", "--porcelain"]) !== "",
  },
  machine: {
    platform: platform(),
    release: release(),
    arch: arch(),
    cpuModel: firstCpu.model.trim(),
    logicalCores: cpus().length,
    totalMemoryBytes: totalmem(),
  },
  runtime: {
    node: process.version,
    packageManager: rootPackage.packageManager,
  },
  containers: {
    docker: inside("docker", ["--version"]),
    compose: inside("docker", ["compose", "version", "--short"]),
  },
  images: {
    postgres: "postgres:16-alpine",
    valkey: "valkey/valkey:8-alpine",
  },
  server: {
    name: appPackage.name,
    dependencies: appPackage.dependencies,
  },
  driver: {
    k6: inside("k6", ["version"]),
  },
};

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
