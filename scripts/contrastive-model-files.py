"""Prepare the pinned public Qwen weights in the ignored study directory."""
import concurrent.futures
import hashlib
from pathlib import Path
import shutil
import stat
import tempfile
import time
import urllib.request

MODEL_REV = "ea3f2471cf1b1f0db85067f1ef93848e38e88c25"
BASE = "https://huggingface.co/Qwen/Qwen2.5-Coder-0.5B-Instruct/resolve/" + MODEL_REV + "/"
FILES = {
    "config.json": "b1e58593cd31852f7da5c2fc31ddf6135b9c066c0fd9177a4bbe95717083adff",
    "generation_config.json": "fdaccbcb02f3e1e7914ccb0f69ebe899071ffd27cf825166d823163e156870f2",
    "tokenizer_config.json": "959e7f1d9a1b7641a6d6ce05ca97b75c7894fcb66cbe5a040406458fb1128ee4",
    "tokenizer.json": "c0382117ea329cdf097041132f6d735924b697924d6f6fc3945713e96ce87539",
    "model.safetensors": "f9523886352217ded3aeeef552b381af79d568c6d49a4b9e423288cea56b0a44",
}
ROOT = Path(__file__).resolve().parent.parent / ".probe-work" / "qwen-coder-05b"
SIZE = 988097824
CHUNK = 16 << 20


def checked_path(path, limit=None, *, directory=False, create=False):
    base = Path(__file__).resolve().parent.parent
    parts = path.relative_to(base).parts
    if not parts or parts[0] != ".probe-work":
        raise ValueError("Expected ignored study directory")
    current = base
    for index, name in enumerate(parts):
        current = current / name
        want_dir = index < len(parts) - 1 or directory
        if create and want_dir:
            current.mkdir(exist_ok=True)
        info = current.lstat()
        if current.resolve(strict=True) != current or getattr(info, "st_file_attributes", 0) & 0x400:
            raise ValueError("Linked model path")
        if want_dir and not stat.S_ISDIR(info.st_mode):
            raise ValueError("Expected model directory")
        if not want_dir and (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit):
            raise ValueError("Invalid model file")
    return path


def checksum(path):
    checked_path(path, SIZE if path.name == "model.safetensors" else 8 << 20)
    sha = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(4 << 20), b""):
            sha.update(block)
    return sha.hexdigest()


def part(offset, temp):
    end = min(SIZE, offset + CHUNK) - 1
    path = temp / str(offset)
    previous = ROOT / "model.safetensors"
    if previous.is_file() and checked_path(previous, SIZE).stat().st_size > end:
        with previous.open("rb") as source:
            source.seek(offset)
            data = source.read(end - offset + 1)
        if len(data) == end - offset + 1:
            path.write_bytes(data)
            return path
    for attempt in range(4):
        try:
            request = urllib.request.Request(BASE + "model.safetensors?part=" + str(offset),
                                             headers={"Range": f"bytes={offset}-{end}"})
            with urllib.request.urlopen(request, timeout=90) as response:
                if response.status != 206 or response.headers.get("Content-Range") != f"bytes {offset}-{end}/{SIZE}":
                    raise ValueError("Missing pinned byte range")
                with path.open("wb") as output:
                    shutil.copyfileobj(response, output)
            if path.stat().st_size != end - offset + 1:
                raise ValueError("Incomplete range")
            return path
        except (OSError, ValueError):
            if attempt == 3:
                raise
            time.sleep(2 ** attempt)


def main():
    dest = ROOT / MODEL_REV
    checked_path(dest, directory=True, create=True)
    with tempfile.TemporaryDirectory(dir=dest) as working:
        temp = Path(working)
        for name, expected in FILES.items():
            if (dest / name).is_file() and checksum(dest / name) == expected:
                continue
            output = temp / name
            if name != "model.safetensors":
                local = ROOT / name
                if local.is_file() and checksum(local) == expected:
                    shutil.copyfile(local, output)
                else:
                    with urllib.request.urlopen(BASE + name, timeout=60) as source, output.open("wb") as stream:
                        shutil.copyfileobj(source, stream)
            else:
                with concurrent.futures.ThreadPoolExecutor(max_workers=6) as workers, output.open("wb") as stream:
                    for path in workers.map(lambda i: part(i, temp), range(0, SIZE, CHUNK)):
                        with path.open("rb") as source:
                            shutil.copyfileobj(source, stream)
            if checksum(output) != expected:
                raise ValueError("Unexpected digest for " + name)
            checked_path(dest, directory=True)
            output.replace(dest / name)
            print("Verified", name, flush=True)


if __name__ == "__main__":
    main()
