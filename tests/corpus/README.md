# Known-good and known-bad designs

Each `.kerf` file here is a small design an engineer would either pass or send back, with what the checks must say
about it. They are scored against every check the app runs (`tests/helpers/fullcheck.ts`), so a change to any check
shows up here as a case it now gets right or wrong.

- `npx vitest run tests/corpus`: every case must come out right, and every case marked `known:` must still come out
  wrong.
- `npx tsx scripts/corpus.mts`: the score, as a table by kind, with a line for each case the checks get wrong.
  `--json out.json` writes each case's result; `--compare a.json b.json` says what changed between two runs (this
  checkout and a released one: the script's header says how to score a release).

## A case

The comment lines at the top of the file say what it is:

```
// A screw 5 mm longer than its tapped hole is deep
// truth: bad
// why: the screw bottoms out before its head reaches the plate, so the plate is not clamped.
// expect: fail interference parts=screw,block /bottoms out/
```

- The first plain comment says what the design is.
- `truth: good` or `truth: bad`: would an engineer pass it?
- `why:` what an engineer would say about it, in a sentence or two (several `why:` lines are joined).
- `expect: <status> <category> [parts=a,b] [/regex/]`: a finding the checks must make. A bad case needs at least one.
- `never: <status> <category> [parts=a,b] [/regex/]`: a finding the checks must not make. A good case usually has
  `never: fail|warn *` (nothing wrong at all) or, where other kinds of check have their say, one scoped to its kind,
  such as `never: fail|warn electrical`.
- `known:` the checks get this case wrong today, and why. The case stays in the score as wrong; the tests fail once
  it comes out right, so the line is taken out and the score moves.
- `wiring: true` also runs the mount and cable checks, which are slower.

In a matcher, the status is one of `pass`, `fail`, `warn`, `pending`, `info`, several joined with `|`, or `*`; the
category is one of the report's categories or `*`; `parts=` names parts the finding must be about, each of them (a
part matches its copies, `screws#2`, its bodies, `ctrl.parts`, and its split pieces, `base_1`); the regex is matched,
ignoring case, against the finding's title, detail and fix together.

## Adding a case

Put it in the folder of the kind of check it is for, or a new folder for a new kind (with a `<kind>.test.ts` like
the others). Keep it small and real: real parts, real sizes, one thing wrong in a bad case. Write the truth first,
from what an engineer would say, then run it (`npx tsx scripts/corpus.mts <kind>`). When the checks disagree, look
hard at which is right before changing either: about half the time it is the case.
