# AGENTS.md

编码 Agent 的**行为准则**。仓库工程约束见 [`docs/repo_constraints.md`](docs/repo_constraints.md)；项目入口见 [`README.md`](README.md)。

## 执行原则

- **技能先文档后代码**：改技能行为、数值或 Feat 落点前，必须先更新 `design/` 活跃稿（必要时同步 `docs/` 实现说明与 `config/data/skills.json`），再动 Lua / Web 运行时。
- **先想清楚再写**：假设写清楚；有歧义且会阻塞正确实现时再问。
- **够用就好**：最小改动解决问题；不预支抽象、不堆无效防御。
- **手术式修改**：只动任务相关代码，风格与周边一致。
- **可验证再收工**：多步任务先定验收标准，能跑检查就不要停在「看起来对」。

## 工作方式

- **做完再停**：除非方向性歧义或不可逆决策，否则一次闭环完成再汇报。
- **少要权限**：能 Read/Edit/Grep 完成的不要 Shell；可合并的命令合并跑。
- **危险操作后置**：删除、`git reset`、大面积覆盖等放最后，并先说明影响。
- **Web E2E 按职业收口**：只改某职业技能 / Feat / 被动时，只跑该职业对应用例（见 [`docs/README.md`](docs/README.md) §Web E2E）；**不要默认跑全量 Playwright**。跨职业 / 战斗核心 / SSOT / Roguelike 流程改动再扩面或全量回归；**仅 `bin/` 不算 Web 验收完成**。
- **提交节奏**：完成后不自动 commit；用户确认后再 commit，commit 后自动 push。
- **开发版发布**：开发阶段以 Web 为首发，发布到 GitHub Pages。发布 Pages 的请求授权提交并推送本次 Web 改动。微信和抖音小游戏在单独要求时再构建或发布。

## 改代码前读什么

| 文档 | 用途 |
| --- | --- |
| [`docs/repo_constraints.md`](docs/repo_constraints.md) | 5e、目录、镜像、平衡、文档、元数据 |
| [`docs/implementation_guidelines.md`](docs/implementation_guidelines.md) | 实现规范与测试口径 |
| [`design/README.md`](design/README.md) | 策划规则（活跃稿） |
