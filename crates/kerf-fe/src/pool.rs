//! A few threads kept waiting for work, so the solve's products and smoothing can be split across cores each time they
//! run. Each piece of work is split so that every number is still summed in the order the single-threaded code sums
//! it (grid.rs says how for each), so the answers are the same to the last bit however many threads there are.
//!
//! One pool for the process (the WebAssembly module has one per instance), set with `set_threads`; with one thread,
//! or where threads cannot start (WebAssembly without them), everything runs on the caller as before.
//!
//! A solve hands its threads about ninety jobs an iteration. A thread asleep on a lock takes tens of microseconds to
//! wake (65 a job on four threads, a twentieth of an iteration of the big bracket), so one that has just finished a job
//! watches for the next for a while before it sleeps: then a job reaches it in a microsecond or two. That only pays
//! while each thread has a core to itself: where more threads run than there are cores, one waiting awake keeps the
//! core from a thread with work to do (threads that always waited awake made the core's tests, four files at once on
//! four cores, take four times as long).
//!
//! A thread waiting awake sees a job within microseconds of its handing out, unless it was taken off its core
//! meanwhile. That happens now and then on any computer (other threads of the program's, collecting garbage, say:
//! about ten times in a solve of the big bracket on four threads of four cores), but on one short of cores it happens
//! all the time: once threads see jobs LATE SEEN times within WITHIN, none waits awake for a while (`Shared::spin` goes
//! to 0, and each sleeps as soon as it has nothing to do, as it always did before): OFF_MIN, or twice as long as last
//! time when it happens again soon after they woke up, up to OFF_MAX.

use std::cell::UnsafeCell;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering::*};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// The work each thread runs, as a raw pointer so it can be lent to the threads for the length of one `run`.
#[derive(Clone, Copy)]
struct Job(*const (dyn Fn(usize) + Sync));

/// The longest a thread waits awake, in microseconds: the solve's jobs come at most a millisecond or so apart (a
/// thread that finished its part of a product early, a coarse solve), so its threads stay awake through a solve and
/// sleep between solves.
const SPIN_MAX: u32 = 2000;

/// A thread waiting awake that sees a job this many microseconds after it was handed out was taken off its core
/// meanwhile; when that happens SEEN times within WITHIN microseconds, none waits awake for OFF_MIN microseconds, or
/// twice the last time while they keep being taken off, up to OFF_MAX.
const LATE: u64 = 200;
const SEEN: u32 = 3;
const WITHIN: u64 = 50_000;
const OFF_MIN: u64 = 50_000;
const OFF_MAX: u64 = 1_000_000;

/// Counts of how the pool has done, for a look at where a solve's time goes: the jobs handed out, the times its threads
/// stopped waiting awake (one seen late), and the times a thread went to sleep until the next job.
static JOBS: AtomicU64 = AtomicU64::new(0);
static OFFS: AtomicU64 = AtomicU64::new(0);
static SLEEPS: AtomicU64 = AtomicU64::new(0);

/// The counts above so far.
pub fn counts() -> [u64; 3] {
    [JOBS.load(Relaxed), OFFS.load(Relaxed), SLEEPS.load(Relaxed)]
}

/// Seconds since the first call, where there is a clock to read (not in WebAssembly without WASI's, where reading the
/// time fails).
pub fn seconds() -> Option<f64> {
    #[cfg(all(target_arch = "wasm32", not(target_os = "wasi")))]
    return None;
    #[cfg(not(all(target_arch = "wasm32", not(target_os = "wasi"))))]
    {
        static EPOCH: OnceLock<Instant> = OnceLock::new();
        Some(EPOCH.get_or_init(Instant::now).elapsed().as_secs_f64())
    }
}

/// How many checks between readings of the clock while waiting awake: in WebAssembly a reading is a call out to the
/// page (a microsecond or so) and a check a few nanoseconds, so tens of microseconds apart; elsewhere a check waits a
/// while for the core (x86's pause) and the clock is cheap.
#[cfg(target_arch = "wasm32")]
const CHECKS: usize = 16384;
#[cfg(not(target_arch = "wasm32"))]
const CHECKS: usize = 1024;

/// Whether `ready` holds within `spin` microseconds (read as it goes), checked over and over (the clock only now and
/// then); with `spin` 0, whether it holds now.
#[inline]
fn spin_until(spin: &AtomicU32, ready: impl Fn() -> bool) -> bool {
    if spin.load(Relaxed) == 0 {
        return ready();
    }
    for _ in 0..256 {
        if ready() {
            return true;
        }
        std::hint::spin_loop();
    }
    let start = Instant::now();
    loop {
        for _ in 0..CHECKS {
            if ready() {
                return true;
            }
            std::hint::spin_loop();
        }
        if start.elapsed().as_micros() >= spin.load(Relaxed) as u128 {
            return ready();
        }
    }
}

struct Shared {
    /// bumped for each job, once `job` holds it, so a thread runs each one once
    round: AtomicU32,
    /// threads still running the current job
    left: AtomicUsize,
    /// the current job: written only while no thread runs one (before round is bumped, after left reaches 0)
    job: UnsafeCell<Option<Job>>,
    /// threads that have started
    started: AtomicUsize,
    stop: AtomicBool,
    /// how long a thread waits awake (µs) for the next job, or the caller for the others to finish one, before sleeping
    spin: AtomicU32,
    /// when (µs from epoch) the current job was handed out; when threads may wait awake again after one saw a job
    /// late, and when they last did; how long they last did not
    dispatched: AtomicU64,
    off_until: AtomicU64,
    on_since: AtomicU64,
    off_for: AtomicU64,
    /// the late jobs seen since late_from (µs from epoch)
    lates: AtomicU32,
    late_from: AtomicU64,
    epoch: Instant,
    /// threads asleep (or going to sleep) until the next job, and whether the caller sleeps until this one ends: who
    /// is to be woken, under `lock`
    sleepers: AtomicUsize,
    caller_asleep: AtomicBool,
    lock: Mutex<()>,
    go: Condvar,
    done: Condvar,
}

impl Shared {
    fn micros(&self) -> u64 {
        self.epoch.elapsed().as_micros() as u64
    }

    /// Counts a late job seen at `now`: whether it makes SEEN within WITHIN.
    fn late(&self, now: u64) -> bool {
        if now > self.late_from.load(Relaxed) + WITHIN {
            self.late_from.store(now, Relaxed);
            self.lates.store(1, Relaxed);
            return SEEN <= 1;
        }
        self.lates.fetch_add(1, Relaxed) + 1 >= SEEN
    }
}

// SAFETY: job is written only while no thread reads it (as said above); the rest is atomics and a lock
unsafe impl Sync for Shared {}
unsafe impl Send for Shared {}

pub struct Pool {
    shared: Arc<Shared>,
    threads: Vec<JoinHandle<()>>,
}

fn lock(m: &Mutex<()>) -> MutexGuard<'_, ()> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Pool {
    /// `n` threads in all, the caller of `run` being one: n − 1 are started (fewer where they cannot be). Waits until
    /// they are running: in WebAssembly a thread starts in a worker of the page's, and should one never start, a job
    /// would wait for it for ever; so where they have not all started within a few seconds, the pool has none.
    pub fn new(n: usize) -> Pool {
        let shared = Arc::new(Shared {
            round: AtomicU32::new(0),
            left: AtomicUsize::new(0),
            job: UnsafeCell::new(None),
            started: AtomicUsize::new(0),
            stop: AtomicBool::new(false),
            spin: AtomicU32::new(SPIN_MAX),
            dispatched: AtomicU64::new(0),
            off_until: AtomicU64::new(0),
            on_since: AtomicU64::new(0),
            off_for: AtomicU64::new(OFF_MIN),
            lates: AtomicU32::new(0),
            late_from: AtomicU64::new(0),
            epoch: Instant::now(),
            sleepers: AtomicUsize::new(0),
            caller_asleep: AtomicBool::new(false),
            lock: Mutex::new(()),
            go: Condvar::new(),
            done: Condvar::new(),
        });
        let mut threads = Vec::new();
        for i in 1..n.max(1) {
            let sh = shared.clone();
            match std::thread::Builder::new().stack_size(1 << 20).spawn(move || worker(sh, i)) {
                Ok(h) => threads.push(h),
                Err(_) => break,
            }
        }
        let all = threads.len();
        let g = lock(&shared.lock);
        let (g, _) = shared.done.wait_timeout_while(g, Duration::from_secs(5), |_| shared.started.load(SeqCst) < all).unwrap_or_else(|e| e.into_inner());
        drop(g);
        if shared.started.load(SeqCst) < all {
            shared.stop.store(true, SeqCst);
            let _g = lock(&shared.lock);
            shared.go.notify_all();
            // (not joined: one that never starts would never end; those that start see the stop and end)
            threads.clear();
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
        let sh = &*self.shared;
        // SAFETY: only the lifetime is changed; the threads drop their use of it before this returns (below)
        let job = Job(unsafe { std::mem::transmute::<*const (dyn Fn(usize) + Sync + '_), *const (dyn Fn(usize) + Sync + 'static)>(f as *const _) });
        let now = sh.micros();
        if sh.spin.load(Relaxed) == 0 && now >= sh.off_until.load(Relaxed) {
            sh.on_since.store(now, Relaxed);
            sh.spin.store(SPIN_MAX, Relaxed);
        }
        sh.dispatched.store(now, Relaxed);
        JOBS.fetch_add(1, Relaxed);
        // SAFETY: no thread runs a job now (the last one's left reached 0), so none reads it
        unsafe { *sh.job.get() = Some(job) };
        sh.left.store(self.threads.len(), SeqCst);
        sh.round.fetch_add(1, SeqCst);
        // a thread that has gone to sleep is woken (one that counts itself a sleeper after this sees the new round)
        if sh.sleepers.load(SeqCst) > 0 {
            let _g = lock(&sh.lock);
            sh.go.notify_all();
        }
        f(0);
        if !spin_until(&sh.spin, || sh.left.load(Acquire) == 0) {
            let mut g = lock(&sh.lock);
            sh.caller_asleep.store(true, SeqCst);
            while sh.left.load(SeqCst) != 0 {
                g = sh.done.wait(g).unwrap_or_else(|e| e.into_inner());
            }
            sh.caller_asleep.store(false, SeqCst);
        }
        // SAFETY: every thread is done with it
        unsafe { *sh.job.get() = None };
    }
}

fn worker(sh: Arc<Shared>, i: usize) {
    let mut seen = 0u32;
    {
        let _g = lock(&sh.lock);
        sh.started.fetch_add(1, SeqCst);
        sh.done.notify_all();
    }
    loop {
        // the next job: watched for a while, then slept for
        let awake = spin_until(&sh.spin, || sh.round.load(Acquire) != seen || sh.stop.load(Acquire));
        if !awake {
            let mut g = lock(&sh.lock);
            sh.sleepers.fetch_add(1, SeqCst);
            SLEEPS.fetch_add(1, Relaxed);
            while sh.round.load(SeqCst) == seen && !sh.stop.load(SeqCst) {
                g = sh.go.wait(g).unwrap_or_else(|e| e.into_inner());
            }
            sh.sleepers.fetch_sub(1, SeqCst);
        }
        if sh.stop.load(SeqCst) {
            return;
        }
        // (one round on from seen: the next is not started until this thread has run this one)
        seen = sh.round.load(Acquire);
        // seen late while awake: this thread was off its core (the module's doc)
        if awake {
            let now = sh.micros();
            if now > sh.dispatched.load(Relaxed) + LATE && sh.spin.load(Relaxed) != 0 && sh.late(now) {
                let last = sh.off_for.load(Relaxed);
                let off = if now < sh.on_since.load(Relaxed) + last { (2 * last).min(OFF_MAX) } else { OFF_MIN };
                sh.off_for.store(off, Relaxed);
                sh.off_until.store(now + off, Relaxed);
                sh.spin.store(0, Relaxed);
                OFFS.fetch_add(1, Relaxed);
            }
        }
        // SAFETY: set before the round was bumped, and kept until every thread is done with it
        if let Some(Job(f)) = unsafe { *sh.job.get() } {
            // SAFETY: `run` keeps the closure alive until `left` reaches 0, which happens only after this call
            unsafe { (*f)(i) };
        }
        if sh.left.fetch_sub(1, SeqCst) == 1 && sh.caller_asleep.load(SeqCst) {
            let _g = lock(&sh.lock);
            sh.done.notify_all();
        }
    }
}

impl Drop for Pool {
    fn drop(&mut self) {
        self.shared.stop.store(true, SeqCst);
        {
            let _g = lock(&self.shared.lock);
            self.shared.go.notify_all();
        }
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
