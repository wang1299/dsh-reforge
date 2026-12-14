"""Offline generator, coverage judge and QLoRA student for the synthetic repair study."""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
WORK = ROOT / ".probe-work"
sys.path.insert(0, str(WORK / "repair-ml"))
os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1",
                  TOKENIZERS_PARALLELISM="false", DO_NOT_TRACK="1", WANDB_DISABLED="true")

import torch
from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig


def load_model(path, adapter=None):
    root = Path(path).resolve(strict=True)
    if not root.is_dir():
        raise ValueError("Expected a local model directory")
    tokenizer = AutoTokenizer.from_pretrained(root, local_files_only=True, trust_remote_code=False)
    kwargs = {"local_files_only": True, "trust_remote_code": False, "use_safetensors": True}
    if torch.cuda.is_available():
        dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
        kwargs.update(device_map={"": 0}, dtype=dtype, quantization_config=BitsAndBytesConfig(
            load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_use_double_quant=True,
            bnb_4bit_compute_dtype=dtype))
    else:
        kwargs["dtype"] = torch.float32
    model = AutoModelForCausalLM.from_pretrained(root, **kwargs)
    if adapter:
        from peft import PeftModel
        folder = Path(adapter).resolve(strict=True)
        if not (folder / "adapter_model.safetensors").is_file() or (folder / "adapter_model.bin").exists():
            raise ValueError("Expected a local safetensors adapter")
        model = PeftModel.from_pretrained(model, str(folder), is_trainable=False,
                                          local_files_only=True)
    return tokenizer, model


def prompt_ids(tokenizer, prompt):
    rendered = tokenizer.apply_chat_template([{"role": "user", "content": prompt}],
                                              tokenize=False, add_generation_prompt=True)
    return tokenizer.encode(rendered, add_special_tokens=False)


def infer(model, tokenizer, request):
    ids = prompt_ids(tokenizer, request["prompt"])
    if len(ids) > 3072:
        raise ValueError("Context limit")
    tensor = torch.tensor([ids], device=model.device)
    labels = request.get("labels")
    with torch.inference_mode():
        if labels:
            if not 2 <= len(labels) <= 5:
                raise ValueError("Invalid choice count")
            choices = [tokenizer.encode(letter, add_special_tokens=False) for letter in "ABCDE"[:len(labels)]]
            if any(len(c) != 1 for c in choices):
                raise ValueError("Invalid decision tokens")
            scores = model(input_ids=tensor, use_cache=False, logits_to_keep=1).logits[0, -1]
            answer = labels[int(scores[[c[0] for c in choices]].argmax())]
            out_count = 1
        else:
            output = model.generate(tensor, attention_mask=torch.ones_like(tensor), max_new_tokens=192,
                                    do_sample=False, pad_token_id=tokenizer.eos_token_id, use_cache=True)
            tail = output[0, len(ids):]
            answer = tokenizer.decode(tail, skip_special_tokens=True).strip()
            out_count = len(tail)
    return {"answer": answer, "input": len(ids), "output": out_count}


def train(model, tokenizer, rows, target, steps):
    from datasets import Dataset
    from peft import LoraConfig, get_peft_model, prepare_model_for_kbit_training
    from trl import SFTConfig, SFTTrainer
    if not getattr(model, "is_loaded_in_4bit", False):
        raise ValueError("4-bit CUDA model required for training")
    if not rows or len(rows) > 256:
        raise ValueError("Expected accepted training decisions")
    samples = []
    for row in rows:
        if row["split"] != "train" or not row["accepted"]:
            raise ValueError("Unqualified trace")
        prefix = prompt_ids(tokenizer, row["prompt"])
        response = tokenizer.encode(row["completion"], add_special_tokens=False) + [tokenizer.eos_token_id]
        if len(prefix) + len(response) > 2048 or len(response) < 2:
            raise ValueError("Invalid sample length")
        samples.append({"input_ids": prefix + response, "labels": [-100] * len(prefix) + response})
    torch.manual_seed(42)
    model.config.use_cache = False
    model = prepare_model_for_kbit_training(model, use_gradient_checkpointing=True)
    model = get_peft_model(model, LoraConfig(task_type="CAUSAL_LM", r=8, lora_alpha=16,
                                            target_modules=["q_proj", "v_proj"], lora_dropout=0.05))
    trainable = sum(p.numel() for p in model.parameters() if p.requires_grad)
    if not trainable:
        raise RuntimeError("No trainable parameters")
    args = SFTConfig(output_dir=str(target), per_device_train_batch_size=1, gradient_accumulation_steps=1,
                     learning_rate=1e-4, max_steps=steps, logging_steps=1, save_strategy="no", report_to="none",
                     disable_tqdm=True, dataloader_pin_memory=False, gradient_checkpointing=True, optim="adamw_torch",
                     bf16=torch.cuda.is_bf16_supported(), fp16=not torch.cuda.is_bf16_supported(),
                     dataset_kwargs={"skip_prepare_dataset": True}, remove_unused_columns=False, max_length=2048)
    trainer = SFTTrainer(model=model, args=args, processing_class=tokenizer, train_dataset=Dataset.from_list(samples))
    for sample in samples:
        labels = trainer.data_collator([sample])["labels"][0].tolist()
        if labels != sample["labels"]:
            raise RuntimeError("Assistant loss mask changed")
    result = trainer.train()
    if result.global_step != steps or not math.isfinite(result.training_loss) or result.training_loss <= 0:
        raise RuntimeError("Unconfirmed training")
    model.save_pretrained(target, safe_serialization=True)
    report = {"steps": steps, "samples": len(samples), "trainable": trainable, "loss": result.training_loss,
              "maskChecked": True, "adapterSha256": hashlib.sha256((target / "adapter_model.safetensors").read_bytes()).hexdigest()}
    (target / "training.json").write_text(json.dumps(report, indent=2), encoding="utf8")
    print(json.dumps(report), flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["serve", "train"])
    parser.add_argument("model")
    parser.add_argument("--adapter")
    parser.add_argument("--steps", type=int, default=8)
    opt = parser.parse_args()
    if not 1 <= opt.steps <= 512:
        parser.error("steps outside [1,512]")
    torch.set_num_threads(4)
    tokenizer, model = load_model(opt.model, opt.adapter if opt.mode == "serve" else None)
    if opt.mode == "train":
        target = Path(opt.adapter).resolve()
        if not target.is_relative_to((WORK / "repair-benchmark").resolve()) or target.exists():
            raise ValueError("Expected a fresh private adapter path")
        return train(model, tokenizer, json.load(sys.stdin), target, opt.steps)
    model.eval()
    quantized = bool(getattr(model, "is_loaded_in_4bit", False))
    if quantized:
        from bitsandbytes.nn import Linear4bit
        compute_types = {str(m.compute_dtype) for m in model.modules() if isinstance(m, Linear4bit)}
        if len(compute_types) != 1:
            raise ValueError("Expected a single quantized compute type")
        compute = compute_types.pop()
    else:
        compute = str(model.dtype)
    runtime = {"device": model.device.type, "format": "nf4" if quantized else "fp32",
               "compute": compute, "architecture": model.config.model_type}
    print(json.dumps({"ready": True, "runtime": runtime}), flush=True)
    for line in sys.stdin:
        print(json.dumps(infer(model, tokenizer, json.loads(line))), flush=True)


if __name__ == "__main__":
    main()
