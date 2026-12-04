"""Opt-in CPU embedders. The lexical graph search has no model dependencies."""

import os
from dataclasses import dataclass
from functools import lru_cache
from importlib.util import find_spec
from threading import RLock


@dataclass(frozen=True)
class ModelFiles:
    repo: str
    revision: str
    onnx: str
    max_tokens: int
    tokenizer: str = "tokenizer.json"
    external_weights: str = ""


MODELS = {
    "e5": ModelFiles(
        "Xenova/multilingual-e5-small",
        "761b726dd34fb83930e26aab4e9ac3899aa1fa78",
        "onnx/model_quantized.onnx",
        384,
    ),
    "minilm": ModelFiles(
        "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2",
        "e8f8c211226b894fcb81acc59f3b34ba3efd5f42",
        "onnx/model_quint8_avx2.onnx",
        128,
    ),
    "frida": ModelFiles(
        "geologist387/FRIDA-transformed",
        "d3a04c3460f6b16f2f8f0859b2b67a46cb388558",
        "onnx/frida-onnx/FRIDA.onnx",
        512,
        tokenizer="onnx/frida-onnx/tokenizer.json",
        external_weights="onnx/frida-onnx/FRIDA.onnx.data",
    ),
}
LOCK = RLock()


def available():
    modules = ("huggingface_hub", "numpy", "onnxruntime", "tokenizers")
    return ["lexical", *MODELS] if all(find_spec(module) for module in modules) else ["lexical"]


class OnnxEmbedder:
    def __init__(self, name):
        import onnxruntime as ort
        from huggingface_hub import hf_hub_download
        from tokenizers import Tokenizer

        sources = MODELS[name]

        def weight(path):
            return hf_hub_download(sources.repo, path, revision=sources.revision)

        self.cls_pool = name == "frida"
        self.tokenizer = Tokenizer.from_file(weight(sources.tokenizer))
        self.tokenizer.enable_truncation(max_length=sources.max_tokens)
        self.tokenizer.enable_padding(
            pad_id=self.tokenizer.token_to_id("<pad>"),
            pad_token="<pad>",  # noqa: S106 - tokenizer vocabulary symbol
        )
        options = ort.SessionOptions()
        options.intra_op_num_threads = min(4, os.cpu_count() or 1)
        options.inter_op_num_threads = 1
        if sources.external_weights:
            weight(sources.external_weights)
        self.session = ort.InferenceSession(
            weight(sources.onnx), sess_options=options, providers=["CPUExecutionProvider"]
        )
        self.input_names = {value.name for value in self.session.get_inputs()}

    def encode(self, texts):
        import numpy as np

        result = []
        batch_size = 4 if self.cls_pool else 12
        for start in range(0, len(texts), batch_size):
            tokens = self.tokenizer.encode_batch(texts[start : start + batch_size])
            mask = np.array([t.attention_mask for t in tokens], dtype=np.int64)
            arrays = {
                "input_ids": np.array([t.ids for t in tokens], dtype=np.int64),
                "token_type_ids": np.array([t.type_ids for t in tokens], dtype=np.int64),
                "attention_mask": mask,
            }
            hidden = self.session.run(None, {key: arrays[key] for key in self.input_names})[0]
            if self.cls_pool:
                pooled = hidden[:, 0, :]
            else:
                pooled = (hidden * mask[:, :, None]).sum(axis=1) / mask.sum(axis=1, keepdims=True).clip(
                    min=1
                )
            result.extend(pooled / np.linalg.norm(pooled, axis=1, keepdims=True).clip(min=1e-8))
        return result


@lru_cache(maxsize=1)
def model(name):
    return OnnxEmbedder(name)


@lru_cache(maxsize=12)
def embed(name, texts, kind):
    if name == "frida":
        prefix = "search_query: " if kind == "query" else "search_document: "
    elif name == "e5":
        prefix = "query: " if kind == "query" else "passage: "
    else:
        prefix = ""
    items = [prefix + text[:2200] for text in texts]
    with LOCK:
        return model(name).encode(items)
