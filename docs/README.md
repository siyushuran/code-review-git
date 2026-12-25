# StackGate 文档索引

本目录记录当前可运行能力、实现边界、运行维护方式和后续方向。功能是否成立以源码与自动化测试为准；文档负责解释入口、约束和取舍。

| 文档 | 读者 | 内容 |
| --- | --- | --- |
| [产品功能清单](product-features.md) | 用户、测试、产品 | 当前页面与实际能力、状态语义、明确未实现项 |
| [架构与数据模型](architecture.md) | 开发、维护者 | 模块边界、核心流程、API 分组、SQLite 数据模型 |
| [运行与验证手册](operations.md) | 部署者、维护者 | 环境变量、本机/Windows 常驻与局域网启动、TLS/代理、备份、迁移、测试与排障 |
| [跨域依据](research/cross-domain-evidence.md) | 产品、架构 | 跨领域问题映射与外部标准/论文核实 |
| [后续方向](research/roadmap.md) | 产品、开发 | 当前基线、尚未实现的 P1/P2 能力与验收标准 |

## 事实来源

1. 运行时行为以 `server/`、`src/` 和 `scripts/` 为准。
2. 对外操作入口以根目录 [README](../README.md) 为准。
3. 研究文档中的“建议”“后续”不是当前功能，不得据此宣称已经实现。
4. `data/`、`dist/`、`artifacts/` 是运行产物，不作为需求或架构来源。

## 维护规则

- 新增页面、API、数据库表、门禁语义或部署变量时，同步修改 `product-features.md`、`architecture.md` 和 `operations.md` 中对应位置。
- 修改风险分析输入、规则或过期条件时，同时更新架构中的 subject/freshness 说明与测试。
- 已落地能力从 `research/roadmap.md` 删除，不保留“已完成”流水账。
- 研究结论保留来源、效力边界和日期；跨领域类比不能写成平台已验证效果。
