## Summary / 变更说明

<!-- Briefly describe what this PR changes and why. -->

## Related Issues / 关联 Issue

<!-- e.g. Fixes #123 -->

## Verification / 验证记录

<!-- List the commands run and results (or attach screenshots for UI changes in Light/Dark + zh-CN/en-US). -->

- [ ] `npm run check:rules`
- [ ] `npm run check:supply-chain`
- [ ] `npm run format:check && npm run lint`
- [ ] `npm run typecheck && npm run build && npm run check:bundle`
- [ ] `npm run test:ui`
- [ ] `npm run test:audit` (and `test:e2e` / `visual:baseline` for runtime or UI changes)

## Engineering Iron Rules Checklist / 工程铁则自检

- [ ] Every modified/added code file is **≤ 950 lines** (no `*Part2` / `*Refined` / `*Polish` patch sheets).
- [ ] Every code filename is **PascalCase with zero hyphens (`-`)**.
- [ ] Any file/directory cleanup uses **OS Trash** (`SafeTrash` / `shell.trashItem`), never permanent delete.
- [ ] All new UI strings are localized in both `zh-CN` and `en-US` (zero raw CJK in `packages/ui/src/`).
- [ ] No forbidden provider integrations or non-permissive third-party dependencies introduced.
