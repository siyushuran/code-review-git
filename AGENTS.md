# StackGate Agent Guide
## Commands
- 开发：`npm run dev`（API 8787 + Vite 5173）；生产：`npm run build && npm start`。
- 服务端：`npm run test:server`；真实 UI：`node --disable-warning=ExperimentalWarning scripts/verify-real-ui.mjs`。
- GitLab UI：`node --disable-warning=ExperimentalWarning scripts/verify-gitlab-ui.mjs`。
## Architecture
- Node 24 + 原生 HTTP + `node:sqlite`；React 19/Vite 页面在 `src/real/`。
- `server/app.mjs` 注册 API；`server/db.mjs` 管 DDL、迁移、事务、审计链。
- `server/gitlab.mjs` 管连接、缓存、写回和风险持久化；纯分析在 `server/gitlab-risk.mjs`。
- `server/git.mjs`、`server/gates.mjs` 管 Git、临时检出与五类门禁；细节见 `docs/architecture.md`。
## Things That Bite
- 迁移在 `initDatabase()` 启动时原地执行，必须保留数据、快照 ID、处置和审计链，并检查外键。
- GitLab 队列收当前用户为 author/reviewer/assignee 的开放 MR，以及详情明确标记 `user.can_merge=true` 的开放 MR；权限判断以详情为准，不信任列表查询参数，Token 不可返回浏览器或写日志。
- 风险 freshness 绑定 MR 基线/Diff、映射与锁定修订、生效设置、分析器版本和仓库提交状态，不能只比 head SHA。
- 主仓库用 MR head SHA；关联仓库修订必须解析为提交；跨仓同名命中只能标候选。
- 引用截断、超时或 Git 错误不等于“无引用”，不得把不完整检索写成确定性缺失；风险分析只检索非测试源码，不搜索测试引用，也不生成测试缺口发现。
- 风险分析只读 Git、手动触发、不运行项目命令；分析锁与写入前复核用于阻止旧结果覆盖新结果。
- 旧分析必须归档并标过期，不能删除；本地门禁未配置、未执行、失败、缺报告和过期不可当成通过。
- 外部 `scan` 必须按源/基线稳定指纹差分，只有本次新增未豁免强制项阻断；基线失败或缺失不得当通过；MISRA 头文件变更按 IAR/Ninja 依赖收敛，依赖不可靠回退全量；裁决语义变化必须递增 `GATE_ENGINE_VERSION`。
- CPU0 初始外部扫描范围仅覆盖 `cpu0app/GC9005LIB`：Eclipse headless 构建生成 `.d`，按受影响翻译单元运行 C/C++test；其他 `.cproject` 必须显式列为未覆盖范围，不得把 CPU0 结果称为整仓通过。
- 证据聚合响应只内嵌前 20 条发现，完整列表走分页接口；页面大量发现默认折叠并分页替换 DOM，旧运行和全部发现保留，不得为性能删除历史证据。
## Conventions
- 代码注释默认不写；必要处只写简短中文注释。复用 `HttpError`、`transaction()`、`audit()`、`runProcess()` 和现有 UI 组件。
- 用户可见结论区分“规则命中/需确认”。改 API、表、页面或门禁语义时同步更新 `docs/` 对应文档与验证脚本。
## Don't
- 不自动批准、合并、发送风险评论或写 GitLab Commit Status。
- 不用 AI 自动形成评审结论，不把启发式风险写成编译、测试或运行时结论。
- 不覆盖 `data/` 业务数据来让测试通过，不在测试或日志输出 Token、密钥内容。
