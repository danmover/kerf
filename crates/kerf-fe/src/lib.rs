//! Kerf's finite element core: the solve under every strength, shaking and buckling study.
//!
//! Step 5.2 of Kerf v2 moves today's solver (src/analysis/fe/solver.ts and element.ts) here, number for number: the
//! TypeScript stays as the referee until both give the same answers, to a millionth. Plain Rust with no
//! dependencies, so the same code runs as WebAssembly inside today's app and natively, on every core, in the Rust
//! app.

pub mod band;
pub mod element;
pub mod flow;
pub mod grid;
pub mod path;
pub mod pool;
pub mod shell;
pub mod solve;
pub mod stress;
pub mod tet;
