// Builds the geometry core (crates/kerf-geom) and the finite element core (crates/kerf-fe), through crates/kerf-wasm,
// to WebAssembly and puts it where the app loads it from: src/geom/kerf_geom.wasm, and the same built with threads
// (src/geom/kerf_threads.wasm, which the analysis workers use where the page can share memory between workers), with
// src/geom/kerf_geom.json beside them recording which Rust sources they were built from. All are committed, so the
// app and its tests run without a Rust toolchain; tests/geomCore.test.ts fails when the Rust has changed since.
//
//   npm run geom            build and copy
//   npm run geom -- --check only say whether the committed builds are up to date (exit 1 when they are not)
//
// Needs Rust with the wasm32-unknown-unknown and wasm32-wasip1-threads targets
// (rustup target add wasm32-unknown-unknown wasm32-wasip1-threads).

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
/**
 * Built with WebAssembly's 128-bit vectors (every browser Kerf runs in has them): the finite element core's product
 * works two rows at a time with them (crates/kerf-fe/src/grid.rs, rows), giving the same numbers as without.
 */
const RUSTFLAGS = "-C target-feature=+simd128";
/** The build with threads may grow to WebAssembly's 4 GB (its memory is shared, so its largest size is fixed). */
const THREADS_RUSTFLAGS = "-C target-feature=+simd128 -C link-arg=--max-memory=4294967296";
const out = join(root, "src/geom/kerf_geom.wasm");
const outThreads = join(root, "src/geom/kerf_threads.wasm");
const stamp = join(root, "src/geom/kerf_geom.json");

/** A hash of everything the build reads: the crates' sources and manifests, and the lock file. */
export function sourcesHash() {
  const files = [join(root, "Cargo.toml"), join(root, "Cargo.lock")];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        if (name !== "target") walk(p);
      } else if (name.endsWith(".rs") || name === "Cargo.toml") files.push(p);
    }
  };
  walk(join(root, "crates"));
  const h = createHash("sha256");
  h.update(RUSTFLAGS);
  h.update("\0");
  h.update(THREADS_RUSTFLAGS);
  h.update("\0");
  for (const f of files.sort()) {
    h.update(relative(root, f).split("\\").join("/"));
    h.update("\0");
    // line endings as git stores them, so a Windows checkout hashes the same
    h.update(readFileSync(f, "utf8").replace(/\r\n/g, "\n"));
    h.update("\0");
  }
  return h.digest("hex");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const sources = sourcesHash();
  if (process.argv.includes("--check")) {
    let built = "";
    try {
      built = JSON.parse(readFileSync(stamp, "utf8")).sources;
    } catch {
      /* no stamp: not built */
    }
    if (built !== sources) {
      console.error("src/geom/kerf_geom.wasm was built from other Rust sources than the ones here: run `npm run geom`.");
      process.exit(1);
    }
    console.log("src/geom/kerf_geom.wasm is up to date.");
  } else {
    execFileSync("cargo", ["build", "--release", "--target", "wasm32-unknown-unknown", "-p", "kerf-wasm"], { cwd: root, stdio: "inherit", env: { ...process.env, RUSTFLAGS } });
    copyFileSync(join(root, "target/wasm32-unknown-unknown/release/kerf_wasm.wasm"), out);
    execFileSync("cargo", ["build", "--release", "--target", "wasm32-wasip1-threads", "-p", "kerf-wasm"], { cwd: root, stdio: "inherit", env: { ...process.env, RUSTFLAGS: THREADS_RUSTFLAGS } });
    copyFileSync(join(root, "target/wasm32-wasip1-threads/release/kerf_wasm.wasm"), outThreads);
    writeFileSync(stamp, JSON.stringify({ sources }, null, 2) + "\n");
    console.log(`src/geom/kerf_geom.wasm: ${statSync(out).size} bytes, src/geom/kerf_threads.wasm: ${statSync(outThreads).size} bytes`);
  }
}
