# Timing the app on a real graphics card

How long Kerf takes on a given computer differs most in the 3D view: a shader that one graphics card builds in
20 ms takes another several seconds, and a headless test in the cloud has no graphics card at all. `measure.cjs`
runs a production build of the app in a real browser window on the computer in front of you and writes down:

- how long a design takes to open and check from cold, and after a one-part edit, the same edit undone, and an
  edit that rebuilds 14 parts
- frame times while the view is turned, with and without a section, and while an edit's checks run
- every stop of the page of 100 ms or more, by what the app was doing (the app's own freeze record, `src/app/stalls.ts`)
- every call into the graphics card that waited 8 ms or more (shader builds, read-backs)

The robot dog (`designs/robot-dog.kerf`, 560 solids) is the design the v2 plan's targets are set on: its full
checks in 6 s or less from cold and in 0.3 s or less after a one-part edit.

## Use

A production build has no way in from outside, so the build that is measured gets a handle first. Do this in a
throwaway checkout or worktree, never one with work in it:

```
node bench/hook.cjs .                     # a few lines in src/main.tsx and src/ui/Viewport.tsx (git checkout src/main.tsx src/ui/Viewport.tsx undoes it)
npx vite build
npx vite preview --port 5302 --strictPort
```

Then, from a folder that has `playwright-core` (or `playwright`) installed:

```
node bench/measure.cjs http://localhost:5302/ bench/designs/robot-dog.kerf out.json new
```

On Windows it drives the installed Microsoft Edge in a window (Direct3D through ANGLE, as the desktop app does);
elsewhere a bundled Chromium with software graphics, or none with `NOGL=1`. Leave the window alone while it runs.

Every run starts with an empty browser profile, so every shader is built from nothing, as on the first start
after an update. With `PROFILE=<folder>` the browser keeps its files in that folder: run twice, and the second
run has the shaders the first one built.

The waits it writes down are those in the graphics calls known to wait (a shader's state, a read back, a draw).
With `GLALL=1` it times every graphics call there is, to find a wait in one that is not on that list; this costs
a few milliseconds a frame, so frame times from such a run are not to be compared with the others.

`CPUPROFILE="open,edit one part"` records a CPU profile of the page over those phases (the names in the output),
saves each beside the results, and prints where the time went: over the whole phase, and in each of its longest
stretches without a break. A stop inside a graphics call shows under that call's name. Make the build for such a
run with `npx vite build --minify false`, so the functions keep their names; its times are a little slower than
the shipped build's, so use it to find what a stop is, not how long it is. The engine's own account of a check
run is in the timings as `checkSteps`: what its time went on, step by step.

The view hands the graphics card a few shader builds at a time (`src/ui/viewport/render/shaderQueue.ts`), so the
card's driver does not take every processor thread while a design opens: fewer while the design is being built or
checked, more once it is. `ATONCE=<n>` tries another number for both, `ATONCE=<n>,<m>` one for each, and
`ATONCE=all` hands over everything at once, as before there was a queue. `ONLY=open` stops after the open: first
opens with an empty profile take minutes each, and are what this is compared on. Every build the card finished is
in the results (`shaderBuilds.built`: what it was of, when it went to the card, how long it took), and the account
adds them up by kind of shader. With one or two at once a build's time is close to what it costs the processor;
side by side they slow each other. Each "waiting for the graphics card" notice is listed with when it went up, so
the end of the first is when the first whole picture was shown. Parts of every finish share one shader
(`kerf.debug.oneShader`); `ONESHADER=0` gives each mix of clear coat, sheen and grain its own again, to compare.

The code editor is hidden unless its tab is open, and does nothing while it is. `CODE=1` opens the tab before the
edits, to time them with the design's text on show.

Frame times are held to the screen's refresh: on a 60 Hz screen no frame is shorter than 16.7 ms however little it
takes. `UNCAPPED=1` draws frames as fast as they can be drawn, so a frame of 8.3 ms or less (the orbit target, 120
frames a second) shows as it is; time the checks without it, since frames drawn flat out take processor time from
them. `ONLY=orbit` stops after the design is open and the view has been turned. `ORBITTRACE=1` traces the turn and
says how busy, a frame, the page's main thread was (and the view's own frames within it) and Chrome's threads that
drive the graphics card (with the part of that in swapping and presenting pictures, where they wait on the card when
it is behind): a frame over its target is so the page's work, Chrome's work for the card, or the card's own. For each
of those threads it also says what the time went in (`byName`: each kind of span less what ran within it, so
`FunctionCall` is the page's script and most of the rest is Chrome's own style, layout, paint and commit). The trace
costs a little, so time the frames themselves without it.

Every run also says, before the turn, whether the 3D view had gone to sleep (and else what kept it awake, as
`awake.cjs` reads it off the view), whether the lots' outlines and the decorations were drawn together; and for the
turn, how often the copies were sorted again and how many draws a frame took.

## Hovering and handles

`ONLY=handles` opens the design, then moves the pointer over its parts in rows across the view, and then picks a
part near the middle and drags its move arrow and its turn ring, the handles stage's targets: a hover answered within
a frame at 120 Hz (8.3 ms), and drags at 120 frames a second with the model built again once, when the drag is let
go. For the hover it gives how long the page's pointer handlers took for each move (the hover's ray is cast in
them), and for each change of the part hovered how long from the pointer event to the end of the frame that drew it
(`eventToFrameShownMs`) and that frame's work with the handlers'. For each drag, the gaps between frames, the 3D
view's work in each, and how often the design's text and model changed while dragging and after letting go (0 and 1
when the drag only poses the parts). Use `UNCAPPED=1` for what the work allows, and leave it off for what a person
sees on that screen. `MOVES=<n>` makes fewer moves, to try the script where frames take a second (the cloud).

## Photoreal: how soon the picture is clean

`photoreal.cjs` times the photoreal view on the same hooked build. It pins the 3D view at 2560 x 1440 (`SIZE=<w>x<h>`
for another) with the design's camera (`designs/robot-arm.camera.json` beside `designs/robot-arm.kerf`, the design
the plan's photoreal target is set on: a clean 1440p picture in 3 s or less), and lets the view rest until the path
tracer has been made ahead of time and has taken in the model, as it is in the app for anyone who has switched
photoreal on in the last 30 days (`FIRST=1` times a first switch-on instead, where the model is taken in when it is
switched on). Then it switches photoreal on with the view's button and
writes down when each sample came in, what the view did on the way and every stop of the page, until the picture is
finished. Then it does it again holding the tracer at 0, 1, 2, 4, ... samples, takes a picture of what is on the
screen at each, and scores each picture against the finished one by FLIP (`tests/looks/flip.mjs`). A picture within
0.02 of the finished one (the picture tests' limit for two pictures that look the same) counts as clean.

```
node bench/photoreal.cjs http://localhost:5302/ bench/designs/robot-arm.kerf photo-arm new
```

It writes `photo-arm.json` and the pictures (`photo-arm-n0000.png` is the live preview, before the first sample).

To compare two versions, build each in its own worktree on its own port and run them turn about.

## The interface: panels, settings and the command bar

`ui.cjs` times what the interface does when it is asked for something, on the same hooked build with a design
open: each tab of the side panels opened from another one, the settings window, the command bar (Ctrl+K) and each
key typed into it. For each it writes how long from the click or key to the next picture on the screen, to the
first and to the last change it made shown, the frames drawn and dropped on the way, and every stop of the page.

```
node bench/ui.cjs http://localhost:5302/ bench/designs/robot-dog.kerf ui.json new
```

`UNCAPPED=1` as for `measure.cjs`; `WORDS=<a,b,...>` the words typed into the command bar (motor,battery,checks);
`TABS=<a,b,...>` only those tabs. Before it starts it waits for the 3D view to go to sleep (2 minutes at most), and says
what kept it awake when it did not; `photoreal.cjs` does the same. `CPUPROFILE=<a,b,...>` profiles the page while each
of those opens (a tab's id, `settings`, `commandbar`) or over all the keys typed (`keys`): each profile is saved beside
the results (open it in the browser's DevTools, Performance) and put after the account by function, with its longest
busy stretches (`STRETCH=<ms>`, 30). Profiling slows the page: time without it. `KEYTRACE=1` traces all the keys
typed and puts where the page's threads spent their time, by name, a key (script, laying out, painting and layering the
page, the graphics card's threads), after the keys' timings.

Why the 3D view's picture started again: `CAUSES=<a,b,...>` (tab ids, or `all`) in `ui.cjs`, from each of those tabs'
click to 2 s after, and `CAUSES=1` in `photoreal.cjs`, over the first seconds after switching on (`ONSECS`, 8). Each
time it started again it lists what was marked changed since, and by whom (`causes.cjs`: method names survive the
minifying), the design's meshes and stage, rounded edges arriving, the sky map drawn, and frames with a draw left
out of them because the shader gate met a material it had not been handed (what it was drawn with).

## What a shader costs to build

`shadercost.cjs` finds which piece of the parts' shader a graphics card takes its time over. It opens a design in
the same hooked build, keeps the text of every shader of the parts the view asks for, and then has the card build
them one at a time in a page with nothing else going on: each as it is, and the first of them with one piece of
Kerf's additions taken out each time (the finish detail, the making marks, the noise, the widths taken with
`fwidth`, and so on). The time a build loses when a piece is gone is what that piece costs. One line puts the
noise back to how it was worked out before its values were read from a block of them (a hash for each corner),
which is what that change saved: on an RX 7800 XT the noise was 1.3 s of the 1.9 s a build took.

```
node bench/shadercost.cjs http://localhost:5302/ bench/designs/robot-dog.kerf cost.json
```

It also writes the first shader's text beside the results (`cost.frag`, `cost.vert`). With software graphics the
times mean nothing; run it on the card in question.

## The wind tunnel on the graphics card

`aero.cjs` runs the airflow solver in the browser's WebGPU on cases whose drag is known, and writes how close each
came, the steps it took, and for each level of the tunnel (the coarse outer one, the close-up box) how long it ran
and how many million cell updates a second the card managed. It needs no build of the app: it builds its own page
(`aero-page.ts`) with the repository's esbuild, so run it from the repository, with `playwright-core` where Node
finds it, as above:

```
node bench/aero.cjs aero.json sphere:1e4:standard sphere:1e5:standard sphere:200:standard:2e6
```

Each case is `<case>:<Reynolds number>:<quality>[:<cells in the close-up box>]`. A sphere's drag is compared with
Clift, Grace and Weber's correlation of the measured data, as `scripts/aero/validate.ts` does on the CPU in Node.
`ahmed25` and `ahmed35` are the Ahmed car body with its rear slant at 25° or 35°, at 60 m/s on a fixed floor as Ahmed,
Ramm and Faltin measured it (the Reynolds number is ignored: give 0), compared with their drag without the stilts.
`WALL=0` runs without the wall model, `HALF=0` with 32-bit lattices on the card, `MINUTES=<n>` stops a case after n
minutes (30). With software WebGPU (a bundled Chromium elsewhere than Windows) the answers are right but every step
takes a tenth of a second: use it to check a change, not to time it.
