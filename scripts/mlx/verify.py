"""Smoke-test the local endpoints, including reranking after input reversal."""
import json
import math
import time
import urllib.request


def post(path, **payload):
    start = time.monotonic()
    request = urllib.request.Request("http://127.0.0.1:8798/v1/" + path,
                                     data=json.dumps(payload).encode(),
                                     headers={"Content-Type":"application/json"})
    with urllib.request.urlopen(request, timeout=180) as response:
        result = json.load(response)
    print(path, round(time.monotonic()-start,3), "seconds")
    return result


query = "What is the capital of France?"
docs = ["Bread is made of flour.", "Paris is the capital of France."]
inputs = ["Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: "+query, *docs]
rows = post("embeddings", model="Qwen3-Embedding-8B", input=inputs)["data"]
assert [r["index"] for r in rows] == [0,1,2]
q, a, b = [r["embedding"] for r in rows]
assert all(len(v)==1536 and abs(math.hypot(*v)-1)<1e-4 for v in (q,a,b))
similarities = [sum(x*y for x,y in zip(q,v)) for v in (a,b)]
print("cosine", similarities)
assert similarities[1] > similarities[0]
for documents, expected in [(docs,1),(docs[::-1],0)]:
    results = post("rerank", model="Qwen3-Reranker-8B", query=query, documents=documents)["results"]
    print(results)
    assert [r["index"] for r in results] == [expected,1-expected]
    assert 1 >= results[0]["relevance_score"] > results[1]["relevance_score"] >= 0

# Mixed lengths cross batch boundaries, and repeated documents retain their IDs.
mixed = [docs[0] * 30, docs[1], docs[0], docs[1], docs[0] * 15]
results = post("rerank", model="Qwen3-Reranker-8B", query=query, documents=mixed)["results"]
assert sorted(r["index"] for r in results) == list(range(len(mixed)))
assert [r["index"] for r in results[:2]] == [1, 3]
assert results[0]["relevance_score"] == results[1]["relevance_score"]
