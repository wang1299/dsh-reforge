# Agent 遇到两条相反的修复经验时怎么办？

同样是“修复整数配置项”，有的字段允许显式传入 `None`，有的字段必须抛出 `ValueError`。两份代码都能通过各自来源项目的测试。要给下一项任务提供建议，还需要知道新字段允许哪一种行为。

## 运行案例

从这个功能分支的源码运行。使用 Node 24.19.0 和安装了 pytest 9.1.1 的 Python 3.10。可将 `EVOLVE_PYTHON` 指向这个 Python。每次新建研究库会在忽略目录里准备固定摘要的 pytest wheels。运行命令后，终端的 `root` 指向本次合成项目、SQLite、条件验证记录和报告。

```powershell
npm ci --ignore-scripts
npm run agent:contrastive -- contracts
```

**体验澄清。** 按候选检索文档准备本地 dense 和 Cross-Encoder 权重。把下方的 `run-XXXXXX` 换成上一步输出目录的末级名称。工具会重新打开已经验证过的经验库，重新核对策略与条件证明，再针对显式空值提问。输入 `yes` 表示允许，`no` 表示拒绝，`unknown` 会保留不确定状态。[本地检索环境](candidate-memory-v1.md)

```powershell
npm run agent:contrastive -- clarify run-XXXXXX
```

**运行真实模型对照。** 另备一个安装了 PyTorch 与 Transformers 的 Python 环境，将 `REFORGE_LOCAL_MODEL_PYTHON` 指向该解释器。准备脚本从 Qwen 官方下载约 1 GB 权重，核对权重、分词器与配置的 SHA-256。推理使用本机 CUDA 或 CPU。所有实验输入都是仓库中的合成任务。[模型与许可证](https://huggingface.co/Qwen/Qwen2.5-Coder-0.5B-Instruct)

```powershell
python -I -B scripts/contrastive-model-files.py
npm run agent:contrastive -- model
```

## 经验何时获得新版本

1. 先在两个合成来源中独立复现缺陷，确认修复和回归测试通过，保留来源证据。
2. 对每条源策略运行一组成功与失败案例。发现阶段让“允许为空”和“字段必填”恰好相关，两个假设都能解释观察。模型模式让 Qwen 从可解释的单条件假设中提出首选。基础模式使用枚举顺序。
3. 在新输入上做完整的 2×2 对照。只改变“必填”时，已有字段上的空值行为应保持一致。只改变“允许为空”时，行为测试必须翻转。每个格子还独立检查整数和零。唯一通过的假设可进入新版本，首选假设如果被反例推翻则保留该结果。经验经过来源复验，其条件绑定到精确版本并保存到已有 owner-rule 存储。
4. 将同一整数配置场景中新任务的目标字段映射到该条件。两条策略同时达到相关性门槛且要求相反时，返回具体的业务问题。只有当前任务的宿主 schema 或交互案例中的本人回答可以解决它。经验或证明变化会阻止旧回答继续使用。

## 如何解读结果

四个冻结的目标任务各运行三次，分别使用无记忆、开场一次检索和执行中可选检索。每个任务使用全新的工作区。原生 DSH 工具负责计划、读取、修补和测试。模型读取源函数、失败测试名称和已经返回的参考，选择是否检索、是否请求澄清、采用哪一种编辑或停止。每次决策在等价的有限动作集合上做单 token 受限解码。编辑由宿主从三个公开模板展开，计划骨架固定。基准中的澄清由该任务绑定的合成 schema 回答。

各组均限制为最多 8 次模型决策、12 次工具动作、每次 1,024 个输入 token，固定在相同模型、编辑集合和独立 pytest 上。三组比较的是**能否选对已有编辑**。报告列出通过任务数、每次搜索阶段、最终未提供经验的检索次数和平均修补次数。一次提供经验的检索是否对通过有因果贡献，需要额外实验证据。

协议、任务与源码见 [ADR071](../decisions/071-contrastive-memory.md)、[冻结任务](../../scripts/contrastive-fixtures.ts) 和 [原生工具实验](../../scripts/contrastive-agent.ts)。
