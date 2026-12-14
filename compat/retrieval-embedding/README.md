# Optional local multilingual retrieval

## 普通 DSH 对话里的本地重排

在包含 ADR073 的源码或对应安装包中，启用 `activeLookup.mode = "after-failure"` 后可以另外配置本地重排。宿主先验证任务已经复现失败、经验来源和当前代码适用条件。评分器只接收这次查询及合格候选的标题和策略。多语言 MiniLM 在最多 12 条经验中召回前三条，Cross-Encoder 对这些候选逐一评分。两款模型均通过单线程 ONNX Runtime 在 CPU 上执行。这组量化权重适用于 x86-64 AVX2。

1. 在所有者控制的目录建立独立 Python 3.10 环境。从包或仓库根目录运行下列 Windows 命令，把 `$rankHome` 换成新建环境的目标路径。Windows 锁文件包含二进制 wheel 摘要。其他支持这些模型的系统可使用相邻的 `requirements.txt` 安装固定版本。

   ```powershell
   $rankHome = 'C:\DSH\reforge-ranker'
   py -3.10 -m venv (Join-Path $rankHome 'venv')
   $rankPython = Join-Path $rankHome 'venv\Scripts\python.exe'
   & $rankPython -m pip install --only-binary=:all: --require-hashes -r compat/retrieval-embedding/requirements-win-py310.lock
   ```

2. 从以下固定版本下载四个文件，按表中的相对路径保存到 `$rankHome\models`。两个 `onnx` 文件名相同，模型目录各自独立。全部文件合计约 263 MB，工作进程在推理前校验用于加载的实际字节。

   | 来源 | 上游文件 | 保存位置 |
   |---|---|---|
   | [MiniLM 固定版本](https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2/tree/e8f8c211226b894fcb81acc59f3b34ba3efd5f42) | `onnx/model_quint8_avx2.onnx`、`tokenizer.json` | `dense/onnx/model_quint8_avx2.onnx`、`dense/tokenizer.json` |
   | [Cross-Encoder 固定版本](https://huggingface.co/cross-encoder/mmarco-mMiniLMv2-L12-H384-v1/tree/1427fd652930e4ba29e8149678df786c240d8825) | `onnx/model_quint8_avx2.onnx`、`tokenizer.json` | `cross/model_quint8_avx2.onnx`、`cross/tokenizer.json` |

3. 在已配置仓库、独立验收和分享权限的插件配置中填写绝对路径。

   ```json
   {
     "activeLookup": {
       "mode": "after-failure",
       "ranker": {
         "python": "C:\\DSH\\reforge-ranker\\venv\\Scripts\\python.exe",
         "modelDir": "C:\\DSH\\reforge-ranker\\models",
         "timeoutMs": 15000
       }
     }
   }
   ```

在 `ranker` 对象里再加 `"recall": "hybrid"` 即可启用双路召回。复现失败后，宿主用相同查询和合格经验池取最多三条通过关键词门槛的 BM25 候选，MiniLM 取最多三条向量候选。两路按经验 ID 去重后，由同一个 Cross-Encoder 批量重排，最多六条。设置只影响复现后的查询。

在含 ADR077 的源码中，也可选 `"recall": "rrf"`。每路从 1 开始计名次，按候选 ID 累加 `1 / (60 + rank)`。总分相同按向量在前、关键词在后的首次出现顺序处理。仅融合前三条进入交叉编码器，宿主独立重算名单。重排分低于 −8 或前两名分差小于 2 时跳过。三种本地模式共用同一组权重。RRF 可以减少送去重排的数量，也可能截掉只在一路出现的正确经验。

每个 DSH 进程最多同时运行一次本地推理，工作进程通过标准输入读取查询并在结束时退出。推理阶段只使用本地权重。模型缺失、校验失败、输入超限、工作进程忙或超时，宿主回退到 BM25。交叉评分低于 −8 或第一名与第二名分差不足 2 时，系统保留语义拒选结果。这两个阈值来自固定开发集。

## Offline synthetic benchmark

The following benchmark uses a frozen synthetic corpus. It does not open a Store, read private experience, train a model, contact a model API, or change SQLite/budgets/grants. Source verification and downstream task benefit are separate claims. Design and preregistered calibration: [ADR050](../../docs/decisions/050-offline-multilingual-hybrid.md).

## Recompute scoring without a model

Node 24 and the repository's existing npm dependencies suffice. Published vectors contain only the frozen, author-written public synthetic queries/reminders. CI replays cosine, BM25, fusion, calibration and every selection from these vectors; it does not download weights or independently reproduce neural inference.

```powershell
npm ci --ignore-scripts
npm run retrieval:hybrid -- development
npm run retrieval:hybrid -- holdout
```

Results go to `.probe-work/t056/development.json` and `holdout.json`. Holdout requires a clean working tree and source digests matching the frozen calibration. Timing is machine-dependent; quality rows and aggregate metrics are deterministic. Recall@3/MRR describe the complete eligible ranking **before** abstention, including zero-score ID ties; positiveRecall counts correct offers **after** the score/margin gates. Dense timing also includes an unused BM25 pass for diagnostics, so it is not optimized standalone vector latency. The 120-query corpus has already been inspected by its author and will be spent as a holdout after the first evaluation. Do not retune against it and claim a new blind result.

## Independently reproduce local inference (optional Windows Python 3.10)

The original author's [Apache-2.0 multilingual MiniLM model](https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2) is pinned to a revision and verified artifact digests in `model.json`. Model downloads total about 128 MB and stay in ignored `.probe-work/t056-model`. The complete Windows/Python 3.10 wheel lock includes resolved transitive dependencies; no ML dependency is added to npm or the plugin runtime.

```powershell
python -m pip install --only-binary=:all: --require-hashes --target .probe-work/t056-python-packages -r compat/retrieval-embedding/requirements-win-py310.lock
python scripts/retrieval-embedding.py prepare
python scripts/retrieval-embedding.py export-development
```

`prepare` is the only model-download action. `export-*` verifies all local artifacts before loading ONNX, accepts only the fixed synthetic corpus, rejects over-128-token inputs, and performs attention-mask mean pooling plus L2 normalization. It records the CPU engine, exact top-level runtime versions, 7-decimal precision, text count, forward passes and elapsed inference time. Quantized outputs can vary slightly across hardware/runtime implementations; published vectors are the exact scoring-replay input, not a promise of byte-identical inference on every CPU. Zero paid HTTP calls does not mean zero local model computation.

For the original experiment, export and calibrate **development only**, then commit method, development vectors and `calibration.json` before `export-holdout`. `npm run retrieval:hybrid -- calibrate` writes a proposed calibration to ignored `.probe-work`; it cannot replace the frozen one automatically. It retains all 24 dense and 72 hybrid grid results. If either arm has no admissible configuration, the artifact records `no_admissible_config` with nullable config; the command exits 2 **after saving both grids** and evaluation must stop before holdout. Do not copy a regenerated calibration over the public experiment or overwrite first-run reports. A later method needs a new task-family holdout.

Vector cache entries bind model-manifest digest (revision/weights/tokenizer/pooling), corpus digest, dimension, namespace, ID, revision and exact text digest. Missing or incompatible vectors fail explicitly. Eligibility exclusions apply before both BM25 IDF and cosine ranking; this synthetic eligibility declaration does not prove actual source validity.
