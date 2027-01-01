# syntax=docker/dockerfile:1.7
# Catalyst AppSail runs linux/amd64 images only:
#   docker build --platform linux/amd64 -t mj-transcriber:latest .
FROM python:3.12-slim
ARG WHISPER_MODEL=small
ENV WHISPER_MODEL=$WHISPER_MODEL MODELS_DIR=/models PYTHONUNBUFFERED=1 HF_HUB_DISABLE_TELEMETRY=1
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
# The models are part of the image, so nothing is downloaded at run time.
COPY fetch_models.py .
RUN python fetch_models.py
COPY server.py .
RUN useradd -m app
USER app
EXPOSE 9000
CMD ["python", "server.py"]
