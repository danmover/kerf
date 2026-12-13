# Kerf Lab for Windows x64

This is an unsigned test build on codex/kerf-v2-performance-lab. It uses a separate local profile called Kerf Lab. Keep your normal installation and your original project files.

## Run the comparison

1. Extract the entire archive to a folder and open Kerf Lab.exe. Leave the resources folder and DLLs beside it.
2. The lab opens locally without sign-in. This profile is separate from all account data. Import a .kerf project to work on a copy. The lab benchmark starts automatically. You can reopen it from Performance lab on the projects screen. You do not need an AI API key.
3. Open the reference checks to see free fall, sliding friction, impact against a 1 mm wall, clearance around a block, copper voltage drop and motor power balance. These six small numerical checks run immediately.
4. Let the timed run finish. Drag the slider to inspect each load. Choose Check selected load for a fresh independent calculation. Save results exports a local JSON report with timings, solver details and per-load comparisons. Kerf does not send benchmark reports anywhere.
5. Repeat with other heavy apps closed for a more representative timing. The first run can include compiler and operating system activity. Each run compares a single timed sample per method after warmup.

## Set up your workspace

* Open My workspace from Projects or choose Lab → My workspace in a project. Start with Design for edges and a grid, Wire for cables, Build for parts or Present for an unobstructed product view. Press Escape or use the focus button near Find to reveal the panels. Switching task also leaves focus view.
* Choose your accent, theme and toolbar size. Pin up to three tools in the order you want them to appear. In a narrow window they move to the top of Lab. The Find box also opens these tools.
* Arrange panels, adjust lighting in Look, then save the current setup under a name. Use recalls it in any project on this device. Enter an existing name to update it. Undo reverses the last preset change, save or removal while the dialog is open. Detached windows return as floating panels. Each setup holds one task's layout. Project data, provider choices, credentials and path tracing remain separate.
* With no AI key or active conversation, Project tools links to the first issue, the planner and the tools the current design supports. A warning or pending check keeps the status from showing a green pass. Select the status to open the checks.
* The comparison runs by default. Clear Run benchmarks on launch in Performance lab or My workspace to open directly to your projects next time.

## Inspect finishes and lighting

* New Lab profiles start in Product lighting. Use Look → Lighting to compare the matte and mirror samples. Rotate the lights, change exposure or adjust the studio floor reflection without changing a part. A wood, pavement or concrete floor has its own finish.
* Look → Adjust opens the individual lights, background and floor. Look → Display has the grid, edges and quality controls. Press P in the main view for path tracing. It refines when the camera rests and starts off again on the next launch.
* In 3D connections, choose Finishes to see the original insulation colours and part finishes, then press it again to follow the highlighted route. The guide and connection views use a lighter renderer. Transparent covers are drawn without refraction so pin labels stay aligned. The main view includes the fine surface marks and traced reflections.

## Plan a project

* Use Plan build first on the home screen, or Lab → Build planner in an existing design. Record the purpose, environment, priorities, manufacturing process, workshop access, material and quantities. Loads and cycle counts describe requirements. Assign forces and supports separately in an analysis. Save and draft AI request prepares a message for you to review before sending. AI features require a configured provider.
* Choose Parts to require hardware in the brief or review an existing part. A requirement does not place geometry. Catalog swaps screen for changed connections and new electrical failures. Verify footprints, mounting and firmware before using a substitute. Stock screws must reach beyond the measured stack. Verify usable thread depth and clamping on the actual joint.
* Under Iterations, compare a parameter range, a part change, a past version or another project branch. For example, try the Wall Shelf Bracket parameter t from 6 to 10 mm with three samples. The 8 mm original appears once. Compare in 3D opens the split view. Keep as iteration opens a new branch and leaves the current one intact. Costs cover priced items left to buy in USD. Run analyses, simulations and wiring checks on the chosen design.

## Try it on a project

* Open Wall Shelf Bracket under Parts and products. Select Lab → Load sweep and choose a force range in percent of the design force. It accepts 2 to 40 samples for a single printed part with one force. Each sample keeps gravity and the original supports. The sweep does not edit the design.
* Open Pirate Ship Ride under Mechanisms. Select Lab → Build guide. Use the mouse to rotate, pan and zoom. Step through the parts, replay an insertion or move directly to Wire and Test. The active parts appear in teal. Amber and blue markers identify the start and end pins.
* Build → Wiring now starts in 3D when there are wired parts. Lab → 3D connections opens the same viewer. Select a cable and click its A or B card to focus the connector. Highlight draws the selected cable in turquoise. Switch it off for the real wire colours. Trace in model opens the live view. The schematic editor and printable diagram remain available.
* Mark done advances to the next incomplete step. Flag issue leaves a step open. Test steps require your own observation. Progress stays with this project and design revision on this device. Save checklist exports a text copy. Step QR contains the current instruction as text, readable offline.

## What the numbers mean

The bracket comparison evaluates 3 to 12.5 kg in half-kilogram increments. Both methods use the same part, mesh settings and material. The faster method uses endpoint solutions as initial estimates for the intermediate loads. Each solve still checks the residual. A failed sample is a design limit, not a benchmark failure. The two methods should agree on each verdict. A sample is not a certified load rating.

The pendulum runs for 60 simulated seconds in 1 ms steps. The special solver applies only to independent ideal pivots under gravity. Other mechanisms retain the general constraint solver. This test measures CPU and WebAssembly performance. It does not benchmark GPU airflow.

The guide infers an assembly sequence from model geometry. Straight insertion checks sample the meshes and can miss interference. Contact uses simplified bodies, points and finite time steps. Swept point checks assume linear relative travel during one step. Review tool access, fit and clearances on the real assembly.

Wire routes include moving loops when available. The viewer reports estimated copper drop and loss per conductor at the planned length. The 3% warning for one power conductor is a planning threshold. It does not include the return path or connectors. Inspect the whole circuit and verify the actual device ratings.

Firmware simulations include both direct DC gearmotor leads when the driver, routing, lengths and explicit gauges are known. Check the run assumptions and the motor lead loss plot. Other wiring and contacts remain ideal. The model excludes electrical noise, distributed wire temperature, connector heating and material fatigue. Validate the build with physical tests.

## Rebuild from the test branch

Use Node 22.13 or newer and Python 3.10 or newer. Run `npm ci`, then `python scripts/build-lab.py`. The script checks the pinned Electron archive and writes release/Kerf-Lab-Windows-x64.zip. Use `--electron PATH` for an existing Windows x64 Electron zip. The regular desktop build keeps its normal profile and startup.

For the universal Mac test build, use a Unix host with unzip and rcodesign (tested with 0.29.0). Run `python3 scripts/build-lab-mac.py`. It verifies both pinned Electron downloads, assembles the universal app, applies an ad-hoc signature and checks both slices of every executable. It writes release/Kerf-Lab-Offline-macOS-Universal.zip. Use `--runtime-dir PATH` for the downloaded runtime archives and `--rcodesign PATH` to choose the signing binary. This signing method provides no Apple Developer ID or notarization.

After one Lab web build, either script accepts `--package-only` to package the same dist/ for the second platform. Run the scripts in sequence because both regenerate the desktop staging folder.
