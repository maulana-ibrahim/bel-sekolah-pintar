//! Background music: plays the queue from Settings on its own thread and
//! speaker stream, next to the bell player in audio.rs. A bell pauses it
//! (lib.rs `ring_bell`) and only the user resumes it; it never comes back
//! on by itself. Sound previews (`play_sound_file`) leave it alone.

use crate::data::{AppData, LoopMode, MusicSchedule, Store};
use crate::sounds::SoundsDir;
use rodio::{Decoder, MixerDeviceSink, Player, Source};
use serde::{Deserialize, Serialize};
use std::{
    panic::{catch_unwind, AssertUnwindSafe},
    fs::File,
    sync::mpsc::{channel, RecvTimeoutError, Sender},
    thread,
    time::Duration,
};
use tauri::{AppHandle, Manager};

/// Imported music lives in `<AppData>/music`, apart from bell sounds.
pub struct MusicDir(pub SoundsDir);

/// What the UI (and, for the skipped variants, the backend) can ask the player.
#[derive(Deserialize, Debug, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Action {
    Status,
    /// Resume, or start the queue: at `index` if given, else from the top
    /// (skipping files that won't play).
    Play { index: Option<usize> },
    Pause,
    Next,
    Prev,
    Stop,
    Volume { volume: u8 },
    /// A music schedule starts the queue from the top and stops it at `end`
    /// ("YYYY-MM-DD HH:mm"). A bell in the same minute pauses it right after:
    /// the scheduler's BellPause follows on the same channel.
    #[serde(skip)]
    Start { end: Option<String> },
    /// A bell is about to ring.
    #[serde(skip)]
    BellPause,
    /// The scheduler's minute tick ("YYYY-MM-DD HH:mm"): ends a scheduled session that is over.
    #[serde(skip)]
    Minute(String),
    /// The file is about to be deleted: stop if it's the one playing.
    #[serde(skip)]
    Release(String),
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub enum PlayState {
    #[default]
    Stopped,
    Playing,
    Paused,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub state: PlayState,
    /// File name of the current track.
    pub track: Option<String>,
    pub pos_secs: f32,
    pub duration_secs: Option<f32>,
    /// Paused because a bell rang: stays paused until the user presses play.
    pub paused_by_bell: bool,
}

/// No reply channel = fire and forget (errors go to the log).
type Request = (Action, Option<Sender<Result<Status, String>>>);

pub struct Music(Sender<Request>);

impl Music {
    pub fn spawn(app: AppHandle) -> Self {
        let (tx, rx) = channel::<Request>();
        thread::spawn(move || {
            let mut player = Machine { app, track: None, by_bell: false, end: None };
            loop {
                match rx.recv_timeout(Duration::from_millis(250)) {
                    Ok((action, reply)) => {
                        let result = player.guarded(|p| p.handle(action)).map(|()| player.status());
                        match reply {
                            Some(reply) => drop(reply.send(result)),
                            None => {
                                if let Err(e) = result {
                                    crate::log(&format!("musik: {e}"));
                                }
                            }
                        }
                    }
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => break,
                }
                // Track finished: move on as the loop mode says. Checked after
                // every wake-up, so a stream of requests can't hold it back.
                if player.track.as_ref().is_some_and(|t| t.player.empty())
                    && let Err(e) = player.guarded(|p| p.advance(true))
                {
                    crate::log(&format!("musik berikutnya gagal: {e}"));
                }
            }
        });
        Self(tx)
    }

    /// Queues `action` without waiting. For bells and the scheduler: a busy
    /// or stuck music thread must never delay a bell.
    pub fn post(&self, action: Action) {
        let _ = self.0.send((action, None));
    }

    /// Runs `action` and returns the player's state after it.
    pub fn send(&self, action: Action) -> Result<Status, String> {
        let (reply, result) = channel();
        self.0
            .send((action, Some(reply)))
            .map_err(|_| "music thread stopped".to_string())?;
        result
            .recv_timeout(Duration::from_secs(10))
            .map_err(|_| "Perangkat audio tidak merespons.".to_string())?
    }
}

struct Track {
    // Never read: holding it keeps the speaker stream open.
    _sink: MixerDeviceSink,
    player: Player,
    name: String,
    /// Queue position when it started: where to go on if it leaves the queue.
    index: usize,
    duration: Option<f32>,
}

struct Machine {
    app: AppHandle,
    track: Option<Track>,
    by_bell: bool,
    /// "YYYY-MM-DD HH:mm" the current scheduled session stops at.
    end: Option<String>,
}

impl Machine {
    fn data(&self) -> AppData {
        self.app.state::<Store>().get()
    }

    /// A panic inside cpal/rodio (bad file, flaky driver) must not kill the thread.
    fn guarded(&mut self, f: impl FnOnce(&mut Self) -> Result<(), String>) -> Result<(), String> {
        catch_unwind(AssertUnwindSafe(|| f(self))).unwrap_or_else(|_| {
            self.stop();
            Err("Pemutar musik gagal (file rusak atau driver bermasalah).".into())
        })
    }

    fn handle(&mut self, action: Action) -> Result<(), String> {
        match action {
            Action::Status => {}
            // Keeps a scheduled session's stop time: resuming after a bell
            // must not make the music run past it.
            Action::Play { index } => match (&self.track, index) {
                (Some(t), None) => {
                    t.player.play();
                    self.by_bell = false;
                }
                (_, Some(i)) => self.play(i)?,
                (None, None) => self.play_or_skip(0)?,
            },
            Action::Pause => {
                if let Some(t) = &self.track {
                    t.player.pause();
                }
            }
            Action::BellPause => {
                if let Some(t) = &self.track
                    && !t.player.is_paused()
                {
                    t.player.pause();
                    self.by_bell = true;
                }
            }
            Action::Next => self.advance(false)?,
            Action::Prev => self.prev()?,
            Action::Stop => self.stop(),
            Action::Volume { volume } => {
                if let Some(t) = &self.track {
                    t.player.set_volume(f32::from(volume.min(100)) / 100.0);
                }
            }
            Action::Start { end } => {
                self.play_or_skip(0)?;
                self.end = end;
            }
            Action::Minute(now) => {
                if session_over(self.end.as_deref(), &now) {
                    self.stop();
                }
            }
            Action::Release(name) => {
                if self.track.as_ref().is_some_and(|t| t.name == name) {
                    self.stop();
                }
            }
        }
        Ok(())
    }

    /// Starts queue entry `index` from its beginning. On failure the current
    /// track keeps playing.
    fn play(&mut self, index: usize) -> Result<(), String> {
        let data = self.data();
        let name = data
            .settings
            .music
            .queue
            .get(index)
            .ok_or("Antrean musik kosong.")?
            .clone();
        let path = self.app.state::<MusicDir>().0.path(&name)?;
        // One decoder gives both the sound and its length.
        let file = File::open(&path).map_err(|e| format!("File musik tidak bisa dibuka: {e}"))?;
        let decoder = Decoder::try_from(file).map_err(|e| format!("File musik tidak bisa diputar: {e}"))?;
        let duration = decoder.total_duration().map(|d| d.as_secs_f32());
        let sink = crate::audio::open_sink(&data.settings.audio_output_name)?;
        let player = Player::connect_new(sink.mixer());
        player.set_volume(f32::from(data.settings.music.volume.min(100)) / 100.0);
        player.append(decoder);
        self.track = Some(Track { _sink: sink, player, name, index, duration });
        self.by_bell = false;
        Ok(())
    }

    /// Plays entry `first`, or the next ones when a file is missing or
    /// broken. Stops only when none of them plays.
    fn play_or_skip(&mut self, first: usize) -> Result<(), String> {
        let music = self.data().settings.music;
        let (len, mode) = (music.queue.len(), music.loop_mode);
        let mut i = first;
        let mut error = None;
        for _ in 0..len {
            match self.play(i) {
                Ok(()) => return Ok(()),
                Err(e) => {
                    crate::log(&format!("musik nomor {} dilewati: {e}", i + 1));
                    error = Some(e);
                }
            }
            match next_index(len, i, mode, false) {
                Some(n) => i = n,
                None => break,
            }
        }
        self.stop();
        Err(error.unwrap_or_else(|| "Antrean musik kosong.".into()))
    }

    fn stop(&mut self) {
        self.track = None;
        self.by_bell = false;
        self.end = None;
    }

    /// The current track's place in the queue now (the user may have
    /// reordered it meanwhile, or removed it: then None, with the place it
    /// started from), plus the queue's length and loop mode.
    fn position(&self) -> Option<(Option<usize>, usize, usize, LoopMode)> {
        let t = self.track.as_ref()?;
        let music = self.data().settings.music;
        let cur = music.queue.iter().position(|n| *n == t.name);
        Some((cur, t.index, music.queue.len(), music.loop_mode))
    }

    /// `auto`: the track ended by itself (repeat-one replays it). With
    /// nothing loaded, "next" starts the queue.
    fn advance(&mut self, auto: bool) -> Result<(), String> {
        let Some((cur, started_at, len, mode)) = self.position() else {
            return if auto { Ok(()) } else { self.play_or_skip(0) };
        };
        let next = match cur {
            Some(c) => next_index(len, c, mode, auto),
            // Removed from the queue: what slid into its place comes next.
            None if started_at < len => Some(started_at),
            None => next_index(len, len.saturating_sub(1), mode, false),
        };
        match next {
            Some(i) => self.play_or_skip(i),
            None => {
                self.stop();
                Ok(())
            }
        }
    }

    /// With nothing loaded, "previous" starts the queue.
    fn prev(&mut self) -> Result<(), String> {
        let Some((cur, started_at, len, mode)) = self.position() else { return self.play_or_skip(0) };
        // Like any player: past the first seconds, "previous" restarts the track.
        let restart = self.track.as_ref().is_some_and(|t| t.player.get_pos() > Duration::from_secs(3));
        let target = match cur {
            Some(c) if restart => c,
            Some(c) => prev_index(len, c, mode),
            None => prev_index(len, started_at, mode),
        };
        self.play(target)
    }

    fn status(&self) -> Status {
        match &self.track {
            None => Status::default(),
            Some(t) => Status {
                state: if t.player.is_paused() { PlayState::Paused } else { PlayState::Playing },
                track: Some(t.name.clone()),
                pos_secs: t.player.get_pos().as_secs_f32(),
                duration_secs: t.duration,
                paused_by_bell: self.by_bell,
            },
        }
    }
}

/// Whether a scheduled session ending at `end` is over at `now` (both
/// "YYYY-MM-DD HH:mm", which compare correctly as text). "At or after", not
/// "equal": a minute skipped by sleep or a clock jump, even past midnight,
/// must not leave the music playing.
pub fn session_over(end: Option<&str>, now: &str) -> bool {
    end.is_some_and(|e| now >= e)
}

/// Queue entry after `cur`, or None to stop. `auto`: the track ended by itself.
pub fn next_index(len: usize, cur: usize, mode: LoopMode, auto: bool) -> Option<usize> {
    if len == 0 {
        return None;
    }
    let cur = cur.min(len - 1);
    if auto && mode == LoopMode::One {
        return Some(cur);
    }
    if cur + 1 < len {
        Some(cur + 1)
    } else if mode == LoopMode::Off {
        None
    } else {
        Some(0)
    }
}

/// Queue entry before `cur`; wraps to the end unless loop is off.
pub fn prev_index(len: usize, cur: usize, mode: LoopMode) -> usize {
    match cur.min(len.saturating_sub(1)) {
        0 if mode == LoopMode::Off => 0,
        0 => len.saturating_sub(1),
        c => c - 1,
    }
}

/// The enabled music schedule starting at "HH:mm" `time` on `weekday` (1 = Monday), if any.
pub fn due_schedule<'a>(data: &'a AppData, weekday: u8, time: &str) -> Option<&'a MusicSchedule> {
    data.settings
        .music
        .schedules
        .iter()
        .find(|s| s.enabled && s.time == time && s.days.contains(&weekday))
}

#[cfg(test)]
mod tests {
    use super::*;
    use LoopMode::*;

    #[test]
    fn next_follows_the_loop_mode() {
        assert_eq!(next_index(3, 0, Off, true), Some(1));
        assert_eq!(next_index(3, 2, Off, true), None); // queue done
        assert_eq!(next_index(3, 2, All, true), Some(0));
        assert_eq!(next_index(3, 1, One, true), Some(1)); // repeat this track
        assert_eq!(next_index(3, 1, One, false), Some(2)); // "next" still skips
        assert_eq!(next_index(3, 2, One, false), Some(0));
        assert_eq!(next_index(0, 0, All, true), None);
    }

    #[test]
    fn a_session_ends_at_or_after_its_end_minute() {
        let end = Some("2026-12-04 07:00");
        assert!(!session_over(None, "2026-12-04 23:59"));
        assert!(!session_over(end, "2026-12-04 06:59"));
        assert!(session_over(end, "2026-12-04 07:00"));
        assert!(session_over(end, "2026-12-04 07:03")); // 07:00 itself was skipped
        assert!(session_over(Some("2026-12-04 23:30"), "2026-12-05 00:05")); // slept past midnight
    }

    #[test]
    fn prev_wraps_unless_loop_is_off() {
        assert_eq!(prev_index(3, 2, Off), 1);
        assert_eq!(prev_index(3, 0, Off), 0);
        assert_eq!(prev_index(3, 0, All), 2);
        assert_eq!(prev_index(3, 0, One), 2);
    }

    #[test]
    fn only_enabled_schedules_on_matching_day_and_minute_start() {
        let schedule = |time: &str, days: Vec<u8>, enabled: bool| MusicSchedule {
            id: time.into(),
            time: time.into(),
            end_time: String::new(),
            days,
            enabled,
        };
        let mut data = AppData::default();
        data.settings.music.schedules =
            vec![schedule("06:30", vec![1, 2, 3, 4, 5], true), schedule("12:00", vec![5], false)];

        assert_eq!(due_schedule(&data, 1, "06:30").unwrap().time, "06:30");
        assert!(due_schedule(&data, 6, "06:30").is_none()); // Saturday
        assert!(due_schedule(&data, 1, "06:31").is_none());
        assert!(due_schedule(&data, 5, "12:00").is_none()); // switched off
    }

    #[test]
    fn ui_actions_parse_and_backend_ones_do_not() {
        let parse = |json: &str| serde_json::from_str::<Action>(json);
        assert_eq!(parse(r#"{"type":"play"}"#).unwrap(), Action::Play { index: None });
        assert_eq!(parse(r#"{"type":"play","index":2}"#).unwrap(), Action::Play { index: Some(2) });
        assert_eq!(parse(r#"{"type":"volume","volume":40}"#).unwrap(), Action::Volume { volume: 40 });
        assert!(parse(r#"{"type":"bellPause"}"#).is_err());
        assert!(parse(r#"{"type":"start"}"#).is_err());
    }
}
