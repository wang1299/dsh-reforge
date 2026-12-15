# DSH-Reforge 文档

[English](index.en.md) · [版本与发行状态](release-status.md)

`0.1.0-alpha.3` 包含以下功能与示例。[从安装包运行两个示例](releases/v0.1.0-alpha.3.md)。

- [检查经验与复验代码变更](memory-maintenance.md)涵盖只读检查、共享来源提示，以及由所有者确认后按原用例复验。
- [验收驱动的修复 Agent 示例](../examples/repair-agent/README.md)用脚本响应演练原生工具、任务重规划和独立验收，全程无需模型 API。
- [本地语义准入与拒选评测](evaluation/semantic-memory-v1.md)记录了单候选离线对照。与余弦相似度相比，意图门槛少了 11 次误供，也少选了 2 个正例。
- [Agent 经验上下文编译](agent-context.md)说明如何在真实 DSH 请求中启用带来源和字节预算的经验参考，并复现同预算对照。

源码中的补丁搜索实验分别记录了[合成回归题](evaluation/repair-search.md)和[公开 Python 题](evaluation/public-repair.md)的结果。两次实验使用同一个编辑器，模型辅助搜索在前者多通过 12 题，在后者少通过 5 题。

真实经验对照研究中[三组均通过 10/12，42 次实际请求，未观察到通过率提升](evaluation/benefit-live-20261109.md)。源码工作台的“效果对照”可只读导入本机报告，使用和边界见[研究报告阅读指南](evaluation/study-report-view.md)。

最新工程性能：[运行检查P50减少48.7%及逐次测量](evaluation/runtime-freeze-performance.md)。这是单机公开Node闭包的检查性能，不是模型速度或经验收益；结果页已能解释各阶段耗时。

第一次使用建议按“看视频 → 运行同款案例 → 只读配置 → 授权学习 → 核对结果”阅读。示例验证修复来源，自动学习验证运行路径，收益评价验证后续任务，三者不能互相替代。

| 你要做什么 | 入口 |
|---|---|
| 先了解实际体验 | [2 分钟视频与验收](demos/first-task.md) |
| 亲自运行视频中的工程，不花模型费用 | [客户表单完整示例](../examples/customer-form/README.md) |
| 第一次配置，知道每一步怎样算通过 | [快速开始](getting-started/quickstart.md) |
| 安装、开启自动学习、配置授权 | [安装与首次使用](installation.md) |
| 判断宿主是否兼容 | [当前精确版本矩阵](dsh-version-matrix.md) |
| 网页打不开、仓库不匹配、没有经验 | [常见问题](faq.md) |
| 了解保留什么、怎样安全升级与恢复 | [数据运维](maintenance.md) |
| 理解证据边界和后续收益 | [产品需求](product.md)、[真实模型小规模试验](evaluation/real-model-pilot.md)、[早期评价](development/T008c-acceptance.md) |
| 复查检索改进数字与选择原因 | [冻结检索评测、逐条解释与性能报告](evaluation/retrieval-v2.md) |
| 查看实际选择原因与完整链路耗时 | [工作台选择依据、缓存失效与三组测量](evaluation/live-retrieval.md) |
| 搜索一次参考运行，直接查看结论与候选 | [检查器截图、交互对照与零费用演示](evaluation/reference-inspector.md) |
| 比较跨语言关键词、向量与混合检索 | [120条合成评测、错误与可重放向量](evaluation/retrieval-v3.md) |
| 了解哪些经验应拒选及其代价 | [有依据的条件、三态判断与96条对照](evaluation/applicability-v1.md) |
| 不手写事实JSON，核对工程条件与当前目标 | [真实文件检查页、五臂对照与漏选代价](evaluation/project-facts-v1.md) |
| 从工作台检查文件、预览并提交当前任务（源码） | [输入流程、零费用宿主演练、条件与恢复边界](evaluation/owner-intake-v1.md) |
| 复查下一轮真实效果试验准备 | [6项新题、独立验收控制与实际经验输入预检](evaluation/benefit-preparation-v1.md) |
| 了解怎样独立验收、限制返工和处理未知结果 | [有界Agent修复控制器（当前为脚本演练）](evaluation/bounded-repair-controller.md) |
| 核对未来真实研究怎样占额和停止 | [单次研究费用保护（离线验证，未获得新预算）](evaluation/study-cost-guard.md) |
| 核对官方SDK实际请求、取消和费用保护接线 | [同一控制器的本机线路与历史依赖回归](evaluation/official-sdk-wire.md) |
| 审查真实研究计划、授权边界和受限验收 | [冻结计划、一次授权与零费用完整模拟（源码）](evaluation/authorized-benefit-study.md) |
| 参与试用或报告问题 | [外部试用](community/pilot.md)、[问题表单](https://github.com/wang1299/dsh-reforge/issues/new/choose)、[安全报告](../SECURITY.md) |
| 从一个小贡献开始 | [贡献指南](../CONTRIBUTING.md)、[新人任务](community/newcomers.md) |

开发者：[架构](architecture.md) · [设计决定](decisions) · [八项准备清单](tasks/T046-public-readiness.md) · [当前开发状态](development/status.md) · [历史路线](roadmap.md) · [更新记录](../CHANGELOG.md)。历史任务报告保留当时版本，不作为当前安装说明。

本轮实际结果：[真实自动闭环、三组全部指标与费用](evaluation/t049-20261104/README.md)。自动路径通过；对照中两检索均拒选，未测到使用经验的效果。
