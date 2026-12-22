# 跨领域问题映射与外部依据

核实日期：2026-12-21；资料整理：2026-12-22

## 结论与效力

**已核实：** GitLab 镜像、评审清单、门禁、证据过期、告警过多和 AI 建议可靠性，分别对应决策支持、结构化安全检查、Stage-Gate、配置管理、告警分诊、可复现构建和证据溯源等成熟问题。

**适用推断：** StackGate 的方向应是“评审主张 -> 所需证据 -> 自动取证 -> 缺口或冲突 -> 人工判断”，不是继续复制外部系统页面。

**尚未验证：** 本文没有做专利检索、市场规模调查或竞品穷举。概念本身通常不新；潜在差异化来自固件领域规则、证据模型和本地只读上下文能力。

## 问题映射

| StackGate 问题 | 其他领域的经典问题 | 成熟方案 | 对平台的约束 |
| --- | --- | --- | --- |
| GitLab 页面只有同步和写回 | 信息展示没有变成决策支持；告警疲劳 | 在决策点给少量、可执行、可解释的信息 | 每条提示说明触发证据、影响和下一步 |
| “已读”或勾选清单被当成评审完成 | 安全检查退化成形式打勾 | 结构化挑战-响应、明确责任人、独立验证 | 已读只表示浏览进度；结论必须指向证据 |
| 结论绑定可变分支或旧提交 | 配置漂移、TOCTOU、批准后内容变化 | 不可变摘要；输入变化后自动过期 | 绑定 source/base/Diff/策略；变更即失效 |
| 多工具输出散落 | 数据孤岛、结果模型不统一 | 公共交换格式 + 统一证据信封 | 保留 SARIF 等原报告，同时生成统一证据 |
| 临时检出仍依赖宿主机 | 不可复现构建、环境差异 | 固定工具链、环境摘要、隔离 Runner | 逐步记录编译器、SDK、依赖和镜像摘要 |
| 需求和测试靠自由文本 ID | 追溯断裂、基线失真 | 双向类型化链接、版本化基线 | 不能只靠字符串约定，并需保证引用存在 |
| 静态告警过多 | 误报疲劳、低价值信息淹没重点 | 只评价新代码、风险分级、去重、反馈闭环 | 稳定指纹、处置理由、豁免与到期重开 |
| AI 给出看似合理的意见 | 自动化偏置、责任边界模糊 | 人在回路、引用证据、表达不确定性 | AI 不得自动给“可合并”，必须人工确认 |
| 门禁只有红绿状态 | Stage-Gate 被误做成里程碑打卡 | 明确交付物、准入标准和 Go/Kill/Hold 决策 | 门禁需要主张、标准、证据和责任人 |

## 外部来源

### 1. 决策支持不等于展示数据

Bates 等在 JAMIA 2003 总结临床决策支持成功要素，包括速度、嵌入用户工作流、可执行和持续监测。

来源：DOI `10.1197/jamia.M1370`，<https://pmc.ncbi.nlm.nih.gov/articles/PMC264429/>。

迁移结论：原始 Diff 是信息，不是决策支持；平台要回答“确认什么、证据是什么、还缺什么”。

### 2. 告警疲劳与自动化偏置

Felisberto 等 2024 的系统综述和荟萃分析纳入 16 篇研究，汇总医生告警覆盖率 90%（95% CI 85%-95%，异质性很高）。Goddard 等 2012 系统综述则归纳了自动化偏置的缓解因素：展示信息而非直接命令、表达置信程度、明确责任和培训。

来源：

- Felisberto M 等，DOI `10.1177/14604582241263242`，<https://pubmed.ncbi.nlm.nih.gov/38899788/>
- Goddard K 等，DOI `10.1136/amiajnl-2011-000089`，<https://pubmed.ncbi.nlm.nih.gov/21685142/>

迁移结论：自动化结果应是带证据的候选发现，不是不可质疑的裁决。

### 3. 安全检查的结构化价值

WHO 19 项手术安全核查表在 8 国 8 家医院的前后对照研究中，与死亡率 1.5% 降至 0.8%、住院并发症 11.0% 降至 7.0% 相关。该研究不能直接证明代码清单有效，也不能单独证明因果。

来源：Haynes AB 等，NEJM 2009，DOI `10.1056/NEJMsa0810119`，<https://pubmed.ncbi.nlm.nih.gov/19144931/>。

迁移结论：清单应要求具体回答和证据，而不是只记录“看过”。

### 4. 安全关键系统的 IV&V 与 assurance case

NASA-STD-8739.8 要求系统化软件保证、软件安全和 Independent Verification and Validation。Goal Structuring Notation 显式建模需求、主张、上下文、策略、证据及关系。

来源：

- NASA-STD-8739.8 Rev B，<https://standards.nasa.gov/standard/NASA/NASA-STD-87398>
- Safety-Critical Systems Club，<https://scsc.uk/gsn>、<https://scsc.uk/in-a-nutshell>

迁移结论：可采用轻量 assurance case，让每条评审主张连接支持/反驳证据和作用域。

### 5. 证据必须绑定不可变产物

SLSA v1.0 provenance 描述产物在哪里、何时、如何产生，并用摘要标识输入和产物。GitHub 分支保护支持在 Diff 改变时使旧批准过期，并要求必需状态检查针对允许合并的提交通过。

来源：

- <https://slsa.dev/spec/v1.0/provenance>
- <https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches>

迁移结论：旧提交通过不能证明新 Diff 安全；新鲜度是证据的一部分。

### 6. 可复现构建

Reproducible Builds 强调环境记录、消除时间/路径/随机性等变化源，使独立环境能够重建并验证相同结果。

来源：<https://reproducible-builds.org/docs/>。

迁移结论：临时 Git 检出只隔离工作区，尚未隔离工具链和环境。

### 7. 统一交换格式与质量门禁

SARIF 2.1.0 是 OASIS 静态分析交换标准。SonarQube 等成熟平台把条件组合成 quality gate，在合并请求和 CI 中形成通过/失败结论。

来源：

- <https://docs.oasis-open.org/sarif/sarif/v2.1.0/sarif-v2.1.0.html>
- <https://docs.sonarsource.com/sonarqube-server/quality-standards-administration/managing-quality-gates/introduction-to-quality-gates>

迁移结论：继续复用 SARIF；平台新增的是跨工具证据语义，而不是另一套扫描报告格式。

### 8. 代码评审与静态分析实践

Google Engineering Practices 将评审关注点分为设计、功能、复杂度、测试、命名、注释、风格和文档。Google Research 的静态分析实践把自动检查嵌入开发者提交前流程。

来源：

- <https://google.github.io/eng-practices/review/>
- DOI `10.1145/3188720`，<https://research.google/pubs/lessons-from-building-static-analysis-tools-at-google/>

迁移结论：机械规则交给自动化，人的注意力留给设计、行为和证据缺口。

### 9. Stage-Gate

Cooper 的 Stage-Gate Idea-to-Launch 体系在阶段关口依据交付物和标准作 Go/Kill/Hold 决策。

来源：DOI `10.1111/j.1540-5885.2008.00296.x`，<https://doi.org/10.1111/j.1540-5885.2008.00296.x>。

迁移结论：门禁的成熟部分不是红绿徽章，而是准入标准、证据和决策责任。
