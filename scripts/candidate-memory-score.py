"""CPU-only inference. live-rank reads an owner-configured model directory and one stdin request."""
import hashlib
import importlib.metadata
import json
import math
from pathlib import Path
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
WORK = ROOT / ".probe-work"
CORPUS = ROOT / "test/fixtures/candidate-memory-v1.json"
CROSS_REV = "1427fd652930e4ba29e8149678df786c240d8825"
CROSS_FILES = {
    "model_quint8_avx2.onnx": (118620016, "6c2513767fb63d008a4377bef7a7a3555433d9436342bb53e35a3a72ffc52d4b"),
    "tokenizer.json": (17082660, "62c24cdc13d4c9952d63718d6c9fa4c287974249e16b7ade6d5a85e7bbb75626"),
}


def checked(path, size, expected):
    with path.open("rb") as stream:
        data = stream.read(size + 1)
    if len(data) != size or hashlib.sha256(data).hexdigest() != expected:
        raise ValueError("Unexpected model artifact")
    return data


class Model:
    def __init__(self, model, tokenizer, pad):
        from tokenizers import Tokenizer
        import onnxruntime as ort
        self.tokenizer = Tokenizer.from_buffer(tokenizer)
        self.tokenizer.no_truncation()
        self.tokenizer.enable_padding(pad_id=self.tokenizer.token_to_id(pad), pad_token=pad)
        options = ort.SessionOptions()
        options.intra_op_num_threads = options.inter_op_num_threads = 1
        ort.disable_telemetry_events()
        self.session = ort.InferenceSession(model, sess_options=options, providers=["CPUExecutionProvider"])

    def predict(self, texts, max_tokens=128):
        import numpy as np
        batch = self.tokenizer.encode_batch(texts)
        if max(len(item.ids) for item in batch) > max_tokens:
            raise ValueError("Over-length input")
        fields = {"input_ids": "ids", "attention_mask": "attention_mask", "token_type_ids": "type_ids"}
        feed = {entry.name: np.array([getattr(item, fields[entry.name]) for item in batch], dtype=np.int64)
                for entry in self.session.get_inputs()}
        output = self.session.run(None, feed)[0]
        if output.shape[0] != len(batch) or not np.isfinite(output).all():
            raise ValueError("Invalid inference output")
        return output, feed["attention_mask"]


class Ranker:
    def __init__(self, dense_dir, cross_dir):
        for name, version in {"onnxruntime": "1.23.2", "tokenizers": "0.23.3", "numpy": "2.2.6"}.items():
            if importlib.metadata.version(name) != version:
                raise ValueError("Unexpected optional runtime")
        dense = json.loads((ROOT / "compat/retrieval-embedding/model.json").read_text())
        self.dense = Model(*[checked(dense_dir / f["path"], f["bytes"], f["sha256"]) for f in dense["files"][:2]], "<pad>")
        self.cross = Model(*[checked(cross_dir / name, size, sha) for name, (size, sha) in CROSS_FILES.items()], "<pad>")

    def embed(self, texts, max_tokens=128):
        import numpy as np
        hidden, mask = self.dense.predict(texts, max_tokens)
        if hidden.ndim != 3 or hidden.shape[-1] != 384:
            raise ValueError("Invalid dense output")
        weights = mask[..., None].astype(np.float32)
        vec = (hidden * weights).sum(axis=1) / weights.sum(axis=1)
        return vec / np.linalg.norm(vec, axis=1, keepdims=True)

    def rank(self, query, docs, vectors, lexical_ids=None, fuse=False):
        start = time.perf_counter()
        max_tokens = 128 if lexical_ids is None else 256
        similarities = vectors @ self.embed([query], max_tokens)[0]
        dense_order = sorted(range(len(docs)), key=lambda i: (-float(similarities[i]), docs[i]["id"]))[:3]
        order = dense_order
        if lexical_ids is not None:
            by_id = {doc["id"]: i for i, doc in enumerate(docs)}
            lexical_order = [by_id[id_] for id_ in lexical_ids]
            order = list(dict.fromkeys(dense_order + lexical_order))
            if fuse:
                scores = dict.fromkeys(order, 0.0)
                for ranking in (dense_order, lexical_order):
                    for rank, index in enumerate(ranking, start=1):
                        scores[index] += 1 / (60 + rank)
                order = sorted(order, key=lambda i: -scores[i])[:3]
        middle = time.perf_counter()
        logits, _ = self.cross.predict([(query, docs[i]["text"]) for i in order], max_tokens)
        end = time.perf_counter()
        if logits.shape != (len(order), 1):
            raise ValueError("Expected one relevance logit per pair")
        rows = [{"id": docs[i]["id"], "dense": round(float(similarities[i]), 7), "cross": round(float(logits[j, 0]), 7)}
                for j, i in enumerate(order)]
        if not all(math.isfinite(r[k]) for r in rows for k in ("dense", "cross")):
            raise ValueError("Invalid scores")
        result = {"rows": rows, "denseMs": round(1000 * (middle-start), 3), "rerankMs": round(1000 * (end-middle), 3)}
        if lexical_ids is not None:
            result["denseIds"] = [docs[i]["id"] for i in dense_order]
        return result


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "live-rank" and Path(sys.argv[2]).is_absolute():
        assets = Path(sys.argv[2])
        dense_dir, cross_dir = assets / "dense", assets / "cross"
    elif sys.argv[1:] in (["rank"], ["export"]):
        sys.path.insert(0, str(WORK / "t056-python-packages"))
        dense_dir, cross_dir = WORK / "t056-model", WORK / "candidate-cross"
    else:
        raise SystemExit("Usage: candidate-memory-score.py export | rank | live-rank MODEL_DIRECTORY")
    if sys.argv[1] in ("rank", "live-rank"):
        raw = sys.stdin.buffer.read(16385)
        if len(raw) > 16384:
            raise ValueError("Input too large")
        request = json.loads(raw)
        docs, query = request["candidates"], request["query"]
        if not isinstance(query, str) or not 0 < len(query) <= 1000 or not isinstance(docs, list) or not 1 <= len(docs) <= 12:
            raise ValueError("Invalid ranking request")
        if any(not isinstance(d, dict) or set(d) != {"id", "text"} or not isinstance(d["id"], str)
               or not 0 < len(d["id"]) <= 96 or not isinstance(d["text"], str) or not d["text"].strip() for d in docs):
            raise ValueError("Invalid ranking documents")
        if len({d["id"] for d in docs}) != len(docs):
            raise ValueError("Duplicate ranking documents")
        lexical_ids = None
        if "lexicalIds" in request:
            lexical_ids = request["lexicalIds"]
            if sys.argv[1] != "live-rank" or not isinstance(lexical_ids, list) or len(lexical_ids) > 3 \
                    or not all(isinstance(id_, str) for id_ in lexical_ids) \
                    or len(set(lexical_ids)) != len(lexical_ids) or not set(lexical_ids) <= {d["id"] for d in docs}:
                raise ValueError("Invalid lexical shortlist")
        model = Ranker(dense_dir, cross_dir)
        max_tokens = 128 if lexical_ids is None else 256
        fuse = request.get("fusion") == "rrf"
        if "fusion" in request and (not fuse or lexical_ids is None):
            raise ValueError("Invalid fusion request")
        result = model.rank(query, docs, model.embed([d["text"] for d in docs], max_tokens), lexical_ids, fuse)
        print(json.dumps(result))
        return
    model = Ranker(dense_dir, cross_dir)
    raw = CORPUS.read_text(encoding="utf-8")
    families = json.loads(raw)
    results = {}
    for split in ("dev", "test"):
        items = [f for f in families if f["split"] == split]
        docs = [{"id": f["id"]+"-"+str(i), "text": text} for f in items for i, text in enumerate(f["strategies"])]
        vectors = model.embed([doc["text"] for doc in docs])
        results[split] = {f["id"]+"-"+str(i): model.rank(q["text"], docs, vectors)
                          for f in items for i, q in enumerate(f["queries"])}
    print(json.dumps({"schema": 1, "crossRevision": CROSS_REV, "fixtureSha": hashlib.sha256(raw.encode()).hexdigest(),
                      "results": results}, separators=(",", ":"), allow_nan=False))


if __name__ == "__main__":
    main()
