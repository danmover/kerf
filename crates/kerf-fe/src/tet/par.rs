//! The tet solve's loops split across the pool's threads (crate::pool). Every sum runs in fixed blocks, each block
//! summed in order and the blocks then added in order, and every scatter into shared nodes goes slab by slab (see
//! Tet10's slabs), so the answers are the same to the last bit on any number of threads. The blocks (and the slabs)
//! are handed out in turn as threads come for them, rather than a fixed share to each: a thread that starts late or
//! is held up a while leaves the rest to the others, and which thread does a block changes nothing in the answers.

use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

use crate::pool::{self, Out};

/// The length of a block of a sum.
pub const BLOCK: usize = 4096;

/// How many pieces work is split into now: the pool's threads.
#[inline]
pub fn pieces() -> usize {
    pool::threads().max(1)
}

/// f(a, b) over 0..n in blocks of up to `block` (each index's work its own), the blocks handed out in turn to the
/// threads. A browser runs a function in its quick first-tier code until it has run a while, then moves its later
/// calls (not the one running) to faster code: f called block by block, small blocks where each index is much work,
/// is moved within its first few calls.
pub fn ranges(n: usize, block: usize, f: &(dyn Fn(usize, usize) + Sync)) {
    // f kept a call of its own (not folded into the loop below, which would make the loop the one long call)
    let f = std::hint::black_box(f);
    let block = block.max(1);
    let p = pieces();
    if p <= 1 || n < 2 * BLOCK {
        let mut s = 0;
        while s < n {
            let e = (s + block).min(n);
            f(s, e);
            s = e;
        }
        return;
    }
    in_turn(p, n.div_ceil(block), &|k| f(k * block, ((k + 1) * block).min(n)));
}

/// f(k) for each k of 0..m on p threads (the pool's), each thread taking the next k as it comes for one.
pub fn in_turn(p: usize, m: usize, f: &(dyn Fn(usize) + Sync)) {
    let next = AtomicUsize::new(0);
    pool::each(p, &|_| loop {
        let k = next.fetch_add(1, Relaxed);
        if k >= m {
            break;
        }
        f(k);
    });
}

/// f(a, b) on this thread for blocks [a, b) of up to `block` over 0..n taken in turn from `next` (shared with the
/// other threads of a job, each with state of its own), each a call of its own (see ranges).
pub fn blocks_in_turn(next: &AtomicUsize, n: usize, block: usize, f: &mut dyn FnMut(usize, usize)) {
    let f = std::hint::black_box(f);
    let block = block.max(1);
    loop {
        let a = next.fetch_add(1, Relaxed).saturating_mul(block);
        if a >= n {
            break;
        }
        f(a, (a + block).min(n));
    }
}

/// f(s, e) over a..b on this thread, in blocks of up to `block`, each a call of its own (see ranges).
pub fn blocks(a: usize, b: usize, block: usize, f: &mut dyn FnMut(usize, usize)) {
    let f = std::hint::black_box(f);
    let mut s = a;
    while s < b {
        let e = (s + block.max(1)).min(b);
        f(s, e);
        s = e;
    }
}

/// Which of p pieces things keyed by node v go to (a scramble of v, without a division): for maps built on the
/// threads, each piece keeping the keys whose lowest node falls to it.
#[inline]
pub fn share(v: u32, p: usize) -> usize {
    (((v as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 32) * p as u64 >> 32) as usize
}

/// How many pieces to cut n things of work into: the threads, or one when there are too few things to share.
pub fn pieces_for(n: usize) -> usize {
    if n >= 2 * BLOCK {
        pieces()
    } else {
        1
    }
}

/// f(t) for each piece t of p: on the threads when there are more than one.
pub fn each_piece(p: usize, f: &(dyn Fn(usize) + Sync)) {
    if p > 1 {
        pool::each(p, f);
    } else {
        f(0);
    }
}

/// f(start, chunk) over y cut into one range a thread, each in blocks of BLOCK.
pub fn chunks<T: Send>(y: &mut [T], f: &(dyn Fn(usize, &mut [T]) + Sync)) {
    let n = y.len();
    let yo = Out(y.as_mut_ptr());
    ranges(n, BLOCK, &|a, b| {
        // SAFETY: the ranges are disjoint and inside y
        let c = unsafe { std::slice::from_raw_parts_mut(yo.at().add(a), b - a) };
        f(a, c);
    });
}

/// The sum over 0..n of f(a, b), each the sum of a block [a, b) of BLOCK, the blocks added in order.
pub fn sum(n: usize, f: &(dyn Fn(usize, usize) -> f64 + Sync)) -> f64 {
    let nb = n.div_ceil(BLOCK);
    if nb <= 1 {
        return if n == 0 { 0.0 } else { f(0, n) };
    }
    let mut part = vec![0.0; nb];
    let po = Out(part.as_mut_ptr());
    let p = pieces();
    // SAFETY: k < nb, and only the thread taking block k writes it
    let work = |k: usize| unsafe { *po.at().add(k) = f(k * BLOCK, ((k + 1) * BLOCK).min(n)) };
    if p > 1 {
        in_turn(p, nb, &work);
    } else {
        for k in 0..nb {
            work(k);
        }
    }
    let mut s = 0.0;
    for v in part {
        s += v;
    }
    s
}

pub fn dot(a: &[f64], b: &[f64]) -> f64 {
    sum(a.len(), &|s, e| {
        let mut t = 0.0;
        for i in s..e {
            t += a[i] * b[i];
        }
        t
    })
}

pub fn norm(a: &[f64]) -> f64 {
    dot(a, a).sqrt()
}

/// y = 0 where held.
pub fn mask(y: &mut [f64], held: &[bool]) {
    chunks(y, &|a, c| {
        for (k, v) in c.iter_mut().enumerate() {
            if held[a + k] {
                *v = 0.0;
            }
        }
    });
}
