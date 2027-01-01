# Business Mode knowledge

Every `.md` file under `groww-labs/` (any depth) is available to MJ in Business Mode. No code change is needed.

- Files are re-read while MJ runs (within about 10 seconds). On Catalyst they are part of the Docker image, so redeploy after adding one.
- Small knowledge bases are given to the AI in full. Larger ones are searched, and only the sections that match the question are sent.
- `groww-labs/workflows/` holds step-by-step jobs (the video script crew). They are used by the video tools, not as general policy.
- Never put passwords, API keys or client personal data here: these files are committed to git.
