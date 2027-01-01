# Business Mode: setup and deployment

## What it is

- **Personal / Business toggle** under the header. The server keeps the two apart: each has its own instructions, tools, chats and memory.
  Telegram, reminders, alerts and the 8 AM news belong to Personal Mode and are unchanged.
- **Knowledge**: every `.md` file in `backend/knowledge/groww-labs/` (any depth). `workflows/` holds the video script crew.
- **Meetings**: clients, recording or upload, transcript with speakers, AI report, action items, client history.

## Where data is stored

Everything is in the MongoDB from `MONGODB_URI`. New collections: `clients`, `meetings`, `transcripts`, `meetingreports`, `actionitems`,
`videoruns`, `appprefs`, and `meetingAudio.files` / `meetingAudio.chunks` (GridFS, the recordings). Existing collections are not migrated:
chats and memories without a mode count as personal.

Recordings made in MJ use about 14 MB per hour. An Atlas free cluster holds 512 MB in total, so delete old meetings, or upgrade, when it fills up.
Uploaded files are stored as they are and can be much larger (limit: 200 MB per meeting).

## Transcription (default: inside MJ)

There is one server: `mj`. It cuts a recording into 5-minute clips with ffmpeg and sends them to Groq's Whisper (`whisper-large-v3`, then
`whisper-large-v3-turbo`) with the keys in `GROQ_API_KEYS`. Nothing else has to be configured.

- **Privacy:** recordings leave the server and go to Groq. The consent box in the app says so.
- **Cost:** it uses the Groq account's speech allowance. On a paid Groq plan, transcription is charged by Groq.
- **Limits:** when the allowance is used up, MJ waits and continues. Finished clips are saved, also across restarts.
- **Speakers:** Whisper does not tell voices apart. Every line starts as "Unknown speaker"; add and assign speakers by hand.
- Measured in the MJ image (1 CPU, synthetic English speech): 6 minutes of audio in about 13 s; cutting 102 minutes took 129 s; 136 MB peak memory.

## Optional: separate transcription server (`transcriber/`), not used

Runs faster-whisper (the engine inside WhisperX) and sherpa-onnx for speakers. Free, no API, no Hugging Face token.
WhisperX itself was not used: it adds PyTorch and several large models, and has no default alignment model for Tamil.

If it is ever used, it must be a **second AppSail service** in the same Catalyst project, so that it can never take memory from MJ.

```bash
cd transcriber
docker build --platform linux/amd64 -t mj-transcriber:latest .
# from backend/, where the Catalyst project is:
catalyst deploy appsail --name mj-transcriber --source docker://mj-transcriber:latest --port 9000
```

In the Catalyst console, for `mj-transcriber`: memory **2048 MB**, maximum instances **1** (a job lives in the memory of one instance), and a disk large enough for your biggest recording.

| Variable | Service | Value |
|---|---|---|
| `TRANSCRIBER_URL` | MJ | the address of `mj-transcriber` |
| `TRANSCRIBER_SECRET` | both | the same random text, 24+ characters (`openssl rand -hex 24`) |
| `MJ_BASE_URL` | mj-transcriber | the address of MJ's backend |
| `KNOWLEDGE_DIR` | MJ, optional | another knowledge folder |
| `WHISPER_MODEL` | mj-transcriber, optional | default `small`; it must match the model built into the image (`--build-arg WHISPER_MODEL=base` is faster and less accurate) |
| `HOTWORDS` | mj-transcriber, optional | names the engine should know, separated by commas |
| `CPU_THREADS`, `BEAM_SIZE`, `WINDOW_SEC`, `SPEAKER_THRESHOLD` | mj-transcriber, optional | tuning |

`GET /health` on MJ shows `"transcriber": "separate server"` when it is configured, otherwise `"speech service"`. Without these settings MJ transcribes by itself, as described above.

The AI models are the existing `GROQ_MODELS` chain: `openai/gpt-oss-120b`, then `qwen/qwen3.8-27b`, then `openai/gpt-oss-20b`.

### Measured speed and memory (laptop, Intel i5-1235U; not Catalyst)

| Threads | 114 s of speech | Peak memory |
|---|---|---|
| 4 | 59 s | 799 MB |
| 1 | 122 s | 782 MB |

Catalyst does not publish its CPU share or time limits, so **measure there before relying on it**. Cost: AppSail includes 15 GB-hours a month for the
whole account and then charges $0.08 per GB-hour. At 2 GB, one hour of running uses 2 GB-hours.

## Limits to know

- A web app cannot record with the phone locked or while another app uses the microphone. MJ keeps the screen on, saves every 10 seconds on the
  device, and lets you resume in the same meeting.
- Speaker detection is a guess by voice. Names and single lines can be corrected; the original text and detected speaker are kept.
- Accuracy in Tamil and mixed Tamil-English is lower than in English with the `small` model.
- Decisions, budgets and timelines are kept only if the AI can quote them from the transcript. Other report sections can still contain mistakes.
- There is one owner and one access token. Anyone with the token can see every client.
