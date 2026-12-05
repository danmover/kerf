//! Thin walls as shells: the triangle (element.rs), the sparse direct solve its equations need (sparse.rs) and a
//! model of a study's walls (model.rs), and the remesher that lays a wall's triangles to the study's size (remesh.rs).

pub mod element;
pub mod model;
pub mod remesh;
pub mod sparse;

#[cfg(test)]
mod large_tests;
#[cfg(test)]
mod tests;
