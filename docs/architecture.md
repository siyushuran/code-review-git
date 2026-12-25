# 架构与数据模型

更新日期：2026-12-25

## 运行形态

- **前端**：React 19 + Vite，单页应用，入口 `src/main.tsx`，真实业务页面在 `src/real/`。
- **服务端**：Node.js 24 内置 `node:http`，入口 `server/index.mjs`，由 `scripts/server.mjs` 托管 API 与 `dist/`。
- **存储**：SQLite（`node:sqlite`，WAL），默认 `data/stackgate.db`；产物在 `data/artifacts/`，远程仓库镜像在 `data/repos/`。
- **开发模式**：`scripts/dev.mjs` 同时启动 API `8787` 与 Vite `5173`。
- **Windows 常驻模式**：`scripts/start-stackgate.ps1` 用会话互斥量保证单实例，隐藏启动 `scripts/server.mjs`，默认监听 `0.0.0.0:8787` 并把日志写入 `data/logs/`；系统开机任务由部署者自行配置。
- **身份**：本地账户 + HttpOnly/SameSite=Strict 会话 Cookie；完成首个管理员初始化后允许登录页自助注册，新账户默认仅拥有 `developer` 角色且无安全等级资质；GitLab Token 只存服务端密文。

## 代码地图

| 路径 | 职责 |
| --- | --- |
| `server/app.mjs` | 路由、认证、评审/策略/门禁/审计/洞察 API |
| `server/db.mjs` | 建表、索引、数据迁移、默认策略、事务、审计哈希链 |
| `server/git.mjs` | Git 子进程、引用解析、Diff、隔离临时检出 |
| `server/evidence.mjs` | 目标上下文、策略版本、稳定指纹、发现/证据状态语义 |
| `server/evidence-store.mjs` | `GateTarget`、证据运行、发现/产物/处置持久化与序列化 |
| `server/evidence-source.mjs` | 按证据运行绑定的提交读取发现位置代码块，并返回不可用原因与片段摘要 |
| `server/gates.mjs` | 通用门禁执行、SARIF/覆盖率/资源解析、产物归档、发现 |
| `scripts/scan-parasoft-misra.mjs` / `scripts/scan-parasoft-scope.mjs` | Parasoft MISRA 命令包装、翻译单元与包含依赖选择、回退和共享扫描计划 |
| `scripts/scan-parasoft-cpu0.mjs` | CPU0 Eclipse 工程 headless 构建、`.d` 依赖选择、BDF 规范化及 Parasoft C/C++ MISRA 分批扫描 |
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
  -> scope=all / assigned_to_me / created_by_me 查询
  -> 详情复核 author / reviewer / assignee / 可批准 / user.can_merge
  -> MR 详情 + diff_refs + approvals + discussions
  -> SQLite 缓存
  -> 评论/回复/解决/批准重新调用 GitLab API 并回写缓存
```

同步是手动触发；写回后重新同步对应 MR。平台不执行合并。

连接校验不解释令牌前缀，而是依次以 `PRIVATE-TOKEN` 和 `Authorization: Bearer` 调用 `/api/v4/user`，首个成功方式随密文一起保存；后续请求沿用该方式。令牌明文只存在于服务端解密后的请求内存中，不返回浏览器或写日志。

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

风险发现按需读取代码片段：`GET /api/gitlab/mrs/:id/risk/analyses/:analysisId/findings/:fingerprint/source` 校验 MR 连接所有者和分析归属后，按该分析 `result_json.repositories` 记录的快照提交（主仓库优先）查找文件，读取命中行所在的 20 行对齐代码块并返回片段 SHA-256。默认只展示命中行前后各 4 行，页面可展开本块其余行；仓库不可用、提交或文件缺失、源文件超过 1 MiB、二进制、行号越界和 Git 读取失败均返回 `available: false` 及原因，不返回本地仓库路径，也不读取当前工作区。

### 3. 统一 GateTarget 与 Evidence

```text
本地评审或 GitLab MR + 人工确认映射
  -> reviewTargetContext / gitlabTargetContext
  -> gate_targets(context_hash)
  -> evidence_runs(target_id, subject_kind, subject_id, gate_kind)
  -> evidence_findings + evidence_artifacts
  -> finding_dispositions(subject_kind, subject_id, fingerprint)
```

`review` 与 `gitlab_mr` 共用 `startGateExecution()` 和同一套五类门禁执行器。GitLab MR 取证在主项目临时检出 `head SHA`，Diff 取自已缓存 MR；外部扫描还会在独立临时检出读取基线提交，两个检出退出后都删除，不移动源仓库引用、不回写 GitLab。运行前要求主仓库可读且提交存在，不会向源仓库自动 fetch。MR 策略按标签推断的安全等级选择（缺少等级时用 QA），策略版本进入上下文；不会再用零阈值伪策略冒充策略判定。旧运行不删除，目标上下文变化即由读取层标为 `stale`。

临时 clone 不复制源仓库的远程跟踪引用；若待检提交只存在于这些引用中，clone 后需从源仓库按完整提交 SHA 补齐对象，再执行 detached checkout。补齐只写入临时 clone，不移动源仓库的分支或引用。

`evidence_runs` 记录 `producer`、`tool_version`、`command`、`environment_json`、`environment_digest`、`raw_report_path`、`raw_report_sha256`、`details_json`、开始/结束时间和状态。外部命令未上报工具版本时留空，不伪造版本；当前环境摘要覆盖运行时、平台、架构、命令、超时与隔离检出标识，尚不包含编译器/SDK/镜像指纹。

SARIF 中的仓库相对路径、绝对路径和 `file:` URI 在入库前统一换算为隔离检出内的相对路径；Parasoft C/C++test 的 `file://<host>/<drive>:/...` 形式也按该规则归一化。检出外部的诊断路径不会被当作仓库变更文件。

证据查询不返回无界发现列表：`getMrEvidence()` 等聚合响应中的每个 `evidence_run` 最多携带前 20 条发现，并附带 `findingsTotal`、`findingCounts` 与 `findingsWindow`；完整发现通过按 `runId` 分页的只读接口读取，单页最多 100 条。页面在发现数超过 6 时默认折叠，展开后按 20 条分页并替换当前页 DOM，避免把数万条发现一次序列化、传回并挂载成 React 节点。旧运行与全部发现仍保留在 SQLite 中，不通过删除历史数据解决卡顿。

每条证据发现按需读取代码证据：`GET /api/gitlab/mrs/:id/evidence/findings/:findingId/source` 校验 MR 连接所有者后，按该发现的 `evidence_run -> gate_target -> project/source_commit` 读取 Git 快照，不读取当前工作区。接口返回命中行所在的 20 行对齐代码块，页面默认只显示命中行前后各 4 行并可继续展开本块；同一运行、文件、代码块共享客户端缓存，但每条发现重新绑定自己的命中行高亮。源文件上限 1 MiB，二进制、提交/文件缺失、超限、行号越界和 Git 读取失败均返回 `available: false` 及明确原因，不伪造空片段；响应不返回本地仓库路径，并携带代码块 SHA-256。

人工处置证据发现时，`finding_dispositions` 同步保存所依据的证据运行 ID、目标上下文哈希、源提交、片段 SHA-256 与代码证据状态，审计事件记录同一引用；重新运行后自动重开的发现清空旧的人工依据，避免把上一次修复裁决误显示为本次处置。风险分析或其他主体的同指纹处置不会覆盖已有证据引用，也不伪造证据字段。证据片段不可用时仍允许记录处置，但会明确保存不可用原因。

### 外部扫描的变更归因

外部 `scan` 门禁在源提交与目标分支基线提交上使用同一工具、命令和规则配置分别生成 SARIF，再按稳定指纹比较：

- 指纹由工具、规则、仓库相对路径、消息与重复出现序号组成，不包含行号；行号移位仍视为同一条发现，基线中的建议项在源提交升级为强制项时归为本次新增。
- 只有本次新增的发现写入 `evidence_findings`、参与未豁免强制计数、人工处置与修复后重开。与基线同指纹的存量项只计入 `details.comparison.legacy`，不阻断当前评审；`introduced`、`baseline`、`source`、`resolved` 计数和基线报告 SHA-256 一并保存。
- 任一扫描超时、退出码非 0、SARIF 缺失/解析失败、工具名不一致或基线提交不可用时，状态为 `failed` 或 `missing_report`，不会把不完整比较当成通过，也不会把源报告全部计为本次新增。
- IAR/Parasoft MISRA 扫描仅在 C/C++ 源文件变更时扫描变更翻译单元；头文件变更时从 IAR 生成的 `compile_commands.json` 与 `.ninja_deps` 构造包含依赖并选取受影响的翻译单元。依赖记录缺失/过期、头文件删除/重命名、IAR `.ewp` 工程配置变化或编译数据库缺项时回退扫描 BDF 全部翻译单元，并在扫描计划与 `details.scanScope` 记录范围及回退原因。基线扫描沿用源扫描计划中的同一翻译单元清单。
- GC9005 第一阶段只覆盖 `cpu0app/GC9005LIB` Eclipse 工程。包装脚本在隔离检出中用 RT-ThreadStudio `eclipsec` headless build 生成 `Debug` makefile、ELF 和 `.d` 依赖；源文件变更选对应翻译单元，头文件变更按 `.d` 反查受影响单元，`.cproject`/`.project`/`makefile.targets` 变更回退 CPU0 全量。`cpptesttrace` 在 `Debug` 目录生成 BDF，并把工作目录与源文件参数改写为 CPU0 工程相对路径；`cpptestcli` 使用 `gcc_10-64` 解析族、临时硬链接的 `gcc/g++` 与 `GCC_EXEC_PREFIX` 指向 RISC-V 工具链，C 文件使用 `MISRA C 2012`，C++ 文件使用 `MISRA C++ 2008`，每批最多 40 个翻译单元。CPU0 之外的变更记入 `details`/扫描计划的未覆盖列表，不冒充已由该门禁覆盖。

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
| 健康与认证 | `GET /api/health`、`/api/auth/status`；`POST /api/auth/setup`、`register`、`login`、`logout` |
| 团队与策略 | `GET/POST/PUT /api/users...`、`GET /api/policies`、`PUT /api/policies/:level` |
| 项目 | `GET/POST /api/projects`、`PUT /api/projects/:id`、`POST .../refresh`、`GET .../refs` |
| 本地评审 | `GET/POST /api/reviews`、Diff、viewed、comments、replies、checklist、reviewers、decision |
| 追溯与门禁 | `POST/DELETE /api/reviews/:id/trace...`、`POST /api/reviews/:id/gates/:kind/run` |
| 豁免与产物 | `POST /api/reviews/:id/exemptions`、`GET /api/exemptions`、`GET /api/artifacts/:id/download` |
| 审计与导出 | `GET /api/audit`、`GET /api/reviews/:id/audit`、`GET /api/metrics`、report、trace CSV |
| GitLab 连接 | `GET/POST /api/gitlab/connections`、`PUT/DELETE .../:id`、`POST .../:id/sync` |
| GitLab MR | `GET /api/gitlab/mrs`、`GET/POST /api/gitlab/mrs/:id/...` 同步、评论、回复、解决、总评、批准 |
| MR 风险 | `GET .../:id/risk`、`PUT .../:id/projects`、`POST .../:id/risk/analyze`、`POST .../:id/risk/refresh-repositories`（管理员）、`GET .../:id/risk/analyses/:analysisId/findings/:fingerprint/source`（分析快照只读代码块）、`POST .../:id/risk/analyses/:analysisId/findings/:fingerprint/disposition` |
| MR 门禁证据 | `GET /api/gitlab/mrs/:id/evidence`（每类内嵌前 20 条）、`GET .../:id/evidence/:kind/findings?runId=&offset=&limit=`（分页，单页最多 100）、`GET .../:id/evidence/findings/:findingId/source`（绑定扫描提交的只读代码块）、`POST .../:id/evidence/:kind/run`、`POST .../:id/evidence/findings/:fingerprint/disposition`、`GET .../:id/evidence/artifacts/:artifactId/download`（连接所有者） |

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
