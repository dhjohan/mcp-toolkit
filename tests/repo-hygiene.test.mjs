import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { accessSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

/** @param {string} relativePath */
function read(relativePath) {
  return readFileSync(resolve(root, relativePath), "utf8");
}

function trackedFiles() {
  const output = execFileSync("git", ["ls-files"], {
    cwd: root,
    encoding: "utf8",
  });
  return output.split(/\r?\n/u).filter(Boolean);
}

test("required public-repository governance files exist", () => {
  const required = [
    ".editorconfig",
    ".env.example",
    ".gitattributes",
    ".github/CODEOWNERS",
    "CONTRIBUTING.md",
    ".github/PULL_REQUEST_TEMPLATE.md",
    ".github/dependabot.yml",
    ".github/workflows/ci.yml",
    ".gitignore",
    ".gitleaks.toml",
    ".pre-commit-config.yaml",
    "AGENTS.md",
    "ARCHITECTURE.md",
    "HANDOFF.md",
    "LICENSE",
    "SECURITY.md",
    "docs/PLAN.md",
  ];

  for (const file of required) {
    assert.doesNotThrow(
      () => accessSync(resolve(root, file)),
      `${file} must exist`,
    );
  }
});

test("forbidden local and credential files are not tracked", () => {
  const forbidden =
    /(^|\/)(\.env(?:\..*)?$|\.mcp\.json$|credentials\.json$|service-account.*\.json$|.*\.(pem|key|p12|pfx|keystore)$)/i;

  assert.deepEqual(
    trackedFiles().filter(
      (file) => forbidden.test(file) && file !== ".env.example",
    ),
    [],
  );
});

test("local environment template contains no credential material", () => {
  const envExample = read(".env.example");
  assert.doesNotMatch(envExample, /BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY/);
  assert.doesNotMatch(
    envExample,
    /(AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk_live_|xox[abprs]-|password\s*=|secret\s*=|token\s*=)/i,
  );
});

test("workflow uses read-only top-level permissions and pinned action SHAs", () => {
  const workflow = read(".github/workflows/ci.yml");
  assert.match(workflow, /^permissions:\s*\r?\n\s+contents:\s+read\s*$/m);
  assert.doesNotMatch(workflow, /pull_request_target/);

  const actionReferences = workflow.match(/uses:\s*[^\s#]+/g) ?? [];
  for (const reference of actionReferences) {
    const ref = reference
      .replace(/^uses:\s*/, "")
      .split("@")
      .at(1);
    assert.match(
      ref ?? "",
      /^[0-9a-f]{40}$/,
      `${reference} must use a full commit SHA`,
    );
  }
});

test("AGENTS.md stays focused and public-safe", () => {
  const agents = read("AGENTS.md");
  assert.ok(
    agents.split(/\r?\n/u).length <= 150,
    "AGENTS.md must remain at or below 150 lines",
  );
  assert.doesNotMatch(agents, /BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY/);
  assert.doesNotMatch(agents, /gh[pousr]_[A-Za-z0-9_]+/);
});
