"""MJ transcription service: free, self-hosted speech-to-text with speaker detection.

Speech: faster-whisper (the engine inside WhisperX) on CPU with int8 weights.
Speakers: sherpa-onnx (pyannote segmentation 3.0 + a speaker embedding model), without PyTorch or a Hugging Face token.

MJ submits one stretch of a recording at a time (POST /jobs) and polls for the result (GET /jobs/<id>). The audio is fetched from MJ itself with
the shared secret, kept on disk only while it is being worked on, and never leaves this service.
"""
import hmac
import json
import logging
import os
import queue
import re
import shutil
import sys
import tempfile
import threading
import time
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np

RATE = 16000
WINDOW = float(os.environ.get("WINDOW_SEC", "120"))
MODEL = os.environ.get("WHISPER_MODEL", "small")
MODELS_DIR = os.environ.get("MODELS_DIR", "/models")
THREADS = int(os.environ.get("CPU_THREADS", "0")) or (os.cpu_count() or 1)
CLUSTER_THRESHOLD = float(os.environ.get("SPEAKER_THRESHOLD", "0.5"))
MJ = os.environ.get("MJ_BASE_URL", "").rstrip("/")
SECRET = os.environ.get("TRANSCRIBER_SECRET", "")
PORT = int(os.environ.get("X_ZOHO_CATALYST_LISTEN_PORT") or os.environ.get("PORT") or 9000)
MIN_VOICE_SEC = 1.5  # less speech than this is too short for a reliable voice fingerprint

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", stream=sys.stdout)
log = logging.getLogger("transcriber")


class AudioStream:
    """Decodes one recording from start to end, so that consecutive stretches never decode the same audio twice."""

    def __init__(self, path: str):
        import av

        self.container = av.open(path)
        self.resampler = av.AudioResampler(format="s16", layout="mono", rate=RATE)
        self.frames = self._decode()
        self.buf = np.zeros(0, dtype=np.int16)
        self.pos = 0  # position of buf[0] in samples
        self.ended = False

    def _decode(self):
        for frame in self.container.decode(audio=0):
            for f in self.resampler.resample(frame):
                yield f.to_ndarray().reshape(-1)
        for f in self.resampler.resample(None):
            yield f.to_ndarray().reshape(-1)

    def _fill(self, samples: int):
        parts, have = [self.buf], len(self.buf)
        while have < samples and not self.ended:
            try:
                x = next(self.frames)
                parts.append(x)
                have += len(x)
            except StopIteration:
                self.ended = True
            except Exception as e:  # a recording that was cut off: use what could be read
                if type(e).__module__.split(".")[0] != "av":
                    raise
                log.warning("audio ends early: %s", type(e).__name__)
                self.ended = True
        self.buf = np.concatenate(parts)

    def skip_to(self, sample: int):
        while self.pos < sample:
            self._fill(min(sample - self.pos, RATE * 60))
            n = min(len(self.buf), sample - self.pos)
            if n == 0:
                return
            self.buf = self.buf[n:]
            self.pos += n

    def window(self):
        """Up to WINDOW seconds, cut at the quietest moment near the end so that no word is split. Returns (samples, is_last)."""
        want = int(WINDOW * RATE)
        self._fill(want + RATE)
        if len(self.buf) <= want + RATE // 2 and self.ended:
            return self.buf.astype(np.float32) / 32768.0, True
        hop = RATE // 10
        tail = min(int(15 * RATE), want // 3)
        a = self.buf[want - tail : want].astype(np.float32)
        energy = np.array([np.mean(a[i : i + 3 * hop] ** 2) for i in range(0, len(a) - 3 * hop, hop)])
        cut = want - tail + int(np.argmin(energy)) * hop + (3 * hop) // 2
        return self.buf[:cut].astype(np.float32) / 32768.0, False

    def close(self):
        self.container.close()


class Engine:
    def __init__(self):
        self.whisper = self.diarizer = self.extractor = None
        self.current = None  # (meeting, segment), folder, AudioStream

    def load(self):
        if self.whisper:
            return
        import sherpa_onnx as so
        from faster_whisper import WhisperModel

        t = time.time()
        local = os.path.join(MODELS_DIR, f"whisper-{MODEL}")
        whisper = WhisperModel(local if os.path.isdir(local) else MODEL, device="cpu", compute_type="int8", cpu_threads=THREADS, download_root=os.path.join(MODELS_DIR, "whisper"))
        emb = so.SpeakerEmbeddingExtractorConfig(model=os.path.join(MODELS_DIR, "speaker.onnx"), num_threads=THREADS)
        cfg = so.OfflineSpeakerDiarizationConfig(
            segmentation=so.OfflineSpeakerSegmentationModelConfig(
                pyannote=so.OfflineSpeakerSegmentationPyannoteModelConfig(model=os.path.join(MODELS_DIR, "segmentation.onnx")), num_threads=THREADS
            ),
            embedding=emb,
            clustering=so.FastClusteringConfig(num_clusters=-1, threshold=CLUSTER_THRESHOLD),
            min_duration_on=0.3,
            min_duration_off=0.5,
        )
        self.diarizer = so.OfflineSpeakerDiarization(cfg)
        self.extractor = so.SpeakerEmbeddingExtractor(emb)
        self.whisper = whisper
        log.info("models loaded in %.1fs (whisper %s, %d threads)", time.time() - t, MODEL, THREADS)

    def _open(self, meeting: str, segment: int, offset: int) -> AudioStream:
        key = (meeting, segment)
        if self.current and self.current[0] == key and self.current[2].pos <= offset:
            return self.current[2]
        self.release()
        folder = tempfile.mkdtemp(prefix="mj-")
        path = os.path.join(folder, "audio")
        try:
            req = urllib.request.Request(f"{MJ}/internal/meeting-audio/{meeting}/{segment}", headers={"x-worker-secret": SECRET})
            with urllib.request.urlopen(req, timeout=120) as r, open(path, "wb") as f:
                shutil.copyfileobj(r, f, 1 << 20)
            try:
                stream = AudioStream(path)
            except Exception as e:
                raise RuntimeError("The recording could not be decoded") from e
        except Exception:
            shutil.rmtree(folder, ignore_errors=True)
            raise
        self.current = (key, folder, stream)
        return stream

    def release(self):
        if self.current:
            self.current[2].close()
            shutil.rmtree(self.current[1], ignore_errors=True)
            self.current = None

    def run(self, job: dict) -> dict:
        self.load()
        t0 = time.time()
        start = int(round(job["offset"] * RATE))
        stream = self._open(job["meetingId"], job["segment"], start)
        stream.skip_to(start)
        audio, last = stream.window()
        base = stream.pos / RATE
        lines, speakers, language = self.transcribe(audio, job.get("language"), base) if len(audio) > RATE // 2 else ([], [], "")
        end = stream.pos + len(audio)
        stream.buf = stream.buf[len(audio) :]
        stream.pos = end
        if last:
            self.release()
        took = time.time() - t0
        log.info("%.0fs of audio in %.1fs (%.2fx real time), %d speakers", len(audio) / RATE, took, took / max(len(audio) / RATE, 0.1), len(speakers))
        return {"lines": lines, "speakers": speakers, "nextOffset": end / RATE, "done": last, "duration": end / RATE, "language": language, "engine": f"faster-whisper {MODEL} int8 + sherpa-onnx speakers"}

    def transcribe(self, audio: np.ndarray, language, base: float):
        segs, info = self.whisper.transcribe(
            audio,
            language=language if language in ("en", "ta") else None,
            beam_size=int(os.environ.get("BEAM_SIZE", "2")),
            hotwords=os.environ.get("HOTWORDS", "GrowaLabs, WhatsApp, Coimbatore") or None,
            vad_filter=True,
            word_timestamps=True,
            condition_on_previous_text=False,
        )
        words = [(w.start, w.end, w.word) for s in segs for w in (s.words or [])]
        if not words:
            return [], [], ""
        turns = [(s.start, s.end, s.speaker) for s in self.diarizer.process(audio).sort_by_start_time()]

        def who(a, b):
            """The speaker who talks most during a word, or the nearest one within a second."""
            best, score = None, 0.0
            for s, e, k in turns:
                o = min(b, e) - max(a, s)
                if o > score:
                    best, score = k, o
            if best is None and turns:
                d, k = min((max(s - b, a - e, 0), k) for s, e, k in turns)
                best = k if d <= 1.0 else None
            return best

        lines = []
        for a, b, w in words:
            k = who(a, b)
            p = lines[-1] if lines else None
            # A new line for a new speaker, a pause, or after a sentence in a long line.
            if p and p["k"] == k and a - p["end"] < 1.5 and not (len(p["text"]) > 220 and p["text"].rstrip()[-1:] in ".?!।"):
                p["text"] += w
                p["end"] = b
            else:
                lines.append({"start": a, "end": b, "text": w, "k": k})
        speakers = []
        for k in sorted({l["k"] for l in lines if l["k"] is not None}):
            voice = np.concatenate([audio[int(s * RATE) : int(e * RATE)] for s, e, kk in turns if kk == k])
            emb = None
            if len(voice) >= MIN_VOICE_SEC * RATE:
                st = self.extractor.create_stream()
                st.accept_waveform(RATE, voice[: 30 * RATE])
                st.input_finished()
                emb = [round(float(x), 5) for x in self.extractor.compute(st)]
            speakers.append({"label": str(k), "embedding": emb})
        out = [{"start": round(base + l["start"], 2), "end": round(base + l["end"], 2), "text": l["text"].strip(), "speaker": None if l["k"] is None else str(l["k"])} for l in lines]
        return out, speakers, info.language


JOBS: dict = {}
QUEUE: "queue.Queue[str]" = queue.Queue()
LOCK = threading.Lock()
ENGINE = Engine()


def worker():
    while True:
        try:
            jid = QUEUE.get(timeout=900)
        except queue.Empty:
            ENGINE.release()  # do not keep a recording on disk when nothing is happening
            continue
        job = JOBS[jid]
        try:
            job["result"] = ENGINE.run(job["req"])
            job["status"] = "done"
        except Exception as e:
            log.exception("job failed")
            ENGINE.release()
            job["error"] = str(e) if isinstance(e, RuntimeError) else f"Transcription failed ({type(e).__name__})"
            job["status"] = "error"


def submit(req: dict) -> str:
    key = (req["meetingId"], req["segment"], req["offset"])
    with LOCK:
        for jid, j in JOBS.items():
            if j["key"] == key and j["status"] == "running":
                return jid  # MJ asked again after losing the connection
        for jid in [k for k, j in JOBS.items() if j["status"] != "running"][:-10]:
            del JOBS[jid]
        jid = uuid.uuid4().hex
        JOBS[jid] = {"key": key, "req": req, "status": "running"}
    QUEUE.put(jid)
    return jid


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def reply(self, code: int, body: dict):
        data = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def allowed(self) -> bool:
        if hmac.compare_digest(self.headers.get("x-worker-secret", "").encode(), SECRET.encode()):
            return True
        self.close_connection = True
        self.reply(401, {"error": "unauthorized"})
        return False

    def do_GET(self):
        if self.path == "/health":
            return self.reply(200, {"status": "ok", "model": MODEL, "loaded": ENGINE.whisper is not None})
        if not self.allowed():
            return
        j = JOBS.get(self.path.removeprefix("/jobs/"))
        if not j:
            return self.reply(404, {"error": "not_found"})
        self.reply(200, {k: j[k] for k in ("status", "error", "result") if k in j})

    def do_POST(self):
        if not self.allowed():
            return
        try:
            n = int(self.headers.get("Content-Length", "0"))
            if self.path != "/jobs" or not 0 < n < 10_000:
                raise ValueError
            b = json.loads(self.rfile.read(n))
            req = {"meetingId": str(b["meetingId"]), "segment": int(b["segment"]), "offset": float(b["offset"]), "language": b.get("language")}
            if not re.fullmatch(r"[a-f0-9]{24}", req["meetingId"]) or req["segment"] < 0 or not 0 <= req["offset"] < 1e6:
                raise ValueError
        except (ValueError, KeyError, TypeError):
            self.close_connection = True
            return self.reply(400, {"error": "bad_request"})
        self.reply(202, {"id": submit(req)})


if __name__ == "__main__":
    if not MJ or len(SECRET) < 24:
        sys.exit("Set MJ_BASE_URL and TRANSCRIBER_SECRET (24+ characters)")
    threading.Thread(target=worker, daemon=True).start()
    log.info("listening on %d", PORT)
    # The port opens at once (Catalyst allows 10 seconds); the models load with the first job.
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
