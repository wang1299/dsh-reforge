# 库存扣减失败后的经验查询

这个源码案例在独立的临时仓库里加载 DSH-Reforge 插件，通过 DSH AgentLoop 发起一轮普通用户对话。提示只说结账时偶尔出现库存异常。此前修过的账本问题留有一条经过 pytest 验证的经验：提交失败后应当恢复原值。库中只有这一条经验，适合验证来源核验和交付；多候选的排序效果见[单独的检索对照](../../docs/evaluation/candidate-memory-v1.md)。

## 运行

从仓库根目录运行。需要 Node.js 24.19.0、Git 和装有 pytest 9.1.1 的 Python 3.10。若 `python` 指向其他版本，在当前终端先把 `EVOLVE_PYTHON` 设为目标 Python 可执行文件的绝对路径。演示全程使用脚本模型，无需模型服务账号或 Key。

```powershell
npm ci --ignore-scripts
npm run example:post-failure
```

默认走本地 BM25 检索。要用已安装的本地 ONNX 模型，在当前终端另设 `REFORGE_EXAMPLE_MODEL_DIR`（含 `dense`、`cross` 的模型目录）和 `REFORGE_EXAMPLE_MODEL_PYTHON`（推理环境的 Python 可执行文件），再运行相同命令。报告里的 `route` 给出本次实际使用的路径，`fallbackReason` 给出技术回退原因。

Windows 源码验收分别走通了 `bm25` 和 `neural`。两次运行均从独立测试观察到同一条失败用例，在下次模型请求收到来源经验。修补后，失败用例和三条回归均通过。

## 对话里发生了什么

1. DSH 把普通用户请求交给脚本模型。模型调用 `evolve_begin_task`；插件登记任务，暂缓提供经验。
2. 模型调用无参数的 `evolve_search_experience`。插件运行所有者配置的独立测试，观察到 `test_failed_persistence_restores_remaining` 失败。这个测试模拟持久化抛出异常，预期库存仍为 9，故障代码留下了 6。
3. 插件按任务和真实失败症状选择经验。脚本模型在下一次请求的原生工具回执里核对策略、经验版本与来源验证 ID，随后调用示例的固定编辑工具恢复失败前的库存，并继续把异常抛给调用方。
4. 独立验收再次运行。报告中的 `passedAcceptance` 应为 1，`passedRegressions` 应为 3，分别覆盖持久化失败恢复、成功扣减、库存不足、数量无效。验收通过后模型关闭修复任务。

每次运行都会在 `.probe-work/post-failure/run-*` 创建合成仓库、SQLite 数据库和测试工件。终端打印 `report.json` 的绝对路径。流程验证了原生工具交互、经验送达和这个案例的修复结果；模型调用顺序与补丁由脚本给定。两种 `fixture_*` 工具仅为本例提供固定库存编辑和验收，实际对话沿用开发环境原有的编辑和测试工具。
