import os
import sys
from pathlib import Path
from huggingface_hub import snapshot_download

for repo, revision in [
    ("majentik/Qwen3-Embedding-8B-MLX-8bit", "f827a3594a4b54d59826cc934721e3574b6c868b"),
    ("mlx-community/Qwen3-Reranker-8B-mxfp8", "a8947a5fe4c62cc1feb8dffa89d49502c8c80923"),
]:
    path = Path.home()/".cache/huggingface/hub"/("models--"+repo.replace("/", "--"))/"snapshots"/revision
    if not all((path / f).is_file() for f in ["config.json","tokenizer.json","tokenizer_config.json",
            "model-00001-of-00002.safetensors","model-00002-of-00002.safetensors"]):
        snapshot_download(repo, revision=revision, allow_patterns=["*.json","*.safetensors"], max_workers=2)
os.environ["HF_HUB_OFFLINE"] = "1"
os.execv(sys.executable, [sys.executable, "-u", str(Path(__file__).with_name("server.py"))])
