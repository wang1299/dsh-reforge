# 公开 Python 题上的补丁搜索

同一个 Qwen2.5-Coder-3B-Instruct，每题最多两次提议。在 20 道公开题上，直接生成通过 **14/20**，先选结构化候选、候选耗尽再生成通过 **9/20**。通过率从 70% 降到 45%。先前在[合成回归题](repair-search.md)观察到的提升没有迁移过来。

[逐题结果](public-repair-results.json) · [实验设计](../decisions/079-public-repair-pilot.md) · [题集准备](../../scripts/public-repair-data.py) · [运行器](../../scripts/public-repair.ts) · [候选普查](../../scripts/public-repair-coverage.ts)

## 两次机会花在哪里了

| 策略 | QuixBugs | HumanEvalFix | 通过前两项检查 | 最终通过 | 模型调用 | 输入 / 输出 token | 执行补丁 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 直接生成，失败可重试 | 6/10 | 8/10 | 15 | 14 | 26 | 7,157 / 2,051 | 22 |
| 固定顺序尝试候选 | 0/10 | 0/10 | 0 | 0 | 0 | 0 / 0 | 21 |
| 模型选择，耗尽后生成 | 2/10 | 7/10 | 9 | 9 | 25 | 10,974 / 781 | 31 |

**候选是否足够好。** 11 道题产生 28 个编辑，包含 11 次循环去重、11 次跳过空值、5 次交换相邻语句、1 次跳过已见键。搜索结束后，逐题核对原候选摘要并枚举所有候选，**0/28** 个通过全套检查，连同一题上的第三、第四候选也没有命中。仅重排这些候选无法修好其中任何一题。这个结论限于此次冻结的编辑器和题集。

**回退有没有机会。** 有 10 道题提供了至少两个候选，模型引导组在这些题上用完了两次机会，全部失败。其中直接生成成功的 5 道是 QuixBugs 的 `pascal`、`next_permutation`、`is_valid_parenthesization`、`shunting_yard` 和 HumanEvalFix 的 110。以 `pascal` 为例，模型先后试了循环去重和跳过空值，两次都失败，直接生成首轮通过。仅有一个候选的 `find_first_in_sorted` 在候选失败后靠生成通过。两种模型策略共同通过 9 道、共同失败 6 道，没有只靠模型选候选而新增的通过。

**为何复核要分开。** `max_sublist_sum` 的生成补丁通过前两项，完整复核时还有 1 项失败，计入失败。全部 20 题包含 138 个去重输入，40 个可用于搜索，其余 98 个只用于选定后的复核。未选定补丁的题记为失败。表中执行补丁数不含原始复现、重复提议、选定后复核与候选普查。

**如何算调用。** 按单独部署每种策略计算，模型引导组含 14 次选择与 11 次生成，仅少 1 次调用。它少输出了 1,270 个 token，多输入了 3,817 个 token。9 道无候选的题按预先约定复用同题直接生成结果，其中 8 道通过。实际执行共 41 次本地推理，包含直接生成的 26 次和引导组独有的 15 次。固定组在没有候选时放弃。这两组共用部分结果，不能当作独立重复实验。本次没有计量各策略的独立耗时或人民币费用。

## 题目怎么选

| 数据集 | Python 总数 | 合格 | 按摘要排序取前 | 排除原因及数量 |
| --- | ---: | ---: | ---: | --- |
| [QuixBugs](https://github.com/jkoppel/QuixBugs/tree/4257f44b0ff1181dedaedee6a447e133219fcebf) | 40 | 15 | 10 | 无 JSON 用例 9、受限语法 9、特殊比较 3、参考未全过 2、依赖 1、签名 1 |
| [BigCode HumanEvalPack](https://huggingface.co/datasets/bigcode/humanevalpack/tree/9a41762f73a8cb23bb5811b73d5aab164efcf378) 的 HumanEvalFix | 164 | 80 | 10 | 测试结构 49、受限语法 23、非常量断言 7、用例规模 3、非单函数 1、参考未全过 1 |

1. 按固定提交和文件 SHA-256 读取原始数据。QuixBugs 使用 JSON 期望值与直接相等比较，HumanEvalFix 使用 Python 的 `buggy_solution` 与 `test` 中的直接相等断言。只提取常量参数和期望值，不执行下载的测试脚本。移除类型标注、注释和文档字符串。错误实现须可复现，参考实现须通过全部去重输入，每题至少 3 个不同输入。
2. 各数据集独立按 `SHA256("reforge-public-v1:" + id)` 升序选前 10 道合格题。筛选不依赖模型结果或是否存在结构化候选。重新准备题集时须得到相同的文件摘要。排除数按第一次失败的条件统计。
3. 每次搜索先复现错误。检查器拿到首个失败输入和首个通过输入，如无通过则取第二个失败输入。模型看到原题说明、错误函数、候选和有限的失败反馈，拿不到参考函数、测试脚本或复核结果。原题说明可自带示例，无法排除与复核用例重合或模型见过公开题。
4. [LibCST 编辑器](../../scripts/repair-edits.py)仅看源码。多个候选时模型比较选项字母的下一 token 分数，单候选直接尝试。直接生成组调用相同的生成分支。两次提议的上限包括重复提交。首个在线通过的补丁锁定后在新进程重跑该题全部去重输入。复核失败不补选。
5. [受限进程](../../scripts/public-repair-worker.py)限制单函数签名、AST 节点、内置函数和方法，使用操作系统资源上限，每次函数调用最多 250,000 条 Python 操作码。该工具仅供固定的公开题实验，不适用于任意不受信任的项目。与合成题的执行器、断言和题目分布均有差异。各组只在同一次实验内做配对比较。

这里测量了有限样本的补丁搜索，不代表两个榜单的完整成绩、任意仓库修复率或记忆检索的收益。下一轮可先在开发集检验“为自由生成保留一次机会”，再用独立冻结的新题集检验。此次没有根据错题修改编辑规则或换题重算。

## 复跑

使用 Node.js 24、CPython 3.10、[本地 ML 环境](repair-learning-loop.md)和支持 BF16 的 CUDA 设备。实测 Qwen2.5-Coder-3B-Instruct 本地快照 `488639f1ff808d1d3d0ba301aef8c11461451ec5`，NF4 量化，贪心解码，每次生成最多 192 个 token。权重目录内容、编辑器和题集均校验摘要。示例中替换两个本机路径。

```powershell
npm ci --ignore-scripts
$env:EVOLVE_PYTHON = (py -3.10 -c "import sys;print(sys.executable)")
$env:REFORGE_ML_PYTHON = 'C:\ml\venv\Scripts\python.exe'
$env:REFORGE_MODEL = 'C:\ml\Qwen2.5-Coder-3B-Instruct'
Remove-Item Env:REFORGE_ADAPTER -ErrorAction SilentlyContinue
& $env:REFORGE_ML_PYTHON -I -m pip install pyarrow==25.0.0
& $env:EVOLVE_PYTHON -I -m pip install --only-binary=:all: --target .probe-work/repair-cst-v1 -r compat/repair-search/requirements.txt
& $env:REFORGE_ML_PYTHON -I -B -X utf8 scripts/public-repair-data.py --download
npm run repair:public
npm run repair:coverage
```

首次准备依赖和公开数据需联网。去掉 `--download` 可从已核验的本地文件重建题集。推理使用本机权重，不需要模型 API Key。每次运行在 `.probe-work/public-repair` 创建独立目录。先读取 `run-*/report.json`，再按题号和候选摘要对照 `coverage-*/coverage.json`。运行目录包含公开题代码和本地补丁，请保留在本机。提交的逐题统计只保留标识、摘要、状态、动作与计数。

## English

On two fixed ten-task Python subsets, direct generation passed 14/20, fixed structural search 0/20 and guided selection with fallback 9/20. None of the 28 structural candidates passed the full literal checks. On all five regressions the two proposal slots were consumed before generation could run. Nine empty menus reused the direct arm, so 26 and 25 logical requests required 41 physical local model calls. These are paired pilot results under a restricted evaluator. They cannot establish full benchmark performance, training-data novelty or the value of memory retrieval.
