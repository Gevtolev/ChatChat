# P0 上线安全加固实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在不引入上游 RC UI、Projects 或计费模型变化的前提下，回移上线前必须处理的依赖、认证、解析器和 Agent 计费修复。

**Architecture:** 以当前 ChatChat `main` 为基线，按安全边界拆成四个可独立审查和回退的提交。行为修复先移植上游回归测试并确认 RED，再手工融合最小实现；依赖升级仅调整 manifest、override 与 lockfile，并以生产依赖审计、构建和完整测试作为准入门槛。

**Tech Stack:** Node.js 24、TypeScript、Express、React、Jest、npm workspaces、MongoDB/Mongoose。

## Global Constraints

- 不合并 Projects、聊天搜索、侧栏筛选或其他上游 UI 重构。
- 不整体合并或 cherry-pick `v0.8.8-rc3`；每项修复必须能追溯到上游提交并适配当前 fork。
- 保留 `credits`、`purchasedCredits`、原子扣费、provider 拒绝且无输出不计费等 ChatChat 语义。
- 不引入上游 refill/balance 语义，不削弱现有 plan/quota gating。
- 所有行为变更遵循 RED → GREEN；每个任务独立提交，只暂存明确路径。
- 本分支不合并 `main`、不 push `main`、不触发 Coolify 或任何生产部署。

---

### Task 1: 登录、2FA 与 OAuth 浏览器绑定

**Files:**
- Create: `packages/api/src/middleware/origin.ts`
- Create: `packages/api/src/middleware/origin.spec.ts`
- Create: `packages/api/src/oauth/state.ts`
- Create: `packages/api/src/oauth/state.spec.ts`
- Create: `api/server/middleware/requireSameOrigin.js`
- Create: `api/server/routes/auth.cross-site.test.js`
- Create: `api/server/routes/oauth.state.test.js`
- Modify: `packages/api/src/middleware/index.ts`
- Modify: `packages/api/src/oauth/index.ts`
- Modify: `packages/data-provider/src/config.ts`
- Modify: `api/server/middleware/index.js`
- Modify: `api/server/routes/auth.js`
- Modify: `api/server/routes/admin/auth.js`
- Modify: `api/server/routes/oauth.js`
- Modify: `api/server/socialLogins.js`
- Modify: `api/strategies/googleStrategy.js`
- Modify: `api/strategies/githubStrategy.js`
- Modify: active strategy and frontend error-mapping files touched by upstream `9cf33cc8b`, limited to providers retained by this fork

**Interfaces:**
- Produces: `validateRequestOrigin(req): boolean` and Express `requireSameOrigin` middleware.
- Produces: signed, short-lived OAuth state creation/verification tied to the browser cookie.
- Consumes: existing LibreChat config, session/cookie settings, login and 2FA routes.

- [ ] **Step 1: Add origin and OAuth-state regression tests**

  Port the assertions from upstream `9cf33cc8b`: same-origin and allowed forwarded hosts pass; missing/malformed/cross-site origins fail; local login, temporary 2FA verification and admin login return the typed origin error; OAuth state is signed, expires, cannot be replayed from another browser, and preserves the allowed redirect target.

- [ ] **Step 2: Run focused tests and verify RED**

  Run:
  `cd packages/api && npx jest src/middleware/origin.spec.ts src/oauth/state.spec.ts --runInBand --coverage=false`
  and
  `cd api && npx jest server/routes/auth.cross-site.test.js server/routes/oauth.state.test.js --runInBand`

  Expected: FAIL because the origin middleware/state helpers and route wiring do not yet exist.

- [ ] **Step 3: Implement the minimum complete browser binding**

  Adapt upstream `9cf33cc8b` to the fork. Wire same-origin checks before credential processing on local login, temporary 2FA verification and admin login. Generate and validate OAuth state through the shared helper for retained Google/GitHub providers; preserve current redirect behavior and expose the existing typed error path to the UI.

- [ ] **Step 4: Run focused auth tests and builds**

  Run the two commands from Step 2, then `npm run build:data-provider && npm run build:api`.
  Expected: all focused tests pass and both packages build with exit code 0.

- [ ] **Step 5: Commit auth hardening**

  Stage only the files listed in this task, inspect `git diff --cached --name-only`, then commit with `🛡️ fix(auth): bind login flows to the initiating browser`.

### Task 2: Skills 与 Artifacts 线性时间解析

**Files:**
- Modify: `packages/data-schemas/src/utils/yaml.spec.ts`
- Modify: `packages/data-schemas/src/utils/yaml.ts`
- Modify: `packages/data-schemas/src/methods/skill.spec.ts`
- Modify: `packages/data-schemas/src/methods/skill.ts`
- Modify: `packages/api/src/artifacts/update.spec.ts`
- Modify: `packages/api/src/artifacts/update.ts`

**Interfaces:**
- Produces: frontmatter inline-comment stripping without unbounded regex backtracking.
- Produces: Skill body-size validation before expensive frontmatter parsing.
- Produces: bounded Artifact fence/directive normalization for long near-miss input.

- [ ] **Step 1: Add adversarial near-miss tests**

  Port upstream `fe351ee17` tests using long whitespace/comment and fence sequences. Assertions must verify output semantics and reject oversized Skill bodies before parser invocation.

- [ ] **Step 2: Run focused tests and verify RED**

  Run:
  `cd packages/data-schemas && npx jest src/utils/yaml.spec.ts src/methods/skill.spec.ts --runInBand --coverage=false`
  and
  `cd packages/api && npx jest src/artifacts/update.spec.ts --runInBand --coverage=false`.

  Expected: FAIL by timeout, missing early validation, or incorrect near-miss normalization under the vulnerable implementation.

- [ ] **Step 3: Implement bounded parsing**

  Replace the vulnerable YAML regex with index/scan logic, move Skill length validation ahead of frontmatter parsing, and replace the Artifact lookahead regex with the bounded normalization used by upstream `fe351ee17`.

- [ ] **Step 4: Run focused tests and package builds**

  Re-run Step 2, then `npm run build:data-schemas && npm run build:api`.
  Expected: focused tests pass without timeout and both packages build.

- [ ] **Step 5: Commit parser hardening**

  Stage only the six files in this task, inspect staged paths, then commit with `🧨 fix(security): bound skill and artifact parsing`.

### Task 3: 停止 Agent 生成时按 provider usage 计费

**Files:**
- Create: `packages/api/src/agents/usage.ts`
- Create: `packages/api/src/agents/usage.spec.ts`
- Create: `api/server/controllers/agents/recordCollectedUsage.spec.js`
- Modify: `api/server/controllers/agents/client.test.js`
- Modify: `api/server/controllers/agents/client.js`
- Modify: `api/server/middleware/abortMiddleware.spec.js`
- Modify: `api/server/middleware/abortMiddleware.js`

**Interfaces:**
- Produces: one shared helper that atomically drains collected provider usage exactly once.
- Consumes: current `spendTokens`, `credits`, `purchasedCredits`, Agent usage metadata and `failedWithoutOutput` behavior.
- Guarantees: Stop with provider usage is billed precisely; provider rejection before output is free; output-then-failure is billed; duplicate abort/finalization does not double charge.

- [ ] **Step 1: Add fork-specific billing regression tests**

  Port the structural tests from upstream `f6335cb9d`, then add explicit assertions for `purchasedCredits`, `failedWithoutOutput`, no-output provider rejection, generated-output failure, and repeated finalization.

- [ ] **Step 2: Run focused tests and verify RED**

  Run:
  `cd packages/api && npx jest src/agents/usage.spec.ts --runInBand --coverage=false`
  and
  `cd api && npx jest server/controllers/agents/client.test.js server/controllers/agents/recordCollectedUsage.spec.js server/middleware/abortMiddleware.spec.js --runInBand`.

  Expected: FAIL because Agent abort currently skips final provider-usage recording and relies on a middleware path it may never traverse.

- [ ] **Step 3: Fuse the shared usage finalizer into current billing**

  Adapt upstream `f6335cb9d` without replacing fork billing semantics. Call the shared finalizer from Agent completion/abort ownership, remove duplicate responsibility from the generic abort middleware, preserve no-output rejection gating, and retain the existing atomic credit/purchased-credit deduction path.

- [ ] **Step 4: Run focused tests and package build**

  Re-run Step 2, then `npm run build:api`.
  Expected: all focused tests pass and package build exits 0.

- [ ] **Step 5: Commit accurate stop billing**

  Stage only the seven files in this task, inspect staged paths, then commit with `💰 fix(agents): bill stopped turns from provider usage`.

### Task 4: 生产依赖安全升级

**Files:**
- Modify: `package.json`
- Modify: `api/package.json`
- Modify: affected workspace manifests only when required by the audit dependency path
- Modify: `package-lock.json`

**Interfaces:**
- Produces: a reproducible lockfile with zero known production vulnerabilities under the current npm advisory database.
- Consumes: current workspace dependency graph and the package versions proven in upstream `v0.8.8-rc3`.

- [ ] **Step 1: Capture the dependency baseline**

  Run `npm audit --omit=dev --json` and retain counts in the task notes. Expected baseline from 2026-09-16: 58 total, including 1 critical and 19 high.

- [ ] **Step 2: Apply the smallest compatible version floors and overrides**

  Use the upstream secure floors for `@librechat/agents`, OpenTelemetry, `sanitize-html`, `sharp`, `undici`, `multer`, `nodemailer`, `js-yaml`, Firebase/transitive websocket packages and any remaining audited production path. Do not import unrelated upstream features or dependency churn.

- [ ] **Step 3: Regenerate the lockfile reproducibly**

  Run `npm install --package-lock-only` first; run the repository's normal install only if package builds/tests need materialized upgraded modules. Inspect manifest and lockfile diffs for unrelated package changes.

- [ ] **Step 4: Verify audit, build and complete tests**

  Run `npm audit --omit=dev`, `npm run build:safe`, and `npm run test:all`.
  Expected: audit reports 0 vulnerabilities; build exits 0; all test suites pass. If an audit fix requires a breaking major outside the upstream-proven set, stop and report it instead of forcing it.

- [ ] **Step 5: Commit dependency hardening**

  Stage only changed manifests and `package-lock.json`, inspect staged paths, then commit with `⬆️ fix(deps): resolve production security advisories`.

### Task 5: 发布候选总验收

**Files:**
- Verify only; no production deployment files or runtime state may be changed.

**Interfaces:**
- Consumes: Tasks 1–4 commits.
- Produces: evidence-backed release recommendation and a concise list of deferred upstream risks.

- [ ] **Step 1: Review scope and diff integrity**

  Run `git diff main...HEAD --check`, `git diff --stat main...HEAD`, `git log --oneline main..HEAD`, and inspect every changed path. Confirm no Projects/sidebar/UI redesign, secrets, anonymous-chat rollback, payment/refill semantics or deployment hooks entered the branch.

- [ ] **Step 2: Run fresh release verification**

  Run `npm audit --omit=dev`, `npm run build:safe`, and `npm run test:all` again from the final HEAD. Record exit codes and test counts from this run only.

- [ ] **Step 3: Report without deploying**

  Provide branch, commit list, changed-path summary, exact verification evidence and any remaining blockers. Explicitly state that the branch has not been merged to `main`, pushed, or deployed.
