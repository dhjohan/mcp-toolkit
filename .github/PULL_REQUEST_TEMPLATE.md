## Summary

<!-- What changed, why, and what is intentionally out of scope? -->

## Linked plan or issue

<!-- Link the plan step, issue, or advisory. Do not include private vulnerability details in a public PR. -->

## Security, privacy, and compatibility impact

- [ ] No secrets, credentials, private URLs, or personal data were added.
- [ ] Public interfaces, MCP protocol behavior, auth boundaries, and data handling were reviewed.
- [ ] New or changed dependencies were checked against the repository license and are available from their official registries.
- [ ] Rollback or recovery is documented for risky changes.

## Verification

Paste the commands actually run and their results:

```text
git diff --check
npx --yes pnpm@12.29.0 format:check
npx --yes pnpm@12.29.0 lint
npx --yes pnpm@12.29.0 typecheck
npx --yes pnpm@12.29.0 test
npx --yes pnpm@12.29.0 audit --audit-level high
```

<!-- If a check cannot run, explain the blocker. Do not weaken the check to make it pass. -->

## Checklist

- [ ] The change is limited to one logical task.
- [ ] No unrelated formatting, generated files, or local artifacts are included.
- [ ] Tests cover the new behavior or the reason they are not applicable is stated.
- [ ] Documentation is updated for user-facing or security-relevant behavior.
- [ ] Commit messages use Conventional Commits.
