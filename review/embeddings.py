"""Opt-in CPU embedders. The lexical graph search has no model dependencies."""

import os
from functools import lru_cache
from importlib.util import find_spec
from threading import RLock

MODELS = {"e5": "Xenova/multilingual-e5-small", "frida": "ai-forever/FRIDA"}
REVISIONS = {
    "e5": "761b726dd34fb83930e26aab4e9ac3899aa1fa78",
    "frida": "850455b605544a944739b25f81ddf812b6e3d0d5",
}
LOCK = RLock()


def available():
    backends = {
        "e5": ("huggingface_hub", "numpy", "onnxruntime", "tokenizers"),
        "frida": ("sentence_transformers",),
    }
    return ["lexical", *(name for name, modules in backends.items() if all(find_spec(m) for m in modules))]


class E5Onnx:
    def __init__(self):
        import onnxruntime as ort
        from huggingface_hub import hf_hub_download
        from tokenizers import Tokenizer

        def weight(path):
            return hf_hub_download(MODELS["e5"], path, revision=REVISIONS["e5"])

        self.tokenizer = Tokenizer.from_file(weight("tokenizer.json"))
        self.tokenizer.enable_truncation(max_length=384)
        self.tokenizer.enable_padding(pad_id=1, pad_token="<pad>")  # noqa: S106 - tokenizer vocabulary symbol
        options = ort.SessionOptions()
        options.intra_op_num_threads = min(4, os.cpu_count() or 1)
        options.inter_op_num_threads = 1
        self.session = ort.InferenceSession(
            weight("onnx/model_quantized.onnx"), sess_options=options, providers=["CPUExecutionProvider"]
        )
        self.input_names = {value.name for value in self.session.get_inputs()}

    def encode(self, texts):
        import numpy as np

        result = []
        for start in range(0, len(texts), 12):
            tokens = self.tokenizer.encode_batch(texts[start : start + 12])
            mask = np.array([t.attention_mask for t in tokens], dtype=np.int64)
            arrays = {
                "input_ids": np.array([t.ids for t in tokens], dtype=np.int64),
                "token_type_ids": np.array([t.type_ids for t in tokens], dtype=np.int64),
                "attention_mask": mask,
            }
            hidden = self.session.run(None, {key: arrays[key] for key in self.input_names})[0]
            pooled = (hidden * mask[:, :, None]).sum(axis=1) / mask.sum(axis=1, keepdims=True).clip(min=1)
            result.extend(pooled / np.linalg.norm(pooled, axis=1, keepdims=True).clip(min=1e-8))
        return result


@lru_cache(maxsize=1)
def model(name):
    if name == "e5":
        return E5Onnx()
    from sentence_transformers import SentenceTransformer

    return SentenceTransformer(
        MODELS[name], revision=REVISIONS[name], device="cpu", trust_remote_code=False
    )


@lru_cache(maxsize=12)
def embed(name, texts, kind):
    if name == "frida":
        prefix = "search_query: " if kind == "query" else "search_document: "
    else:
        prefix = "query: " if kind == "query" else "passage: "
    items = [prefix + text[:2200] for text in texts]
    with LOCK:
        backend = model(name)
        if name == "e5":
            return backend.encode(items)
        return backend.encode(items, batch_size=12, normalize_embeddings=True, show_progress_bar=False)
