"""Offline constrained decoding for the synthetic study. No tools or generated code run here."""
import json
import os
from pathlib import Path
import runpy
import sys

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TOKENIZERS_PARALLELISM"] = "false"
import torch
from transformers import AutoModelForCausalLM, AutoTokenizer

manifest = runpy.run_path(str(Path(__file__).with_name("contrastive-model-files.py")))
root = manifest["ROOT"] / manifest["MODEL_REV"]
expected = manifest["FILES"]["model.safetensors"]
for name, sha in manifest["FILES"].items():
    if manifest["checksum"](root / name) != sha:
        raise ValueError("Unexpected model file: " + name)
torch.set_num_threads(min(4, torch.get_num_threads()))
device = "cuda" if torch.cuda.is_available() else "cpu"
tokenizer = AutoTokenizer.from_pretrained(root, local_files_only=True, trust_remote_code=False)
model = AutoModelForCausalLM.from_pretrained(root, local_files_only=True, trust_remote_code=False,
                                             use_safetensors=True, dtype=torch.float16 if device == "cuda" else torch.float32).to(device).eval()
print(json.dumps({"ready": True, "device": device, "weights": expected}), flush=True)
for line in sys.stdin.buffer:
    data = json.loads(line)
    options = data["options"]
    if len(line) > 16384 or not 1 <= len(options) <= 8:
        raise ValueError("Invalid choice request")
    letters = "ABCDEFGH"[:len(options)]
    ids = [tokenizer.encode(c, add_special_tokens=False) for c in letters]
    if any(len(seq) != 1 for seq in ids):
        raise ValueError("Choice must be a single token")
    menu = "\n".join(letter + ". " + option for letter, option in zip(letters, options))
    messages = [{"role": "system", "content": "Choose the best next action. Reply with only its capital letter."},
                {"role": "user", "content": data["prompt"] + "\n" + menu}]
    text = tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
    inputs = tokenizer(text, return_tensors="pt", add_special_tokens=False).to(device)
    length = inputs.input_ids.shape[1]
    if length > 1024:
        raise ValueError("Context exceeds the common token budget")
    with torch.inference_mode():
        logits = model(**inputs, use_cache=False).logits[0, -1, [seq[0] for seq in ids]]
        if not torch.isfinite(logits).all():
            raise ValueError("Invalid model scores")
        choice = int(logits.argmax().item())
    print(json.dumps({"choice": choice, "inputTokens": length, "logits": logits.float().tolist()}), flush=True)
