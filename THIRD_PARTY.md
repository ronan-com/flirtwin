# Third-party software

Flirtwin itself has no npm dependencies and uses only Node built-ins (`node:http`, `node:sqlite`, `node:test`, and so on). The licence of Flirtwin itself is to be decided.

Licences below are taken from the package metadata installed in `.venv` (the `License` or `License-Expression` field). Anything that is not a Python package, and anything not readable from that metadata, says "check".

## Python packages (preview maker, `tools/preview/`)

| package | version installed | licence (from metadata) |
|---|---|---|
| nudenet | 3.4.2 | MIT |
| numpy | 2.5.5 | BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0 |
| opencv-python-headless | 5.1.0.95 | Apache 2.0 (the wheel also ships `LICENSE-3RD-PARTY.txt` for bundled components) |
| onnxruntime | 1.32.0 | MIT License |
| flatbuffers | 25.12.19 | Apache 2.0 |
| protobuf | 7.36.2 | 3-Clause BSD License |
| packaging | 26.4 | Apache-2.0 OR BSD-2-Clause |
| pip | 25.1.1 | MIT (installed with the virtual environment, not used by Flirtwin) |

The NudeNet detection model file that ships inside the nudenet package: check.

## Tools and runtimes

| tool | used for | licence |
|---|---|---|
| Node.js (22.13 or newer) | runs the server and tests | check |
| Python 3 | runs the preview maker | check |
| ffmpeg | video previews (optional) | check |
| Docker base image `node:22-bookworm-slim` and the Debian packages the Dockerfile installs (python3, python3-venv, ffmpeg, libgomp1, ca-certificates) | container image | check |
| Chromium or Chrome | only the optional `npm run smoke` script, driven over the DevTools protocol with no library | check |

The dashboard uses the system font stack and loads nothing from outside.
