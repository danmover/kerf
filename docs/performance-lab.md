# Kerf Lab for Windows x64

This is an unsigned test build on codex/kerf-v2-performance-lab. It uses a separate local profile called Kerf Lab. Keep your normal installation and your original project files.

## Run the comparison

1. Extract the entire archive to a folder and open Kerf Lab.exe. Leave the resources folder and DLLs beside it.
2. The lab opens locally without sign-in. This profile is separate from all account data. Import a .kerf project to work on a copy. The lab benchmark starts automatically. You can reopen it from Performance lab on the projects screen. You do not need an AI API key.
3. Let the run finish. Drag the slider to inspect each load. Choose Check selected load for a fresh independent calculation. Save results exports a local JSON report with timings, solver details and per-load comparisons. Kerf does not send benchmark reports anywhere.
4. Repeat with other heavy apps closed for a more representative timing. The first run can include compiler and operating system activity. Each run compares a single timed sample per method after warmup.

## Try it on a project

* Open Wall Shelf Bracket under Parts and products. Select Lab → Load sweep and choose a force range in percent of the design force. It accepts 2 to 40 samples for a single printed part with one force. Each sample keeps gravity and the original supports. The sweep does not edit the design.
* Open Pirate Ship Ride under Mechanisms. Select Lab → Build guide. Use the mouse to rotate, pan and zoom. Step through the parts, replay an insertion or move directly to Wire and Test. The active parts appear in teal. Amber and blue markers identify the start and end pins.
* Mark done advances to the next incomplete step. Flag issue leaves a step open. Test steps require your own observation. Progress stays with this project and design revision on this device. Save checklist exports a text copy. Step QR contains the current instruction as text, readable offline.

## What the numbers mean

The bracket comparison evaluates 3 to 12.5 kg in half-kilogram increments. Both methods use the same part, mesh settings and material. The faster method uses endpoint solutions as initial estimates for the intermediate loads. Each solve still checks the residual. A failed sample is a design limit, not a benchmark failure. The two methods should agree on each verdict. A sample is not a certified load rating.

The pendulum runs for 60 simulated seconds in 1 ms steps. The special solver applies only to independent ideal pivots under gravity. Other mechanisms retain the general constraint solver. This test measures CPU and WebAssembly performance. It does not benchmark GPU airflow.

The guide infers an assembly sequence from model geometry. Verify actual tool access, cable routing and fit. Review outstanding checks and perform physical tests before relying on any design.

## Rebuild from the test branch

Use Node 22.13 or newer and Python 3.10 or newer. Run `npm ci`, then `python scripts/build-lab.py`. The script checks the pinned Electron archive and writes release/Kerf-Lab-Windows-x64.zip. Use `--electron PATH` for an existing Windows x64 Electron zip. The regular desktop build keeps its normal profile and startup.
