"""Downloads the free models into MODELS_DIR (used while building the image, or once for local use)."""
import io
import os
import tarfile
import urllib.request

from faster_whisper import download_model

OUT = os.environ.get("MODELS_DIR", "/models")
WHISPER = os.environ.get("WHISPER_MODEL", "small")
BASE = "https://github.com/k2-fsa/sherpa-onnx/releases/download"
os.makedirs(OUT, exist_ok=True)


def get(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=300) as r:
        return r.read()


with tarfile.open(fileobj=io.BytesIO(get(f"{BASE}/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2"))) as t:
    model = t.extractfile("sherpa-onnx-pyannote-segmentation-3-0/model.onnx")
    with open(os.path.join(OUT, "segmentation.onnx"), "wb") as f:
        f.write(model.read())
# ("recongition" is how the release is really spelled)
with open(os.path.join(OUT, "speaker.onnx"), "wb") as f:
    f.write(get(f"{BASE}/speaker-recongition-models/wespeaker_en_voxceleb_resnet34_LM.onnx"))
download_model(WHISPER, output_dir=os.path.join(OUT, f"whisper-{WHISPER}"))
print("models ready in", OUT)
