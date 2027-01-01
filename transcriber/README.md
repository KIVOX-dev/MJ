# MJ transcription service

Free, self-hosted speech-to-text with speaker detection for MJ's client meetings. Setup: [docs/BUSINESS-MODE.md](../docs/BUSINESS-MODE.md).

Run locally:

```bash
python -m venv .venv && .venv/Scripts/pip install -r requirements.txt     # Linux/macOS: .venv/bin/pip
MODELS_DIR=models .venv/Scripts/python fetch_models.py                    # once, about 500 MB
MODELS_DIR=models PORT=9100 MJ_BASE_URL=http://localhost:3000 TRANSCRIBER_SECRET=<24+ characters> .venv/Scripts/python server.py
```

Licences: faster-whisper, CTranslate2 and the Whisper weights are MIT, sherpa-onnx is Apache-2.0, pyannote segmentation 3.0 is MIT. The speaker model is from
WeSpeaker, trained on VoxCeleb (CC BY 4.0).
