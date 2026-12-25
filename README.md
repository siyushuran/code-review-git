# 栈衡 StackGate

面向嵌入式团队的代码评审与质量证据平台：

- 同步当前用户相关的真实 GitLab MR，查看 Diff/discussions，并向 GitLab 评论、回复、解决和批准。
- 对 GitLab MR 做确定性风险分析，并由评审者手动运行统一门禁取证：证据绑定提交、映射、策略与规则版本，过期后只保留追溯。
- 对本地 Git 项目执行构建、测试/覆盖率、SARIF 扫描、资源预算和内置静态门禁，共享 `GateTarget`、Evidence 记录与发现处置，并管理批准、追溯、豁免、产物与审计链。

## 文档

- [文档索引](docs/README.md)
- [产品功能清单](docs/product-features.md)
- [架构与数据模型](docs/architecture.md)
- [运行与验证手册](docs/operations.md)
- [跨领域依据](docs/research/cross-domain-evidence.md)
- [后续方向](docs/research/roadmap.md)

## 环境

- Node.js **24+**（使用内置 `node:sqlite`，本机验证版本 24.14.1）
- Git：本地项目门禁需要；GitLab 风险分析读取已确认的本地仓库。只做 GitLab 同步/写回不要求本地项目。
- 按项目安装交叉编译器、静态分析器、测试运行器等。
- Chrome/Edge：运行端到端 UI 验证时使用。

## 启动

```powershell
npm install
npm run dev
```

- 前端：<http://127.0.0.1:5173/>
- API：<http://127.0.0.1:8787/>
- 健康检查：`http://127.0.0.1:8787/api/health`
- 默认数据目录：`data/`，数据库为 `data/stackgate.db`

生产模式：

```powershell
npm run build
npm start
# http://127.0.0.1:8787/
```

首次访问需要创建第一个管理员账户。作者不能批准或豁免本人评审，需创建其他具备相应角色和有效资质的成员。

常用环境变量：`PORT`、`HOST`、`STACKGATE_DATA_DIR`、`STACKGATE_DB`、`STACKGATE_SECRET_KEY`。Windows 启动脚本会应用系统代理和 `data/certs/` 中的内部 CA；完整配置、备份与排障见 [运行手册](docs/operations.md)。

Windows 常驻或可信局域网运行可用 `powershell -ExecutionPolicy Bypass -File .\scripts\start-stackgate.ps1`；脚本默认监听 `0.0.0.0:8787`，日志写入 `data/logs/`，并阻止同一用户会话重复启动。直接 `npm start` 仍只监听 `127.0.0.1`；跨网段或不可信网络应放在 HTTPS 反向代理后。

## 主要流程

### GitLab MR

1. 在“团队与资质”创建本地成员，由成员连接自己的 GitLab 账户和 Access Token。
2. 同步可见的开放 MR，纳入当前用户为 author、reviewer、assignee、可批准或详情标记 `user.can_merge=true` 的条目，并缓存原始 Diff、discussions、approvals、标签和流水线摘要。
3. 在详情页进行风险分析、行级评论、回复、解决 discussion、总评、Approve/Unapprove。
4. 在风险页手动运行五类门禁证据；第一版不回写 GitLab。
5. GitLab 始终负责合并和审批规则；平台不会自动合并或自动发布风险结论。

### GitLab MR 风险分析

1. 系统给出本地项目映射建议，评审者人工确认；主仓库绑定 MR `head SHA`，关联仓库必须填写独立修订。
2. 评审者点击“分析当前提交”；平台只读执行 Git 查询与确定性规则，不运行 AI，不执行构建/测试/扫描命令。
3. 输出逻辑正确性、中断与并发、硬件契约、时间与资源、可靠性场景五个维度的代码信号，以及高风险文件、修改函数/符号、同仓引用、跨仓同名候选和人工确认问题。
4. 发现可标记“确认需要关注”“无需处理”或“已修复”；修复后再次命中自动重开。处置不自动写回 GitLab。
5. 分析主体绑定完整 MR Diff/基线、映射、规则设置、引擎版本和仓库提交状态；任一输入变化即过期。
6. 页面提示本地仓库缺少 MR 提交时，管理员可点击“拉取提交并重新分析”，仅拉取已确认仓库的远端引用后重新分析。

### GitLab MR 门禁取证

1. 确认本地项目映射后，在风险页按类型手动运行内置静态、SARIF 扫描、构建、测试/覆盖率或资源预算。
2. 服务端在主项目临时检出 MR `head SHA`，解析缓存的 MR Diff；外部扫描另在隔离检出运行基线提交并比较稳定指纹，仅本次新增问题参与阻断，存量项只统计数量。测试覆盖率按 MR 标签推断的安全等级选择策略（缺少标签用 QA），运行前要求主仓库可读且提交存在，不向源仓库自动 fetch。
3. 证据记录命令、环境摘要、原始报告路径/SHA-256、基线/新增/存量比较、扫描范围、产物 SHA-256、策略/引擎/规则版本、状态与目标上下文哈希；输入变化后显示过期，大量发现默认折叠并按服务端分页加载，产物按 MR 所属账户校验下载。
4. 未配置、运行中、失败、缺少报告、缺少指标、过期或基线比较不完整均不会算通过；只允许处置当前有效证据的发现，处置保存到 StackGate，不写回 GitLab。

### 本地项目门禁

1. 管理员接入本地仓库路径或远程 Git 地址，配置构建、测试、扫描、资源与默认分支。
2. 评审者创建源/目标引用并锁定提交；门禁在独立临时检出中手动运行。
3. 平台解析退出码、SARIF、覆盖率、资源预算和产物哈希；外部扫描做源/基线差分；M2505 的 IAR 工程按翻译单元和 Ninja 依赖收敛，GC9005 当前仅覆盖 CPU0 Eclipse 工程 `cpu0app/GC9005LIB`，按 `.d` 依赖收敛，依赖不可靠或 `.cproject` 变化时回退该工程全量；未配置、未执行、失败、缺报告都不会算通过。
4. 策略控制角色、人数、资质、覆盖率、追溯与 SLA；作者不能批准本人评审；豁免由另一名合规 FSE 批准并到期失效。
5. 结果为“可合并”时平台也只给结论，不自动合并。

完整状态、规则和当前边界见 [产品功能清单](docs/product-features.md)。

## 验证

```powershell
npm run test:server
npm run build
node --disable-warning=ExperimentalWarning scripts/verify-real-ui.mjs
node --disable-warning=ExperimentalWarning scripts/verify-gitlab-ui.mjs
```

- `test:server`：本地评审集成、统一证据生命周期、外部扫描基线差分与范围选择、CPU0 Eclipse `.d` 依赖解析与 BDF 规范化、模拟 GitLab 集成、风险分析单测。
- `verify-real-ui.mjs`：真实临时数据库与生产静态前端，覆盖本地评审/门禁主流程。
- `verify-gitlab-ui.mjs`：模拟 GitLab，覆盖队列、风险首屏/映射/分析/处置、门禁证据折叠与分页、门禁与风险发现代码片段按需展开及同块共享加载、Diff/讨论写回、批准和移动端。

测试运行细节、浏览器路径和排障步骤见 [运行与验证手册](docs/operations.md)。

## 当前边界

- 单机/单进程 Node + SQLite；适合个人、内网团队试点或构建机，不是集群高可用方案。
- GitLab MR 已接入统一 `GateTarget` 与 Evidence，只支持人工触发；不自动同步/触发或写回 GitLab Commit Status。
- 环境摘要尚不记录编译器/SDK/镜像指纹，也没有签名 attestation 或透明日志。
- 不使用 AI 生成评审结论；不自动发 GitLab Commit Status、不自动评论风险结果、不自动批准或合并。
- 尚未内置 GitLab Webhook/OAuth、Gitea、DOORS/禅道连接器和签名透明日志。
- 本地门禁命令以服务账户权限运行，只允许可信管理员配置；对外部署需置于 HTTPS 反向代理或零信任入口后。
