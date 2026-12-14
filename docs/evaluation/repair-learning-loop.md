# 修复 Agent 的失败恢复、经验审核和本地训练

这组源码实验研究三个问题。复现失败之后，怎样调整下一步？任务中断后，哪些动作可以安全跳过？只学习验收通过的补丁，能否修好其他类型的缺陷？

[运行入口](../../scripts/repair-trajectories.ts) · [100 道合成题](../../scripts/repair-corpus.ts) · [协作调度](../../scripts/repair-team.ts) · [设计约束](../decisions/077-repair-learning-loop.md)

## 使用范围

| 入口 | 行为 | 使用条件 |
| --- | --- | --- |
| 普通 DSH 对话 | 复现后按 BM25 与向量名次做 RRF 融合，再用 Cross-Encoder 重排 | 含 ADR077 的源码、显式授权和[本地评分器](../../compat/retrieval-embedding/README.md) |
| 受限修复工具 | 校验补丁、区分失败类型、限制重试、拦截已经失败的相同补丁 | `RepairAgent` 第六个参数设为 `true`，源码演示已启用 |
| 经验审核 | `EvolveService.reviewExperienceCoverage(id, revision, judge)` 给出可复核建议 | 显式调用、执行信任、允许分享、来源及范围检查通过，由调用者提供审核函数 |
| 本地研究 | 合成题、失败回归、模型训练、多角色调度和断点恢复 | 仅源码命令。普通 DSH 会话不会运行训练或自动派发任务 |

公开的 alpha.3 安装包尚未包含本页功能。本页实验独立于[原六题 DSH 对照](repair-oracle.md)，题目、量化和调用协议都不同，不能拼接成功率。

## 数据与验收

每类 10 题，每题包含一份错误实现、一份人工参考实现和两项独立 pytest 检查。训练集为边界、默认值、校验、映射、序列、聚合共 60 题。开发集为缓存和异常处理共 20 题。留出集为操作顺序和幂等性共 20 题。按类别划分，未打乱后随机拆分。它们是单函数小题，未覆盖真实多文件仓库的任务分布。

运行资格检查时，先复现原始失败，再要求参考实现通过两项测试。每个检查在独立的临时工程执行，沿用脚本的 Python AST 白名单、运行资源限制和固定测试标识。模型生成补丁时只接收任务描述、原函数和有界反馈。参考实现和测试源码不进入生成提示。测试通过仅表示满足这两项断言。

1. `control` 与 `evaluate` 都允许每题最多两次生成，首次请求相同。基线只提示未通过或代码无效。
2. `evaluate` 对语法准入失败返回规则和允许的 Python 子集，对行为失败返回未通过的检查名、前一次提议及重新分析指引。相同代码会计入生成成本，但不重复执行。结果未知时停止。
3. `distill` 只处理训练类题目，独立测试通过后保留对应的提示和最终补丁回复。可用不同的本地教师。当前监督信号限于补丁生成，未训练工具路由或隐藏推理过程。
4. 使用 TRL 的 SFTTrainer、PEFT 和 bitsandbytes。4-bit NF4、二次量化、LoRA 秩 8、缩放参数 16、目标层为 `q_proj` 和 `v_proj`。提示前缀标签为 −100，逐条核对整理器输出，仅对助手回复和结束符计算损失。训练结束保存适配器，基础权重保持不变。[PEFT 量化说明](https://huggingface.co/docs/peft/en/developer_guides/quantization) · [TRL 训练说明](https://huggingface.co/docs/trl/en/sft_trainer)

## 复跑

从本仓库根目录执行。准备 Node.js 24、Python 3.10 和独立的本地 ML Python 环境。基础模型需为兼容聊天模板的本地 safetensors 目录，实际使用 Qwen2.5-Coder-3B-Instruct。训练需要支持 4-bit 的 CUDA 环境。推理在没有 CUDA 时使用 CPU FP32，不能与此处 GPU 结果直接比较。

实测 ML 环境为 PyTorch 2.13.0+cu126、Transformers 5.14.1、bitsandbytes 0.51.0、PEFT 0.21.3、TRL 1.14.2、datasets 5.0.0、accelerate 1.14.0。将这些依赖装在独立环境中。模型与适配器从本机加载，未启用远程模型代码。pytest 运行库默认按仓库内锁定的 wheel 地址及摘要准备，初次运行可能需要联网。已有相同依赖的本地实验可通过 `REFORGE_VENDOR` 指定本仓库 `.probe-work` 下的已核验目录。

```powershell
npm ci --ignore-scripts
$env:EVOLVE_PYTHON = (py -3.10 -c "import sys;print(sys.executable)")
$env:REFORGE_ML_PYTHON = 'C:\ml\venv\Scripts\python.exe'
$env:REFORGE_MODEL = 'C:\ml\Qwen2.5-Coder-3B-Instruct'
Remove-Item Env:REFORGE_ADAPTER -ErrorAction SilentlyContinue
Remove-Item Env:REFORGE_TEACHER -ErrorAction SilentlyContinue
npm run repair:qualify
npm run repair:learn -- distill 2 8
npm run repair:learn -- control 10
npm run repair:learn -- evaluate 10
$env:REFORGE_ADAPTER = (Resolve-Path '.probe-work\repair-benchmark\run-XXXXXX\adapter').Path
npm run repair:learn -- evaluate 10
```

将示例路径换成本机目录，`run-XXXXXX` 使用 distill 输出的运行目录名。第一个数字是每类选前几题，取 1 到 10。训练的第二个数字为步数，取 1 到 512。需要外部教师时先设置 `REFORGE_TEACHER` 指向另一个本地模型。每次运行创建新目录，不会续跑未知动作。

- `report.json` 包含题号、合约摘要、尝试状态、补丁摘要、失败检查名和输入输出 token。首轮通过率以全部任务为分母，恢复率以首轮失败任务为分母，重复率以重试过的任务为分母。分母为零时返回 null。
- `badcases.json` 按题号、合约、补丁摘要和失败类别去重，标记后续是否恢复。执行 `npm run repair:learn -- regress run-XXXXXX` 可用当次配置单独复测该留出报告中最终未解决的题。回归输出单独标识，不用于训练或声称新的独立评测。
- `npm run repair:compare -- run-AAAAAA run-BBBBBB` 比较两个完整留出报告。逐题核对底座、题号顺序和合约，重新计算通过、退步、调用次数和 token，不读取报告中的代码来执行。新报告要求模型架构、设备、量化格式和计算精度相同。只要一侧缺失运行信息就无法与新报告配对，两侧都缺失的旧报告标为 `legacy-unverified`。
- 运行目录含合成工程、生成的代码、训练行和权重，全部保留在 Git 忽略目录下。不要提交这些目录。普通用户的经验库、预算、授权和会话不参与本实验。

## 多角色协作与中断恢复

```powershell
Remove-Item Env:REFORGE_ADAPTER -ErrorAction SilentlyContinue
npm run repair:team
npm run repair:team -- run-XXXXXX
```

协调器并发派发两个独立的开发集缓存问题。各角色共享同一模型进程，推理串行，输入按角色独立生成。规划角色在故障复现后选择直接修补或调用检索。实验检索限定一条预先批准的合成规则，使用 BM25。编辑角色提交代码。审核角色在新目录重跑验收，模型的口头确认不能改变任务状态。这里的两题只演示编排。双路融合由普通 DSH 的配置单独开启。

审核角色还用本地模型比较两条已分别验证的历史规则。Pending Window 按会话、范围和来源收集提议、纠正及验证信号，保留最多 32 个事件，超过四轮间隔的证据会过期。明确否决会撤销资格。覆盖审核可建议 SKIP、MERGE、CREATE 或 CONFLICT。相反条件、多个合并目标、审核中途撤销都有独立保护。合并建议保留双方来源，所有建议等待所有者复核，没有自动改写经验库。

SQLite 任务表在执行前绑定请求摘要和角色，生成唯一领取凭据。完整合成产物留在本地，后续上下文只保留目标、当前技能和工具、最近的去重信号与历史计数，默认不超过 4096 字节。这个上限仅约束投影字段。模型请求另有输入和输出上限。重启时只复用已确认、内容摘要一致的回执。已领取却未确认的动作会阻断该阶段，保留其他已验收任务。宿主必须核验外部证据后才能通过 `RepairMailbox.reconcile` 对账，无法确认时保持暂停。该机制没有提供跨系统的恰好一次执行保证。
