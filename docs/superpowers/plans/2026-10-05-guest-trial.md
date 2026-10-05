# 恢复访客试聊实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 访客直接进入聊天并获得三条受限试聊，登录衔接和过期清理可验证。

**Architecture:** 复用 JWT、User、Free 配额和现有聊天链路；增加 GUEST 角色及非 TTL 访客有效期。新后端业务写在 TypeScript workspace，Express 只接线。领取迁移与清理使用数据库条件锁。

**Tech Stack:** TypeScript、Express、React、Mongoose、Jest、Playwright。

## Global Constraints

- 设计：[2026-10-05-guest-trial-design.md](../specs/2026-10-05-guest-trial-design.md)。方案已由用户批准，无需重复询问。
- 不修改生产配置或数据，不部署，不整体 revert，不添加支付逻辑。
- 保留已登录 Free 的三条和 beta 月度积分规则；访客复用 Free 配额，但两种身份分别计数。
- 文档中文、代码注释英文；新后端业务 TypeScript；只提交本次路径，不加 Co-Authored-By。
- 本机无 AVX，真实测试使用 `MONGOMS_SYSTEM_BINARY=/data/lidongyu/.cache/mongodb-binaries/mongod-x64-ubuntu-4.4.29`，`LD_LIBRARY_PATH=/data/lidongyu/.local/ssl1.1/usr/lib/x86_64-linux-gnu`。

### Task 1：身份与业务服务

Files：`packages/data-schemas/src/{schema/user.ts,types/user.ts,methods/guest.ts,methods/index.ts}`，`packages/api/src/guests/{service.ts,service.spec.ts}`，`packages/api/src/index.ts`。

Interfaces：`createGuestMethods(mongoose)` 产生 `getGuestUser(userId)`、`migrateGuestData(guestId,targetId)`、`sweepExpiredGuests(limit=100)`。服务产生 `createGuestSession(req,res,deps)`、`migrateGuestSession(req,targetId,deps)`、`startGuestSweep(deps)`。Express 请求只消费 cookie、user；依赖通过工厂传入模型方法、createUser、setAuthTokens、findSession、getAppConfig。

- [x] 写真实 Mongo 测试：过期账户全部关联数据清理；登录迁移保留目标账单和会话；重复迁移无害；领取不能与清理同时成功。
- [x] 执行测试确认缺少方法造成失败，再实施非 TTL 到期字段和数据库方法。
- [x] 写服务测试验证复用有效会话、禁用配置返回 403、无会话创建 GUEST Free、错误回收和登录时读取原 cookie。
- [x] 实施服务与 exports，跑上述测试和 schemas/API 类型构建。

### Task 2：前端访客体验

Files：`client/src/hooks/AuthContext.tsx`、`client/src/data-provider/Auth/mutations.ts`、`client/src/routes/{Root.tsx,Layouts/Login.tsx}`、`client/src/components/Auth/GuestUpgradeModal.tsx`、消息 Error 和 SSE 处理、侧栏/模型选择相关文件及对应测试。

Interfaces：StartupConfig 的 `anonymousAccessEnabled: boolean`；GUEST 用户已有 `role` 与 `provider`；`dataService.anonymousLogin(): Promise<TLoginResponse>`；`MutationKeys.anonymousLogin`。

- [x] 先测无会话建立访客且不导航 login、有效 refresh 不创建身份、主动 login 显示表单、第四条开登录提示。
- [x] 恢复单次启动与跨标签浏览器锁，保留 refresh 失败的安全行为，恢复受限访客布局与登录按钮。
- [x] 模型列表排除访客不可用项、默认模型为 cheap；升级提示用账号状态区分访客/Free。
- [x] 执行 AuthContext、Root、登录布局、模型选择和错误展示相关测试。

### Task 3：共享角色、套餐门控与 API 接线

Files：`packages/data-provider/src/{roles.ts,api-endpoints.ts,data-service.ts,keys.ts,types/*.ts}`、schemas role 初始化、billing gating/deps、`api/server/{routes/auth.js,middleware/requireJwtAuth.js,controllers/auth/*.js,index.js}`、startup config 和示例配置。

- [x] GUEST 角色只开聊天需要的 AGENTS.USE，其他权限全部 false；共享接口构建后供前两项消费。
- [x] 新入口依次执行同源、会话解析、注册限频、ban、服务；全局访客授权 guard 拒绝持久功能。
- [x] 访客模型和功能限制不受 DISABLE_BILLING_GATING 绕过；额度仍走原子 incrementQuota。
- [x] 登录、OAuth、2FA 成功前读取原 refresh cookie 并迁移；后台 sweep 在正常服务器启动注册，unref，不影响进程退出。
- [x] 执行路由同源回归、JWT guard、真实配额并发测试及 beta 回归。

### Task 4：收口验证和交付

- [x] 按变更路径运行 ESLint/Prettier；跑相关 workspace 测试与 顺序 workspace 构建（先前 `build:safe` 已通过，后续更改按依赖顺序重新构建）。
- [x] 本地独立数据库和服务做浏览器 smoke：初访、刷新、三条/第四条、主动 login；记录真实模型请求是否执行。
- [x] 审查 diff、更新每项完成证据和文档；仅本次路径提交，保留工作树并报告部署未执行。

## 执行记录

2026-10-05：创建隔离工作树 `feat/guest-trial`，基于 `3b8daf5e2`。依赖使用既有 node_modules 的只读链接，workspace 包输出在新工作树独立构建。用户确认访客使用 cheap 模型；用户询问已登录 Free 限制后，已解释两种身份分别三条，未改变此规则。


2026-10-05 本地收口：身份、配额、权限、登录/OAuth/2FA、生命周期及前端均已实施。真实 Mongo 覆盖并发额度、迁移重试、过期清理与公平批次；生成请求锁覆盖用户/回答/标题保存及异步终态，旧任务按来源、租户、创建时间清理。浏览器登录跳转和旧任务归属失败均保留证据后修复；访客和 Free 账号各三条的完整流程通过。

验收证据与边界：[2026-10-05-guest-trial-acceptance.md](../specs/2026-10-05-guest-trial-acceptance.md)。仅本地实施并提交到 `feat/guest-trial`；main 未合并，未 push、未部署。异常 writer 的持久请求锁和恢复开始时失效目标保留来源，需人工处置；真实上游模型、外部 OAuth 浏览器及真实 Meili 服务未验证。
