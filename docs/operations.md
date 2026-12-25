# 运行与验证手册

更新日期：2026-12-25

## 环境

- Node.js **24+**，使用内置 `node:sqlite`、原生 fetch 与独立测试脚本。
- Git：本地门禁必须；GitLab 风险分析需要读取已确认的本地仓库。只做 GitLab 同步和写回时可不配置本地项目。
- 构建、测试、SARIF、资源分析所需的编译器/工具由具体项目配置，平台不自动安装。
- 浏览器：Chrome 或 Edge；端到端脚本使用 `playwright-core`。

## 启动

```powershell
npm install
npm run dev
```

- 前端：<http://127.0.0.1:5173/>
- API：<http://127.0.0.1:8787/>
- 健康检查：`Invoke-RestMethod http://127.0.0.1:8787/api/health`

生产模式：

```powershell
npm run build
npm start
```

`npm start` 由 Node 同时托管 API 与 `dist/`，默认从 `http://127.0.0.1:8787/` 访问。

Windows 常驻或可信局域网运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\start-stackgate.ps1
```

- 该脚本默认使用 `HOST=0.0.0.0`、`PORT=8787`，隐藏启动 Node 并等待其退出；调用终端会保持前台，标准输出和错误分别写入 `data/logs/stackgate.log`、`stackgate.error.log`，启动异常写入 `stackgate.startup-error.log`。
- `Local\StackGateServer` 互斥量阻止同一 Windows 会话重复启动脚本；需要开机自动运行时，由任务计划或启动项调用该脚本，仓库不自动安装系统任务。
- 局域网直连只适合可信网络；防火墙仅放行必要网段，跨网段、访客网络或长期使用应配置 HTTPS 反向代理或零信任入口。

完成首个管理员初始化后，登录页开放本地账户自助注册。注册账户默认仅拥有 `developer` 角色，不自动获得功能安全资质或管理员权限，需由管理员在“团队与资质”中调整。

## 配置项

| 变量 | 作用 | 默认 |
| --- | --- | --- |
| `PORT` | API/生产 HTTP 端口 | `8787` |
| `STACKGATE_PORT` | `PORT` 未设置时的端口别名 | 未设置 |
| `HOST` | 监听地址 | 直接启动为 `127.0.0.1`；`start-stackgate.ps1` 默认为 `0.0.0.0` |
| `STACKGATE_DATA_DIR` | 数据库、密钥、产物、镜像根目录 | `./data` |
| `STACKGATE_DB` | 单独覆盖 SQLite 文件路径 | `<data>/stackgate.db` |
| `STACKGATE_SECRET_KEY` | 32 字节 Token 加密密钥，64 位 hex 或 base64 | 自动创建 `<data>/.secret.key` |
| `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` | Node 代理；已有值优先，否则读取系统代理 | 继承环境/系统设置 |
| `NODE_EXTRA_CA_CERTS` | 额外 CA bundle | 合并 `<data>/certs/*.pem|crt` |
| `CHROME_PATH` | UI 验证用浏览器路径 | `C:\Program Files\Google\Chrome\Application\chrome.exe` |
| `TEMP` / `TMP` | 系统临时目录；隔离检出使用其下 `stackgate-checkouts` | 继承系统设置 |

生产部署应显式提供 `STACKGATE_SECRET_KEY` 并单独备份；密钥丢失会导致已有 GitLab Token 无法解密。`PORT`、`HOST` 等由启动包装脚本传给 API。

没有独立的检出目录配置项。门禁临时检出固定放在 `os.tmpdir()/stackgate-checkouts`，正常完成或抛错时由 `finally` 删除；进程被强杀或崩溃时可能遗留，因此修改 `TEMP`/`TMP` 会同时影响 IAR、C/C++test、Git 等子进程，不能只移动 StackGate 的检出目录。

## 代理与内部 CA

- Windows 下开发/生产启动脚本读取当前用户系统代理，并让 Node 使用系统证书路径。
- 内部 GitLab 使用自签证书时，把 PEM 证书放入 `data/certs/`，保留 `.pem` 或 `.crt` 扩展名并重启服务。
- 脚本会合并证书到 `data/certs/.stackgate-ca-bundle.pem` 并通过 `NODE_EXTRA_CA_CERTS` 传给子进程，不关闭 TLS 校验。
- 已显式设置 `NODE_EXTRA_CA_CERTS` 时以外部配置为准。

## 数据与备份

`data/` 默认包含：

- `stackgate.db` 及 WAL/SHM
- `.secret.key`
- `artifacts/` 门禁归档产物
- `repos/` 远程 Git 裸镜像
- `certs/` 内部 CA

备份步骤：

1. 停止 API 服务，确保 WAL 完成落盘。
2. 复制整个 `data/`，不要在服务运行时只复制主 DB 文件。
3. 恢复时放回同一数据目录并确认运行账户权限。

数据库迁移在 `initDatabase()` 启动时幂等执行。迁移风险分析表时会重建旧表、保留快照 ID/结果/处置，旧快照 subject 标记为 legacy，不会继续显示为当前有效。旧版门禁运行、发现、产物和豁免会复制到统一的 `gate_targets` / `evidence_runs` / `evidence_findings` / `evidence_artifacts` / `finding_dispositions`，旧表保留用于追溯；旧门禁目标的上下文哈希强制带 `legacy:` 前缀，因此升级前运行不能冒充当前策略/设置下的有效证据。旧 GitLab 风险处置迁移后按主体与指纹继续生效，迁移后检查外键。启动时若发现上次进程遗留的 `running` 证据，会标记为 `failed` 并写审计，避免永久阻塞重跑。

## 自动化验证

```powershell
npm run build
npm run test:server
node --disable-warning=ExperimentalWarning scripts/verify-real-ui.mjs
node --disable-warning=ExperimentalWarning scripts/verify-gitlab-ui.mjs
```

`npm run test:server` 实际依次运行：

1. `server/tests/integration.mjs`：临时 Git 仓库、GCC 构建/测试、覆盖率、SARIF、资源预算、豁免、产物、哈希审计、引用漂移。
2. `server/tests/evidence.mjs`：统一 `GateTarget`/Evidence 持久化、策略变化后过期与重跑、`missing_report`/`missing_metrics` 区分、原始报告 SHA-256、证据发现聚合上限与分页接口、按扫描提交读取代码证据及缺失文件/租户隔离、处置保存证据运行/提交/摘要及不可用原因、GitLab MR 手动取证与映射变化过期、修复后重开。
3. `server/tests/evidence-migration.mjs`：旧门禁迁移标记 `legacy`/过期、运行中证据跨重启回收、审计链和外键。
4. `server/tests/scan-baseline.mjs`：扫描范围选择/依赖回退、稳定指纹差分、存量强制项不阻断、本次新增强制项阻断、基线报告缺失不算通过。
5. `server/tests/scan-eclipse.mjs`：CPU0 Eclipse `.d` 解析、Windows 盘符转义、受影响翻译单元选择、资源名冲突防护和 BDF 工程相对路径改写。
6. `server/tests/gitlab.mjs`：模拟 GitLab API、Token 加密、队列过滤、讨论/批准写回、项目映射、修订解析、风险并发、策略/Diff/规则过期、处置和租户隔离。
7. `server/tests/gitlab-risk.mjs`：真实临时 Git 仓库中的五维规则、函数范围、只检索非测试源码的同仓引用与截断语义、跨仓同名候选、独立提交、subject 变化和缺提交覆盖率。
8. `server/tests/gitlab-risk-refresh.mjs`：真实临时 Git 远端、管理员仓库刷新与重新分析、提交补齐后上下文恢复、风险发现代码片段绑定分析提交与缺提交/非法参数/权限处理及非管理员拒绝。

UI 脚本会启动临时数据库与模拟 GitLab，并把截图写入 `artifacts/real-*.png`。GitLab UI 脚本验证默认风险首屏、五类门禁证据面板、大量发现默认折叠与分页替换、门禁与风险发现代码片段按需展开（含收起）及同块共享加载、外部扫描新增/存量与范围展示、自动映射、人工确认、手动分析、处置、Diff/讨论写回和移动端无横向溢出。

## 常见问题

| 现象 | 检查与处理 |
| --- | --- |
| GitLab MR 未显示 | 当前用户必须是 author、reviewer、assignee，或 MR 详情明确标记 `user.can_merge=true`；列表字段只用于发现候选，不用于最终权限判断。确认 Token scope、VPN/代理、同步记录 `discovered/synced/skipped/warnings` |
| GitLab Token 前缀不是 `glpat` | 不按前缀判断令牌类型；连接校验会依次尝试 `PRIVATE-TOKEN` 与 `Authorization: Bearer`，保存成功的方式。令牌仍需被实例或网关接受并具备 `api` scope，内容不得写入日志或聊天 |
| 风险页没有分析 | 先确认至少一个本地项目映射；主仓库固定 MR head SHA，关联仓库填写可解析的 SHA/分支/标签 |
| 风险页门禁证据无法运行 | 确认已人工确认项目映射，且主项目本地仓库可读并包含 MR head 提交；取证不会自动 fetch，需管理员刷新仓库或外部安全拉取提交 |
| 自动映射不正确 | 映射只是建议；核对项目 `origin`、MR 项目路径后人工调整顺序或项目 |
| 分析显示过期 | Diff/基线、映射/修订、动态内存策略、规则版本或仓库提交可用状态发生变化；按提示重新分析 |
| 证据显示过期 | 项目映射、仓库状态、MR 提交/基线/Diff、策略版本或门禁设置变化；旧证据只保留追溯，需要重新运行 |
| 证据产物下载 404 | GitLab MR 产物必须使用会话账户对应 MR 的 `/evidence/artifacts/:artifactId/download` 地址；跨账户或通用 `/api/artifacts` 访问会拒绝 |
| 证据处置返回 409 | 该发现不属于当前上下文最新有效运行（可能映射、策略或提交已变化）；重新运行对应门禁后再处置 |
| 发现代码片段不可用 | 门禁片段读取该次证据运行的 `source_commit`，风险片段读取该次风险分析记录的仓库提交；都不使用当前工作区。检查提示中的提交或文件缺失、源文件超过 1 MiB、二进制文件或扫描行号越界原因。该状态不影响历史发现、其余规则结果和处置记录 |
| 证据处置依据不明 | 新处置在 `finding_dispositions.evidence_run_id`、`evidence_context_hash`、`evidence_source_commit`、`evidence_snippet_sha256`、`evidence_source_status` 与对应审计事件中保存引用；旧处置或未携带证据的风险处置留空，不伪造历史片段 |
| 本地仓库缺少提交 | 风险页提示处由管理员点击“拉取提交并重新分析”（只 fetch 当前 MR 已确认仓库后再分析），或在外部安全拉取；风险分析本身只读，不会自动 fetch |
| 关联仓库没有引用 | 确认填写的是该仓库自己的提交；跨仓命中只作为同名候选，不会冒充真实依赖 |
| 门禁失败 | 查看证据运行的 `status`、`output/details`、原始报告路径与 SHA-256、超时、退出码、产物与策略阈值；外部扫描重点看 `details.comparison`（baseline/source/introduced/legacy/resolved）和 `details.scanScope`（范围、目标数、回退原因）；`not_configured`/`missing_report`/`missing_metrics`/`stale` 都不会算通过 |
| MISRA C:2012 外部扫描不可用 | 该项目使用 Parasoft C/C++test 的 `builtin://MISRA C 2012` 规则集输出 SARIF 2.1；源提交和基线提交分别在隔离检出中初始化子模块、构建并生成 BDF，未安装工具、构建失败、BDF 缺文件、基线/源扫描失败或基线 SARIF 缺失都不会算通过。仅 C/C++ 源文件变更时只扫描 BDF 中的变更翻译单元；头文件变更时按 IAR 生成的 `compile_commands.json` 与 `.ninja_deps` 选取受影响翻译单元，依赖不可靠或 `.ewp` 工程配置变化时回退扫描全部翻译单元 |
| CPU0 外部扫描未配置或失败 | `M2505-gc9005` 的扫描命令应调用 `%STACKGATE_APP_ROOT%\scripts\scan-parasoft-cpu0.mjs`，SARIF 路径为 `.stackgate/eclipse-misra/report.sarif`。脚本在隔离检出调用 RT-ThreadStudio `eclipsec` 构建 CPU0，再按 `.d` 选择 C/C++ 翻译单元并分别运行 `MISRA C 2012`、`MISRA C++ 2008`。检查 Eclipse/工具链/Make 路径、Eclipse 构建是否生成 `GC9005LIB.elf`、`.d` 是否完整及批次是否出现 `c++test_*.txt` 预处理问题；CPU0 之外的 `.cproject` 目前未覆盖 |
| 外部扫描显示大量存量发现 | 基线差分只把本次新增发现写入 `evidence_findings` 并参与阻断；同指纹存量项仅计入 `details.comparison.legacy`。若整份报告都被判为新增，检查基线提交、基线报告、工具名与规则配置是否和源扫描一致 |
| 门禁证据发现过多或页面卡顿 | 聚合响应的 `findings` 最多为前 20 条；使用 `findingsTotal`、`findingCounts`、`findingsWindow` 判断总量和下一页，完整列表调用 `GET /api/gitlab/mrs/:id/evidence/:kind/findings?runId=&offset=&limit=`（`limit` 上限 100）。页面默认折叠超过 6 条的列表并分页渲染，不要清空历史证据或一次返回全部发现 |
| GitLab TLS 失败 | 检查代理、系统时间、证书链和 `data/certs/`；不要关闭 TLS 校验 |
| UI 验证找不到浏览器 | 设置 `CHROME_PATH` 指向 Chrome/Edge 可执行文件 |

## 安全边界

- 项目门禁命令由管理员配置并以服务账户权限运行；只给可信管理员项目配置权。
- 不要把 8787 直接暴露到不可信网络；对外部署需放在受信任 HTTPS 反向代理/零信任入口后。
- GitLab Token、本地密钥和数据目录按生产密钥管理；日志与截图不得泄露明文 Token。
- 当前是单机/单进程 SQLite 设计；并发保护覆盖单服务与有限数据库乐观校验，不宣称多节点高可用。
