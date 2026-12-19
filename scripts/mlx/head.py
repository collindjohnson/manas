"""Recover only the two output rows omitted from the MXFP8 conversion."""
from pathlib import Path
import hashlib
import subprocess

url = ("https://huggingface.co/Qwen/Qwen3-Reranker-8B/resolve/"
       "77d193c791ed757ca307ee72715aa132723da912/model-00005-of-00005.safetensors")
rows = bytearray()
for token in [2152, 9693]:  # no, yes. BF16 [151669,4096], 128-byte safetensors header.
    start = 128 + token * 8192
    row = subprocess.check_output(["curl","--retry","3","-fsSL","--range",f"{start}-{start+8191}",url])
    if len(row) != 8192:
        raise ValueError("Invalid output row")
    rows.extend(row)
if hashlib.sha256(rows).hexdigest() != "d5be9f179820b9cb1f473564aed805d291322faf5cfda9c64b9b6c2f263f3319":
    raise ValueError("Unexpected Qwen head checksum")
(Path.home()/".manas-mlx/head.bf16").write_bytes(rows)
