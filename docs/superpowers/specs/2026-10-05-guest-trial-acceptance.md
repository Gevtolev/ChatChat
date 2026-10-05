# 访客三条试聊本地验收

2026-10-05，工作树 `.claude/worktrees/guest-trial`，分支 `feat/guest-trial`，基线 `3b8daf5e2`。本次仅本地实施；没有修改 UAT/生产配置或数据，没有 merge、push 或部署。

## 行为

未登录访问根路径或聊天路径直接进入聊天。同一有效会话刷新、多标签复用身份及三条额度，第四条提示登录。主动打开 `/login` 显示登录页面。访客只开放低成本基础聊天，关闭文件、工具、项目、Agent 浏览/保存及生成中的追加消息。

登录保留原会话和消息，按账号套餐继续。Free 账号有独立的终身三条额度，已用部分不重置；Beta 和付费套餐继续按现有月度积分规则。访客额度不合并到账户，套餐配置未修改。

领取和清理互斥；已接纳请求的用户消息、最终回答、标题及异步任务终态完成前不释放写边界。领取后、迁移前中止生成，排空后清理来源终态任务；归属、租户及任务创建时间均受检查。Conversation/Message 沿现有保存钩子更新搜索归属，原时间戳保留。

## 验证

| 层次 | 结果 | 实际覆盖 |
| --- | --- | --- |
| schemas | guest 30、search 1 通过；此前 billing 24、role 53 通过 | 真实 MongoDB 4.4.29；清理、迁移、并发锁、公平批次；搜索使用真实插件及外部索引 stub |
| packages/api | 6 suites / 88 通过；此前 gating 28 通过 | 会话、OAuth state/轮换/revoke、路由权限、工具加载、请求锁；gating 使用真实 Mongo |
| Express 接线 | 集中 11 suites / 57 通过；最终 request/jobs/title 3 suites / 15 通过 | 真实 HTTP/Passport/manager，控制器保存顺序及任务分页；模型、部分持久化边界受控替代 |
| client | 22 suites / 219 通过 | 初始化、权限显示、模型、第四条文案、登录跳转竞态及 steering 回归 |
| 构建及静态 | schemas/API/client 最终分别构建通过；修改路径 ESLint、diff check 通过 | workspace 输出独立，不写 main；API 生产类型检查及 schemas 类型检查通过 |
| 独立审查 | 源码及 targeted 集成复核 | 搜索遗漏、旧任务归属、异步终态竞态均复现后修复；见回归测试 |

测试使用本机可运行的 MongoDB 4.4.29，设置 `MONGOMS_SYSTEM_BINARY_VERSION_CHECK=false`，动态库路径 `/data/lidongyu/.local/ssl1.1/usr/lib/x86_64-linux-gnu`。不连接生产数据库。

完整浏览器证据目录 `/tmp/guest-trial-smoke`：`results.json`、`database-verified.json`、`final-evidence-summary.json`、`guest-smoke-trace.zip`、四张截图及全部历史失败。验收覆盖初访、刷新、多标签、生成期禁止额外提交、三条/第四条、登录原会话迁移、账号刷新及独立三条、直接登录、并发首次标签。模型为 localhost 确定性 fixture，总共六次调用；第四条均未调用模型。最终异步终态修复后完整流程再次通过：498 次 HTTP 请求无错误，pageErrors、httpErrors、externalRequests 均为空；此前通过证据保留在 `run7-browser-green-before-terminal-barrier`。数据库验证旧访客删除、历史归账号、请求锁为空；账号 quota 从零到三，终身 epoch 不变。

前端测试命令保存在 `frontend-tests-command.txt`，结果日志 `/tmp/guest-frontend-final-full-tests.log`；构建日志 `/tmp/guest-frontend-redirect-build.log`。临时服务和端口由 smoke 执行者核实归属后停止，记录在 `cleanup-verified.txt`。

## 限制

- 本地浏览器使用真实 Express、Mongo、Chromium，模型回复为 fixture；没有调用真实模型，也没有 UAT/生产浏览器验收。浏览器设置 `TITLE_CONVO=false`、`SEARCH=false`；标题保存屏障和搜索归属由专门回归测试覆盖。
- OAuth handoff 使用真实 Passport 的本地自定义策略、HTTP、签名 state 和真实 Mongo Session 测试；未验证实际 Google/GitHub 策略或外部提供方的浏览器登录。搜索迁移测试使用真实插件及索引 stub，未运行真实 MeiliSearch 服务；插件既有的索引错误吞入/重试策略未改，不能保证 Mongo/Meili 原子完成。
- 七天为访客到期时间，实际清理由启动及每小时批次执行。请求锁不按时间强行清除；异常退出或写请求提前断开可能留下锁并持续保留来源，需确认旧 writer 停止后人工处理。
- 恢复开始时目标不存在、转为匿名或租户变化会保留来源；没有验证目标在迁移进行中被删除的竞态。
- 全仓 client TypeScript 仍有 160 条既有诊断，本次路径无诊断；packages/api 含测试的类型检查仍有 origin/state 两处既有 `supertest` 类型声明缺失，本次新增诊断已清除。没有宣称全仓类型检查通过。
