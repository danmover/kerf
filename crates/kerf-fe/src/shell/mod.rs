//! Thin walls as shells: the triangle (element.rs), the sparse direct solve its equations need (sparse.rs) and a
//! model of a study's walls (model.rs).

pub mod element;
pub mod model;
pub mod sparse;

#[cfg(test)]
mod tests;
