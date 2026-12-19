"""Run on the Studio only. Serialize Metal work to bound peak memory."""
import json
from http.server import BaseHTTPRequestHandler
from model_slot import StagedServer
from pathlib import Path

import mlx.core as mx
import numpy as np
from tokenizers import Tokenizer

ROOT = Path.home() / ".cache/huggingface/hub"
EMBED = "Qwen3-Embedding-8B"
RANK = "Qwen3-Reranker-8B"
TASK = "Given a web search query, retrieve relevant passages that answer the query"
PREFIX = ("<|im_start|>system\nJudge whether the Document meets the requirements based on the Query and the Instruct provided. "
          'Note that the answer can only be "yes" or "no".<|im_end|>\n<|im_start|>user\n')
SUFFIX = "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"


def backbone(path):
    from mlx_lm.models.qwen3 import ModelArgs, Qwen3Model
    import mlx.nn as nn
    config = json.loads((path / "config.json").read_text())
    encoder = Qwen3Model(ModelArgs.from_dict(config))
    weights = {}
    for file in path.glob("*.safetensors"):
        weights.update({k.removeprefix("model."): v for k,v in mx.load(str(file)).items()})
    nn.quantize(encoder, **config["quantization"],
                class_predicate=lambda name, layer: name + ".scales" in weights)
    encoder.load_weights(list(weights.items()), strict=True)
    encoder.eval()
    mx.eval(encoder.parameters())
    return encoder, Tokenizer.from_file(str(path / "tokenizer.json"))


def drop_model():
    global encoder, tokenizer, ranker, rt, output
    encoder = tokenizer = ranker = rt = output = None


def load_model(name):
    global encoder, tokenizer, ranker, rt, output
    if name == EMBED:
        encoder, tokenizer = backbone(ROOT / "models--majentik--Qwen3-Embedding-8B-MLX-8bit/snapshots/f827a3594a4b54d59826cc934721e3574b6c868b")
        encoder.set_dtype(mx.float32)
        mx.eval(encoder.parameters())
        print("MLX encoder Float32 parameters enabled", flush=True)
        return
    ranker, rt = backbone(ROOT / "models--mlx-community--Qwen3-Reranker-8B-mxfp8/snapshots/a8947a5fe4c62cc1feb8dffa89d49502c8c80923")
    if [rt.encode(w, add_special_tokens=False).ids for w in ("no","yes")] != [[2152],[9693]]:
        raise ValueError("Unexpected scoring tokens")
    rows = np.fromfile(Path.home()/".manas-mlx/head.bf16", dtype="<u2").reshape(2,4096)
    output = mx.array((rows.astype(np.uint32) << 16).view(np.float32))


def embed(text):
    import sys

    ids = tokenizer.encode(text, add_special_tokens=False).ids[:8191]
    ids.append(tokenizer.token_to_id("<|endoftext|>"))

    raw = encoder(mx.array([ids]))[0, -1, :1536].astype(mx.float32)
    vector = np.asarray(raw).astype(np.float64)

    if not np.isfinite(vector).all():
        print(
            f"MLX_NUMERIC_ERROR tokens={len(ids)} "
            f"nan={np.isnan(vector).sum()} "
            f"inf={np.isinf(vector).sum()}",
            file=sys.stderr, flush=True
        )
        raise ValueError("Non-finite encoder output")

    norm = np.linalg.norm(vector)

    if not np.isfinite(norm) or norm == 0:
        print(
            f"MLX_NORM_ERROR tokens={len(ids)} norm={norm}",
            file=sys.stderr, flush=True
        )
        raise ValueError("Invalid embedding norm")

    return (vector / norm).astype(np.float32).tolist()


def score_batch(query, docs):
    suffix = rt.encode(SUFFIX, add_special_tokens=False).ids
    prefix = PREFIX + f"<Instruct>: {TASK}\n<Query>: {query}\n<Document>: "
    # Identical model inputs need one forward pass. Keep every original index.
    groups = {}
    for i, doc in enumerate(docs):
        ids = rt.encode(prefix + doc, add_special_tokens=False).ids[:8160] + suffix
        groups.setdefault(tuple(ids), []).append(i)
    rows = [(indices, list(ids)) for ids, indices in groups.items()]
    rows.sort(key=lambda row: len(row[1]))
    scores = [None] * len(docs)
    start = 0
    while start < len(rows):
        end = start + 1
        while end < min(start + 4, len(rows)) and (end - start + 1) * len(rows[end][1]) <= 4096:
            # Avoid processing long stretches of padding on shorter documents.
            if len(rows[end][1]) - len(rows[start][1]) > 48:
                break
            end += 1
        batch = rows[start:end]
        width = len(batch[-1][1])
        # Causal attention keeps right padding invisible to each real final token.
        tokens = mx.array([ids + [0] * (width - len(ids)) for _, ids in batch])
        last = mx.array([len(ids) - 1 for _, ids in batch])
        hidden = ranker(tokens)[mx.arange(len(batch)), last].astype(mx.float32)
        logits = hidden @ output.T
        values = mx.sigmoid(logits[:, 1] - logits[:, 0]).tolist()
        for (indices, _), value in zip(batch, values):
            for index in indices:
                scores[index] = value
        start = end
    return [{"index": i, "relevance_score": value} for i, value in enumerate(scores)]


class Handler(BaseHTTPRequestHandler):
    timeout = 30

    def reply(self, result):
        data = json.dumps(result, allow_nan=False).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/health":
            return self.reply(self.server.status())
        if self.path == "/v1/models":
            return self.reply({"data": [{"id": name} for name in (EMBED, RANK)]})
        self.send_error(404)

    def do_POST(self):
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 4_194_304:
                raise ValueError
            body = json.loads(self.rfile.read(size))
            embedding = self.path == "/v1/embeddings"
            if not embedding and self.path != "/v1/rerank":
                return self.send_error(404)
            if body["model"] != (EMBED if embedding else RANK):
                raise ValueError
            texts = body["input" if embedding else "documents"]
            if embedding and isinstance(texts, str):
                texts = [texts]
            if not isinstance(texts, list) or not 0 < len(texts) <= 128 or not all(isinstance(t,str) and t for t in texts):
                raise ValueError
            if embedding:
                with self.server.use(EMBED):
                    data = [{"index": i, "embedding": embed(t)} for i,t in enumerate(texts)]
                return self.reply({"data": data})
            query = body["query"]
            if not isinstance(query,str) or not query.strip():
                raise ValueError
            with self.server.use(RANK):
                results = score_batch(query, texts)
            self.reply({"results": sorted(results, key=lambda r: -r["relevance_score"])})
        except (ValueError, TypeError, KeyError) as exc:
            import traceback
            import sys

            frame = traceback.extract_tb(exc.__traceback__)[-1]
            batch = locals().get("texts")
            request = locals().get("body")
            request = request if isinstance(request, dict) else {}

            diagnostics = {
                "error_type": type(exc).__name__,
                "function": frame.name,
                "line": frame.lineno,
                "request_bytes": locals().get("size"),
                "model_matches": request.get("model") == (
                    EMBED if self.path == "/v1/embeddings" else RANK
                ),
                "batch_type": type(batch).__name__,
                "batch_size": len(batch) if isinstance(batch, list) else None,
                "empty_inputs": sum(
                    isinstance(t, str) and not t.strip() for t in batch
                ) if isinstance(batch, list) else None,
                "invalid_inputs": sum(
                    not isinstance(t, str) for t in batch
                ) if isinstance(batch, list) else None,
            }

            print("MLX_DIAGNOSTIC " + json.dumps(diagnostics),
                  file=sys.stderr, flush=True)

            self.send_error(400)


if __name__ == "__main__":
    StagedServer(("127.0.0.1", 8798), Handler, load_model, drop_model, {EMBED: 600}).serve_forever(0.25)
