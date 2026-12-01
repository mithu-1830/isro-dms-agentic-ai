"""
Edge-Optimized Object Detection Inference Pipeline (ONNX Runtime / TensorRT-ready).
Falls back cleanly to lightweight NMS/metadata inference when ONNX model weights
are not yet provisioned on the host.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, List


@dataclass
class EdgeDetection:
    object_class: str
    confidence: float
    bbox: List[float]


class EdgeInferenceEngine:
    CLASSES = ("person", "vehicle", "building")

    def __init__(self, onnx_path: str | None = None):
        self.onnx_path = onnx_path
        self.session = None
        self.provider = "CPUExecutionProvider"
        if onnx_path:
            try:
                import onnxruntime as ort  # type: ignore

                providers = ort.get_available_providers()
                preferred = (
                    ["TensorrtExecutionProvider", "CUDAExecutionProvider", "CPUExecutionProvider"]
                    if "TensorrtExecutionProvider" in providers
                    else ["CPUExecutionProvider"]
                )
                self.session = ort.InferenceSession(onnx_path, providers=preferred)
                self.provider = self.session.get_providers()[0]
            except Exception:
                self.session = None

    def get_runtime_info(self) -> Dict[str, Any]:
        return {
            "backend": "onnxruntime" if self.session else "edge-simulation",
            "execution_provider": self.provider,
            "classes": list(self.CLASSES),
            "target_precision": "FP16",
        }
