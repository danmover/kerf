//! A few threads kept waiting for work, so the solve's products and smoothing can be split across cores each time they
//! run. Each piece of work is split so that every number is still summed in the order the single-threaded code sums
//! it (grid.rs says how for each), so the answers are the same to the last bit however many threads there are.
//!
//! One pool for the process (the WebAssembly module has one per instance), set with `set_threads`; with one thread,
//! or where threads cannot start (WebAssembly without them), everything runs on the caller as before.

use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::thread::JoinHandle;

/// The work each thread runs, as a raw pointer so it can be lent to the threads for the length of one `run`.
#[derive(Clone, Copy)]
struct Job(*const (dyn Fn(usize) + Sync));
// SAFETY: the closure is Sync, and `run` does not return (so it outlives every use) until every thread is done with it
unsafe impl Send for Job {}

struct State {
    job: Option<Job>,
    /// bumped for each job, so a thread runs each one once
    round: u64,
    /// threads still running the current job
    left: usize,
    /// threads that have started
    started: usize,
    stop: bool,
}

struct Shared {
    state: Mutex<State>,
    go: Condvar,
    done: Condvar,
}

pub struct Pool {
    shared: Arc<Shared>,
    threads: Vec<JoinHandle<()>>,
}

fn lock(m: &Mutex<State>) -> MutexGuard<'_, State> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Pool {
    /// `n` threads in all, the caller of `run` being one: n − 1 are started (fewer where they cannot be). Waits until
    /// they are running: in WebAssembly a thread starts in a worker of the page's, and should one never start, a job
    /// would wait for it for ever; so where they have not all started within a few seconds, the pool has none.
    pub fn new(n: usize) -> Pool {
        let shared = Arc::new(Shared { state: Mutex::new(State { job: None, round: 0, left: 0, started: 0, stop: false }), go: Condvar::new(), done: Condvar::new() });
        let mut threads = Vec::new();
        for i in 1..n.max(1) {
            let sh = shared.clone();
            match std::thread::Builder::new().stack_size(1 << 20).spawn(move || worker(sh, i)) {
                Ok(h) => threads.push(h),
                Err(_) => break,
            }
        }
        let all = threads.len();
        let (s, _) = shared
            .done
            .wait_timeout_while(lock(&shared.state), std::time::Duration::from_secs(5), |s| s.started < all)
            .unwrap_or_else(|e| e.into_inner());
        if s.started < all {
            drop(s);
            lock(&shared.state).stop = true;
            shared.go.notify_all();
            // (not joined: one that never starts would never end; those that start see the stop and end)
            threads.clear();
        } else {
            drop(s);
        }
        Pool { shared, threads }
    }

    /// How many threads run each job, the caller's included.
    pub fn size(&self) -> usize {
        self.threads.len() + 1
    }

    /// f(i) on every thread i (0 on the caller), returning once all are done.
    pub fn run(&self, f: &(dyn Fn(usize) + Sync)) {
        if self.threads.is_empty() {
            f(0);
            return;
        }
        // SAFETY: only the lifetime is changed; the threads drop their use of it before this returns (below)
        let job = Job(unsafe { std::mem::transmute::<*const (dyn Fn(usize) + Sync + '_), *const (dyn Fn(usize) + Sync + 'static)>(f as *const _) });
        {
            let mut s = lock(&self.shared.state);
            s.job = Some(job);
            s.round += 1;
            s.left = self.threads.len();
            self.shared.go.notify_all();
        }
        f(0);
        let mut s = lock(&self.shared.state);
        while s.left > 0 {
            s = self.shared.done.wait(s).unwrap_or_else(|e| e.into_inner());
        }
        s.job = None;
    }
}

fn worker(sh: Arc<Shared>, i: usize) {
    let mut seen = 0u64;
    {
        let mut s = lock(&sh.state);
        s.started += 1;
        sh.done.notify_all();
    }
    loop {
        let job = {
            let mut s = lock(&sh.state);
            while s.round == seen && !s.stop {
                s = sh.go.wait(s).unwrap_or_else(|e| e.into_inner());
            }
            if s.stop {
                return;
            }
            seen = s.round;
            s.job
        };
        if let Some(Job(f)) = job {
            // SAFETY: `run` keeps the closure alive until `left` reaches 0, which happens only after this call
            unsafe { (*f)(i) };
        }
        let mut s = lock(&sh.state);
        s.left -= 1;
        if s.left == 0 {
            sh.done.notify_all();
        }
    }
}

impl Drop for Pool {
    fn drop(&mut self) {
        lock(&self.shared.state).stop = true;
        self.shared.go.notify_all();
        for h in self.threads.drain(..) {
            let _ = h.join();
        }
    }
}

/// The process's pool, and a lock that keeps one job at a time on it (callers on several threads, as tests are).
fn global() -> &'static Mutex<Option<Pool>> {
    static POOL: OnceLock<Mutex<Option<Pool>>> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(None))
}

/// Run the solve on `n` threads from now on (1: on the caller alone). Returns how many it has.
pub fn set_threads(n: usize) -> usize {
    let mut g = global().lock().unwrap_or_else(|e| e.into_inner());
    *g = None;
    if n > 1 {
        *g = Some(Pool::new(n));
    }
    g.as_ref().map_or(1, |p| p.size())
}

/// How many threads the solve runs on.
pub fn threads() -> usize {
    global().lock().unwrap_or_else(|e| e.into_inner()).as_ref().map_or(1, |p| p.size())
}

/// f(i) for i in 0..n on the pool's threads (or on the caller alone), where n is the pool's size at the time: the
/// caller passes the number it split the work for, and when the pool has another size, the pieces still all run, on
/// the caller, in order.
pub fn each(n: usize, f: &(dyn Fn(usize) + Sync)) {
    let g = global().lock().unwrap_or_else(|e| e.into_inner());
    match g.as_ref() {
        Some(p) if p.size() == n && n > 1 => p.run(f),
        _ => {
            drop(g);
            for i in 0..n {
                f(i);
            }
        }
    }
}

/// A pointer to numbers that the threads of one job write, each to its own part (shared to make that possible).
pub struct Out<T = f64>(pub *mut T);
impl<T> Clone for Out<T> {
    fn clone(&self) -> Self {
        *self
    }
}
impl<T> Copy for Out<T> {}
// SAFETY: the parallel code below writes through it only where no other thread of the same job reads or writes
unsafe impl<T> Send for Out<T> {}
unsafe impl<T> Sync for Out<T> {}

impl<T> Out<T> {
    /// (a method, so a closure takes the whole Out, which may be shared, not just its pointer)
    #[inline(always)]
    pub fn at(&self) -> *mut T {
        self.0
    }
}
