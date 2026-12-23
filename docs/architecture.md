# 架构与数据模型

更新日期：2026-12-22

## 运行形态

- **前端**：React 19 + Vite，单页应用，入口 `src/main.tsx`，真实业务页面在 `src/real/`。
- **服务端**：Node.js 24 内置 `node:http`，入口 `server/index.mjs`，由 `scripts/server.mjs` 托管 API 与 `dist/`。
- **存储**：SQLite（`node:sqlite`，WAL），默认 `data/stackgate.db`；产物在 `data/artifacts/`，远程仓库镜像在 `data/repos/`。
- **开发模式**：`scripts/dev.mjs` 同时启动 API `8787` 与 Vite `5173`。
- **身份**：本地账户 + HttpOnly/SameSite=Strict 会话 Cookie；GitLab Token 只存服务端密文。

## 代码地图

| 路径 | 职责 |
| --- | --- |
| `server/app.mjs` | 路由、认证、评审/策略/门禁/审计/洞察 API |
| `server/db.mjs` | 建表、索引、数据迁移、默认策略、事务、审计哈希链 |
| `server/git.mjs` | Git 子进程、引用解析、Diff、隔离临时检出 |
| `server/evidence.mjs` | 目标上下文、策略版本、稳定指纹、发现/证据状态语义 |
| `server/evidence-store.mjs` | `GateTarget`、证据运行、发现/产物/处置持久化与序列化 |
| `server/gates.mjs` | 通用门禁执行、SARIF/覆盖率/资源解析、产物归档、发现 |
| `server/gitlab.mjs` | GitLab 连接、同步、缓存、讨论/批准写回、映射与风险持久化 |
| `server/gitlab-risk.mjs` | 确定性风险规则、仓库只读上下文、引用/提交历史、subject 指纹 |
| `server/secrets.mjs` | AES-256-GCM 加密及本地密钥加载 |
| `src/real/` | 工作台、GitLab、项目/评审、团队、策略、审计、洞察页面 |
| `server/tests/` | 服务集成、GitLab 模拟 API、风险分析单测 |
| `scripts/verify-*-ui.mjs` | 真实浏览器端到端验证与截图 |

## 核心数据流

### 1. GitLab 同步与写回

```text
本地账户 Token
  -> /api/v4/user 验证
  -> encrypted token 存 gitlab_connections
  -> reviewer_id / assigned_to_me / created_by_me 查询
  -> 详情复核 author / reviewer / assignee / 可批准；关联项目内可合并
  -> MR 详情 + diff_refs + approvals + discussions
  -> SQLite 缓存
  -> 评论/回复/解决/批准重新调用 GitLab API 并回写缓存
```

同步是手动触发；写回后重新同步对应 MR。平台不执行合并。

### 2. GitLab MR 风险分析

```text
MR + 已确认项目映射
  -> inspectRiskRepositories()
       主仓库固定 MR head SHA；关联仓库验证人工修订
  -> riskSubjectInput() + riskSubjectHash()
  -> analyzeGitlabRisk()
       五维代码规则与发现归类
       + 只读 Git 文件/函数/引用/历史
  -> 单飞锁 + 写入前输入复核
  -> gitlab_risk_analyses + finding_dispositions
```

风险分析不进入 `startGateRun`，不执行项目命令。关联仓库引用按名称匹配，只能作为候选，不能替代构建/依赖图。

确定性分析统一归入五个代码评审维度：逻辑正确性、中断与并发、硬件契约、时间与资源、可靠性场景。每条 Diff 规则和文件上下文发现绑定一个主维度；结果返回五个维度的信号计数。分析不搜索或统计测试引用；`none` 只表示当前代码规则未产生信号，不代表该维度已经通过，也不能替代人工评审或台架验证。

分析本身只读。页面提示本地仓库缺少 MR 提交时，管理员可显式点击“拉取提交并重新分析”：服务端只对当前 MR 已确认的本地仓库执行 `git fetch --all --prune`（远程镜像执行 `git fetch --prune origin ...`），随后重新分析当前提交；不修改工作区文件。

### 3. 统一 GateTarget 与 Evidence

```text
本地评审或 GitLab MR + 人工确认映射
  -> reviewTargetContext / gitlabTargetContext
  -> gate_targets(context_hash)
  -> evidence_runs(target_id, subject_kind, subject_id, gate_kind)
  -> evidence_findings + evidence_artifacts
  -> finding_dispositions(subject_kind, subject_id, fingerprint)
```

`review` 与 `gitlab_mr` 共用 `startGateExecution()` 和同一套五类门禁执行器。GitLab MR 取证只在主项目临时检出 `head SHA`，Diff 取自已缓存 MR；运行前要求主仓库可读且提交存在，不会为取证自动 fetch，也不会回写 GitLab。MR 策略按标签推断的安全等级选择（缺少等级时用 QA），策略版本进入上下文；不会再用零阈值伪策略冒充策略判定。旧运行不删除，目标上下文变化即由读取层标为 `stale`。

`evidence_runs` 记录 `producer`、`tool_version`、`command`、`environment_json`、`environment_digest`、`raw_report_path`、`raw_report_sha256`、`details_json`、开始/结束时间和状态。外部命令未上报工具版本时留空，不伪造版本；当前环境摘要覆盖运行时、平台、架构、命令、超时与隔离检出标识，尚不包含编译器/SDK/镜像指纹。

### 4. 本地评审门禁

```text
review(source_commit, merge_base)
  -> withCheckout(): 临时 clone + detach source commit
  -> build / test / scan / resource / static
  -> evidence_runs + evidence_findings + evidence_artifacts
  -> 必需门禁、批准、清单、追溯、豁免
  -> 可合并 / 阻塞 / 待评审
```

每次门禁在独立目录执行，退出后删除临时目录；结果绑定目标上下文、评审 ID 与该次运行。API 仍以评审视角返回门禁、发现和产物。

## 统一门禁证据与新鲜度

`GateTarget` 是不可变输入快照：

- 本地评审：项目、源/目标提交、合并基、引用、策略版本、规范化门禁设置、门禁引擎版本与内置静态规则版本。
- GitLab MR：主项目、已确认映射顺序与关联修订、MR head/start/merge-base/base、Diff 哈希、映射哈希、由安全等级选择的策略及版本、门禁引擎/静态规则版本、项目设置、各仓库可读与提交存在状态。

`context_hash` 是以上字段的稳定哈希。当前证据要求 `run -> target.context_hash` 等于当前计算值；否则读取层返回 `stale`，旧运行与产物、原始报告摘要仍保留用于追溯，但不会作为当前通过依据，也不会被计算为“可合并”。

状态区分：`not_configured`（未配置命令/报告路径）、`running`、`passed`、`failed`、`missing_report`（配置的报告文件未找到）、`missing_metrics`（报告存在但必需指标缺失/无效）、`stale`（证据输入变化），以及聚合页的 `not_run`。运行中即使输入变化仍保留 `running` 以驱动轮询/禁用重跑，完成后转为 `stale`；单进程重启时把遗留 `running` 记录转为 `failed` 并写审计，避免永久阻塞。`findings` 与产物保留原始运行 ID。

发现处置按 `(subject_kind, subject_id, fingerprint)` 唯一，不随新快照丢失：

- `confirmed`：需关注；`dismissed`：无需处理（必须填写理由）；`fixed`：已修复；`reopened`：已修复问题在新分析/取证中再次出现；`exempted`：本地裁决豁免（带到期时间，到期自动失效）。
- 稳定指纹不包含行号，使用规则/文件/消息/出现序号；行移动不丢失处置。风险分析器版本 `2.3.0` 起使用该语义。
- 处置写入前必须证明指纹属于当前上下文下最新且非运行中的证据；旧/过期证据若要处置返回 409，需重新运行门禁。

## 风险快照与新鲜度

`riskSubjectInput()` 当前包含：

- `sourceCommit/baseSha/startSha/mergeBaseSha/targetBranch`
- 完整规范化 Diff 的 `diffHash`
- 已确认项目、顺序、位置和锁定修订的 `mappingHash`
- 生效设置 `effectiveSettings`（当前只有动态内存策略）
- 规则集、阈值与引擎版本 `analyzerVersion`
- 每个仓库的配置修订、解析后提交、可读及提交可用状态

`gitlab_risk_analyses` 以 `(mr_id, subject_hash)` 唯一：

- 同 subject 再分析：更新结果与时间，保留人工处置。
- 不同 subject：生成新快照，旧快照与旧处置保留但不作为当前结果。
- 页面读取当前 subject 精确记录；没有时读取 `updated_at` 最新记录并标记 `fresh=false`。

并发保护：

- 单进程：同一 MR 正在分析时返回 409。
- 多进程/竞态：写入事务内重新计算数据库侧输入，不一致即返回 409；外部 Git 状态在提交后变化会在读取时判为过期。

主要实现位置：`server/gitlab-risk.mjs`、`server/gitlab.mjs`（`getMrRisk`、`analyzeMrRisk`、`decideMrRiskFinding`）。

## API 分组

所有路由由 `server/app.mjs` 注册，除公开健康/认证入口外要求登录。

| 分组 | 主要路由 |
| --- | --- |
| 健康与认证 | `GET /api/health`、`/api/auth/status`；`POST /api/auth/setup`、`login`、`logout` |
| 团队与策略 | `GET/POST/PUT /api/users...`、`GET /api/policies`、`PUT /api/policies/:level` |
| 项目 | `GET/POST /api/projects`、`PUT /api/projects/:id`、`POST .../refresh`、`GET .../refs` |
| 本地评审 | `GET/POST /api/reviews`、Diff、viewed、comments、replies、checklist、reviewers、decision |
| 追溯与门禁 | `POST/DELETE /api/reviews/:id/trace...`、`POST /api/reviews/:id/gates/:kind/run` |
| 豁免与产物 | `POST /api/reviews/:id/exemptions`、`GET /api/exemptions`、`GET /api/artifacts/:id/download` |
| 审计与导出 | `GET /api/audit`、`GET /api/reviews/:id/audit`、`GET /api/metrics`、report、trace CSV |
| GitLab 连接 | `GET/POST /api/gitlab/connections`、`PUT/DELETE .../:id`、`POST .../:id/sync` |
| GitLab MR | `GET /api/gitlab/mrs`、`GET/POST /api/gitlab/mrs/:id/...` 同步、评论、回复、解决、总评、批准 |
| MR 风险 | `GET .../:id/risk`、`PUT .../:id/projects`、`POST .../:id/risk/analyze`、`POST .../:id/risk/refresh-repositories`（管理员）、`POST .../findings/:fingerprint/disposition` |
| MR 门禁证据 | `GET /api/gitlab/mrs/:id/evidence`、`POST .../:id/evidence/:kind/run`、`POST .../:id/evidence/findings/:fingerprint/disposition`、`GET .../:id/evidence/artifacts/:artifactId/download`（连接所有者） |

## 数据模型

数据库初始化和迁移都在 `initDatabase()`；启动即执行幂等 DDL 与必要的表重建。

| 领域 | 表 |
| --- | --- |
| 账户 | `users`、`sessions` |
| 项目与策略 | `projects`、`policies` |
| 本地评审 | `reviews`、`review_reviewers`、`review_checklists`、`review_trace` |
| 评审交互 | `comments`、`comment_replies`、`viewed_files` |
| 统一门禁证据 | `gate_targets`、`evidence_runs`、`evidence_findings`、`evidence_artifacts` |
| 发现处置 | `finding_dispositions` |
| 旧版兼容表 | `findings`、`exemptions`、`gate_runs`、`artifacts`（启动时迁移到统一表，保留原 ID/内容） |
| 审计 | `audit_log`（每条包含前序哈希与自身 SHA-256） |
| GitLab 连接与缓存 | `gitlab_connections`、`gitlab_mrs`、`gitlab_diffs`、`gitlab_discussions` |
| GitLab 风险 | `gitlab_mr_projects`、`gitlab_risk_analyses`（旧 `gitlab_risk_dispositions` 迁移到 `finding_dispositions`） |

关键约束：

- GitLab MR 唯一键：`(connection_id, project_id, iid)`。
- 风险映射：每 MR/项目一行，保存 `is_primary`、顺序、锁定 `revision`、确认人与时间。
- 风险快照：每 `(mr_id, subject_hash)` 一行，保存 `head_sha`、`diff_hash`、`mapping_hash`、`analyzer_version`、完整输入与结果 JSON。
- 风险处置：通过统一 `finding_dispositions` 按主体保存，风险快照结果中的 finding 读取时关联对应 fingerprint；旧处置在启动迁移后继续生效。
- 统一目标：`(subject_kind, subject_id, context_hash)` 唯一；统一证据运行保留历史，不覆盖旧运行。
- 统一发现：按 `(subject_kind, subject_id, fingerprint)` 关联处置；证据产物和发现可回溯到 `evidence_runs` 与 `gate_targets`。
- 旧版门禁/风险表迁移保留原 ID、结果、处置和审计链，并检查外键；旧风险快照标为 legacy subject，旧门禁迁移目标使用 `legacy:` 前缀上下文哈希，读取时必然过期，避免把历史运行冒充当前策略/设置下的新证据。

## 安全与信任边界

- 密码使用 `scrypt` 加盐；登录失败按用户名临时锁定。
- Token 与外部保密值不返回浏览器；缺失 `STACKGATE_SECRET_KEY` 时使用 `data/.secret.key`。
- GitLab MR 证据产物通过 MR 所属账户校验后下载；通用 `/api/artifacts/:id/download` 拒绝 GitLab MR 类型产物。
- API 输入做长度/类型检查；项目命令只允许管理员配置，但会以服务账户权限执行。
- Git 风险上下文使用参数数组启动子进程，不拼接 shell 命令；分析只执行只读 Git 子命令，仅管理员显式触发的仓库刷新会执行 `git fetch`。
- 所有关键变更写 `audit_log`；审计链能发现数据库内普通前后篡改，但不替代外部不可抵赖签名或透明日志。
