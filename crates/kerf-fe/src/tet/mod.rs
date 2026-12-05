//! Quadratic tetrahedra on a part's own shape (step 5.3 of Kerf v2): a mesher that fills a lattice to the part's
//! surface (`stuff`), on the surface's triangles (`surface`).

pub mod after;
pub mod amg;
pub mod current;
pub mod eigen;
pub mod error;
pub mod features;
pub mod heat;
pub mod heat_parts;
pub mod fx;
pub mod joined;
pub mod large;
pub mod par;
pub mod radiation;
pub mod smooth;
pub mod solve;
pub mod study;
pub mod stuff;
pub mod surface;
pub mod tet10;
pub mod walls;

#[cfg(test)]
mod contact_tests;
#[cfg(test)]
mod current_tests;
#[cfg(test)]
mod eigen_tests;
#[cfg(test)]
mod heat_parts_tests;
#[cfg(test)]
mod heat_tests;
#[cfg(test)]
mod large_tests;
#[cfg(test)]
mod radiation_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod walls_tests;
#[cfg(test)]
mod warm_tests;
