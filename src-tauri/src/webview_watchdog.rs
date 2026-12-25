//! Notices a webview that has stopped running and offers a restart.
//!
//! The panic hook only sees Rust. A dead or wedged web process leaves a blank
//! window with a perfectly healthy backend, so nothing else in the app can tell.
//! The frontend beats every few seconds; this thread watches for the beats to
//! stop. The offer is a native dialog because the webview is the thing that broke.
//!
//! A false positive is worse than a late answer, so a stale beat alone proves
//! nothing:
//! - Hidden, minimized or devtools-open windows are not judged: browsers throttle
//!   timers in the first two and a breakpoint looks exactly like a hang.
//! - A long gap between this thread's own ticks means the machine slept or the
//!   whole process stalled, so the clock restarts. Both clocks are checked,
//!   because a monotonic clock stops during suspend on Linux and not on Windows.
//! - Before offering anything, it asks the webview directly with `eval`. That
//!   answers for a page whose timers were throttled by being occluded, which
//!   `is_visible` can't see.
//!
//! The frontend's first beat arms it, so a slow start is never judged. One offer
//! per stall: choosing Wait stays chosen until a beat is seen again.
//!
//! If the main thread itself is wedged the dialog can't appear either; the panic
//! hook and the OS's own "not responding" handling are all that's left there.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use tauri::{AppHandle, Manager, State};

const TICK_MS: u64 = 5_000;
const STALE_MS: u64 = 45_000;
const PROBE_WAIT_MS: u64 = 15_000;

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
enum Action {
    None,
    Probe,
    Offer,
}

#[derive(Debug, Default)]
struct Tracker {
    last_beat: Option<u64>,
    probed_at: Option<u64>,
    offered: bool,
}

impl Tracker {
    fn beat(&mut self, now: u64) {
        self.last_beat = Some(now);
        self.probed_at = None;
        self.offered = false;
    }

    /// `gap` is the larger of the monotonic and wall-clock time since the last tick.
    fn tick(&mut self, now: u64, gap: u64, judged: bool) -> Action {
        let Some(last) = self.last_beat else {
            return Action::None;
        };
        if !judged || gap > TICK_MS * 3 {
            // Keeps `offered`: a stall the user already answered is still the
            // same stall, and only a beat ends it.
            self.last_beat = Some(now);
            self.probed_at = None;
            return Action::None;
        }
        if self.offered || now.saturating_sub(last) < STALE_MS {
            return Action::None;
        }
        match self.probed_at {
            None => {
                self.probed_at = Some(now);
                Action::Probe
            }
            Some(at) if now.saturating_sub(at) >= PROBE_WAIT_MS => {
                self.offered = true;
                Action::Offer
            }
            Some(_) => Action::None,
        }
    }
}

pub struct Watchdog {
    started: Instant,
    tracker: Mutex<Tracker>,
}

impl Watchdog {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            started: Instant::now(),
            tracker: Mutex::new(Tracker::default()),
        })
    }

    fn now(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }
}

#[tauri::command]
pub fn webview_heartbeat(state: State<'_, Arc<Watchdog>>) {
    let now = state.now();
    if let Ok(mut t) = state.tracker.lock() {
        t.beat(now);
    }
}

const PROBE_SCRIPT: &str = "window.__TAURI_INTERNALS__.invoke('webview_heartbeat')";

pub fn start(app: AppHandle, dog: Arc<Watchdog>) {
    std::thread::spawn(move || {
        let mut last_mono = dog.now();
        let mut last_wall = SystemTime::now();
        loop {
            std::thread::sleep(Duration::from_millis(TICK_MS));
            let Some(win) = app.get_webview_window("main") else {
                continue;
            };
            let now = dog.now();
            let wall = SystemTime::now();
            let wall_gap = wall
                .duration_since(last_wall)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(u64::MAX);
            let gap = now.saturating_sub(last_mono).max(wall_gap);
            last_mono = now;
            last_wall = wall;

            let judged = win.is_visible().unwrap_or(false)
                && !win.is_minimized().unwrap_or(true)
                && !win.is_devtools_open();
            let action = match dog.tracker.lock() {
                Ok(mut t) => t.tick(now, gap, judged),
                Err(_) => Action::None,
            };
            match action {
                Action::None => {}
                Action::Probe => {
                    let _ = win.eval(PROBE_SCRIPT);
                }
                Action::Offer => offer_restart(&app),
            }
        }
    });
}

fn offer_restart(app: &AppHandle) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let _ = crate::config::append_audit("webview.unresponsive");
    let handle = app.clone();
    app.dialog()
        .message(
            "The Gitsktop window has stopped responding, though the app is still running.\n\n\
             Restarting reloads the window. Git operations already running in a terminal are \
             not affected.",
        )
        .title("Gitsktop isn't responding")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Restart".into(),
            "Wait".into(),
        ))
        .show(move |restart| {
            if restart {
                let _ = crate::config::append_audit("webview.restart");
                handle.restart();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    const T: u64 = TICK_MS;

    fn armed() -> Tracker {
        let mut t = Tracker::default();
        t.beat(0);
        t
    }

    /// Ticks from `from` until `to`, returning the actions that weren't None.
    fn run(t: &mut Tracker, from: u64, to: u64, judged: bool) -> Vec<(u64, Action)> {
        let mut out = vec![];
        let mut now = from;
        while now < to {
            now += T;
            let a = t.tick(now, T, judged);
            if a != Action::None {
                out.push((now, a));
            }
        }
        out
    }

    #[test]
    fn nothing_happens_before_the_first_beat() {
        let mut t = Tracker::default();
        assert!(run(&mut t, 0, 600_000, true).is_empty());
    }

    #[test]
    fn steady_beats_never_probe() {
        let mut t = armed();
        let mut now = 0;
        for _ in 0..100 {
            now += T;
            t.beat(now);
            assert_eq!(t.tick(now, T, true), Action::None);
        }
    }

    #[test]
    fn a_stall_probes_then_offers_once() {
        let mut t = armed();
        let acts = run(&mut t, 0, 600_000, true);
        assert_eq!(acts.len(), 2);
        assert_eq!(acts[0], (STALE_MS, Action::Probe));
        assert_eq!(acts[1], (STALE_MS + PROBE_WAIT_MS, Action::Offer));
    }

    #[test]
    fn a_probe_answer_cancels_the_offer() {
        // An occluded window with throttled timers still answers eval.
        let mut t = armed();
        assert_eq!(run(&mut t, 0, STALE_MS, true).len(), 1);
        t.beat(STALE_MS + T);
        assert!(run(&mut t, STALE_MS + T, STALE_MS + 2 * T, true).is_empty());
    }

    #[test]
    fn a_hidden_window_is_never_judged_even_for_hours() {
        let mut t = armed();
        assert!(run(&mut t, 0, 3_600_000 * 8, false).is_empty());
    }

    #[test]
    fn showing_a_hidden_window_restarts_the_clock() {
        let mut t = armed();
        run(&mut t, 0, 3_600_000, false);
        // Shown again: a full stale period must pass before anything happens.
        let acts = run(&mut t, 3_600_000, 3_600_000 + STALE_MS - T, true);
        assert!(acts.is_empty());
    }

    #[test]
    fn waking_from_sleep_restarts_the_clock() {
        let mut t = armed();
        // Eight hours asleep arrives as one tick with a huge gap.
        let woke = 8 * 3_600_000;
        assert_eq!(t.tick(woke, woke, true), Action::None);
        assert!(run(&mut t, woke, woke + STALE_MS - T, true).is_empty());
    }

    #[test]
    fn a_suspend_the_monotonic_clock_missed_still_counts_as_sleep() {
        // now barely moved, as CLOCK_MONOTONIC does across a Linux suspend, and
        // the gap passed in carries the wall clock's jump.
        let mut t = armed();
        assert_eq!(t.tick(T, 3_600_000, true), Action::None);
        assert_eq!(t.last_beat, Some(T));
    }

    #[test]
    fn a_new_stall_after_recovery_can_offer_again() {
        let mut t = armed();
        run(&mut t, 0, 600_000, true);
        t.beat(600_000);
        let acts = run(&mut t, 600_000, 1_200_000, true);
        assert_eq!(acts.len(), 2);
        assert_eq!(acts[1].1, Action::Offer);
    }

    #[test]
    fn waiting_stays_chosen_across_a_hide() {
        let mut t = armed();
        run(&mut t, 0, 600_000, true);
        run(&mut t, 600_000, 700_000, false);
        assert!(run(&mut t, 700_000, 1_400_000, true).is_empty());
    }
}
