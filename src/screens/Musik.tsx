// Musik screen (design "Halaman Musik" on the Wonder canvas): the play queue,
// its loop mode and volume, upload, and the times the queue starts by itself.
// Playback runs in Rust (src-tauri/src/music.rs); a bell pauses it there.
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import {
  AudioLines,
  BellRing,
  GripVertical,
  Pause,
  Play,
  Plus,
  SkipBack,
  SkipForward,
  Square,
  Trash2,
  Upload,
  Volume2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { DayChips, LOOP_MODES, OverflowText, PageHeader } from "@/components/bell-ui";
import { DaysField, ErrorNote, Field, FormDialog, TimeInput, message } from "@/components/form";
import * as api from "@/lib/api";
import {
  deleteMusicSchedule,
  fileExtension,
  formatDuration,
  formatSize,
  moveInQueue,
  newId,
  saveMusicSchedule,
  setMusic,
  trackTitle,
  type AppData,
  type MusicSchedule,
} from "@/lib/data";
import { cn } from "@/lib/utils";

type Edit = (d: AppData) => AppData;

export default function Musik({
  data,
  save,
  apply,
  run,
  music,
  control,
}: {
  data: AppData;
  save: (edit: Edit) => Promise<AppData>;
  apply: (edit: Edit) => void;
  run: (p: Promise<unknown>) => void;
  music?: api.MusicStatus;
  control: (action: api.MusicAction) => void;
}) {
  const { queue, loopMode, schedules } = data.settings.music;
  const [files, setFiles] = useState<Record<string, api.SoundInfo>>({});
  // Local while dragging the slider; saved when let go.
  const [volume, setVolume] = useState(data.settings.music.volume);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [editing, setEditing] = useState<MusicSchedule | "new" | null>(null);

  // Saved once the slider rests, however it was let go (mouse, keys, touch).
  useEffect(() => {
    if (volume === data.settings.music.volume) return;
    const t = setTimeout(() => apply((d) => setMusic(d, { volume })), 400);
    return () => clearTimeout(t);
  }, [volume, data.settings.music.volume, apply]);

  const refresh = useCallback(
    () => run(api.listMusic().then((list) => setFiles(Object.fromEntries(list.map((f) => [f.name, f]))))),
    [run],
  );
  useEffect(refresh, [refresh]);

  const state = music?.state ?? "stopped";
  const byBell = state === "paused" && !!music?.pausedByBell;
  const totalSecs = queue.reduce((sum, name) => sum + (files[name]?.durationSecs ?? 0), 0);

  function add() {
    run(
      api.importMusic().then(async (name) => {
        if (!name) return;
        await save((d) => setMusic(d, { queue: [...d.settings.music.queue, name] }));
        refresh();
      }),
    );
  }

  async function remove(name: string) {
    if (!(await api.confirmDelete(`Hapus "${trackTitle(name)}" dari antrean? File di folder aplikasi ikut terhapus.`))) return;
    run(
      (async () => {
        // File first (Rust stops it if it's playing): if deleting fails, the
        // track stays in the queue instead of leaving an orphan file behind.
        await api.deleteMusic(name);
        await save((d) => setMusic(d, { queue: d.settings.music.queue.filter((n) => n !== name) }));
        refresh();
      })(),
    );
  }

  function changeVolume(v: number) {
    setVolume(v);
    control({ type: "volume", volume: v });
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5 p-7">
      <PageHeader
        title="Musik"
        subtitle="Diputar sesuai jadwal. Dijeda otomatis saat bel berbunyi."
        action={
          <Button variant="success" className="h-11 px-5 text-[15px]" onClick={add}>
            <Upload />
            Tambah lagu
          </Button>
        }
      />

      <div className="flex min-h-0 flex-1 gap-[18px]">
        {/* Queue */}
        <section className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 rounded-3xl border bg-card p-[18px]">
          <div className="flex items-center justify-between gap-3 px-1">
            <div className="flex items-baseline gap-2">
              <h2 className="font-display text-xl font-semibold">Antrean</h2>
              <span className="text-[13px] font-bold text-muted-foreground">
                {queue.length} lagu{totalSecs > 0 && ` · ${formatDuration(totalSecs)}`}
              </span>
            </div>
            <label className="flex shrink-0 items-center gap-2 text-[13px] font-bold text-muted-foreground">
              <Volume2 className="size-4" aria-hidden />
              <input
                type="range"
                min={0}
                max={100}
                step={5}
                aria-label="Volume musik"
                value={volume}
                onChange={(e) => changeVolume(+e.target.value)}
                className="w-20 accent-ink"
              />
              <span className="w-9 tabular-nums">{volume}%</span>
            </label>
          </div>

          <div className="flex items-center gap-2 rounded-2xl bg-muted p-2">
            <Button
              size="icon-lg"
              variant="outline"
              className="size-9 border-transparent text-foreground"
              aria-label="Lagu sebelumnya"
              disabled={!queue.length}
              onClick={() => control({ type: "prev" })}
            >
              <SkipBack />
            </Button>
            <button
              type="button"
              aria-label={state === "playing" ? "Jeda" : "Putar"}
              disabled={!queue.length}
              onClick={() => control({ type: state === "playing" ? "pause" : "play" })}
              className="flex size-11 shrink-0 items-center justify-center rounded-full bg-ink text-sun transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {state === "playing" ? <Pause className="size-5" /> : <Play className="size-5" />}
            </button>
            <Button
              size="icon-lg"
              variant="outline"
              className="size-9 border-transparent text-foreground"
              aria-label="Lagu berikutnya"
              disabled={!queue.length}
              onClick={() => control({ type: "next" })}
            >
              <SkipForward />
            </Button>
            <Button
              size="icon-lg"
              variant="outline"
              className="size-9 border-transparent text-foreground"
              aria-label="Hentikan musik"
              title="Hentikan (mulai lagi dari lagu pertama)"
              disabled={state === "stopped"}
              onClick={() => control({ type: "stop" })}
            >
              <Square className="size-3.5" />
            </Button>

            <div role="radiogroup" aria-label="Mode ulang" className="ml-auto flex shrink-0 gap-0.5 rounded-full bg-card p-1">
              {LOOP_MODES.map((l) => (
                <button
                  key={l.mode}
                  type="button"
                  role="radio"
                  aria-checked={loopMode === l.mode}
                  onClick={() => apply((d) => setMusic(d, { loopMode: l.mode }))}
                  className={cn(
                    "flex h-8 items-center gap-1.5 rounded-full px-3 text-[13px] font-extrabold whitespace-nowrap",
                    loopMode === l.mode ? "bg-ink text-sun" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <l.icon className="size-3.5" />
                  {l.label}
                </button>
              ))}
            </div>
          </div>

          {byBell && (
            <p className="flex items-center gap-2 rounded-xl bg-coral-soft px-3.5 py-2.5 text-[13px] font-bold text-coral">
              <BellRing className="size-4 shrink-0" />
              Dijeda karena bel berbunyi. Tekan Putar untuk melanjutkan.
            </p>
          )}

          {queue.length === 0 ? (
            <p className="px-1 py-6 text-sm font-semibold text-muted-foreground">
              Belum ada musik. Klik “Tambah lagu” untuk memilih file .mp3 atau .wav.
            </p>
          ) : (
            <div className="flex min-h-0 flex-col gap-1 overflow-y-auto">
              {queue.map((name, i) => {
                const info = files[name];
                const current = music?.track === name && state !== "stopped";
                return (
                  <div
                    key={name}
                    draggable
                    onDragStart={() => setDragFrom(i)}
                    onDragEnd={() => setDragFrom(null)}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={() => dragFrom !== null && dragFrom !== i && apply((d) => moveInQueue(d, dragFrom, i))}
                    className={cn(
                      "flex shrink-0 items-center gap-3 rounded-xl border-2 px-2",
                      current ? "h-[58px] border-green bg-green-soft" : "h-[54px] border-transparent",
                      dragFrom === i && "opacity-50",
                    )}
                  >
                    <GripVertical className="size-4 shrink-0 cursor-grab text-muted-foreground" aria-hidden />
                    <span className="flex w-5 shrink-0 justify-center font-display text-base font-semibold text-muted-foreground">
                      {current ? <AudioLines className="size-[18px] text-green" /> : i + 1}
                    </span>
                    <button
                      type="button"
                      title="Putar lagu ini"
                      onClick={() => control({ type: "play", index: i })}
                      className="flex min-w-0 flex-1 flex-col gap-1 text-left"
                    >
                      <OverflowText text={trackTitle(name)} className={cn("text-[15px]", current ? "font-extrabold" : "font-bold")} />
                      {current && music?.durationSecs ? (
                        <span className="h-1.5 w-full rounded-full bg-card">
                          <span
                            className="block h-1.5 rounded-full bg-green"
                            style={{ width: `${Math.min(100, (music.posSecs / music.durationSecs) * 100)}%` }}
                          />
                        </span>
                      ) : (
                        <span className="text-[13px] font-semibold text-muted-foreground">
                          {info ? `${fileExtension(name)} · ${formatSize(info.sizeBytes)}` : "File tidak ditemukan"}
                        </span>
                      )}
                    </button>
                    <span className="shrink-0 font-display text-sm font-semibold tabular-nums">
                      {current && music?.durationSecs
                        ? `${formatDuration(music.posSecs)} / ${formatDuration(music.durationSecs)}`
                        : info?.durationSecs
                          ? formatDuration(info.durationSecs)
                          : ""}
                    </span>
                    <Button
                      size="icon"
                      variant="soft-danger"
                      className="size-9"
                      aria-label={`Hapus ${trackTitle(name)}`}
                      onClick={() => remove(name)}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Schedules + the bell rule */}
        <div className="flex w-[290px] shrink-0 flex-col gap-[18px]">
          <section className="flex min-h-0 flex-col gap-2.5 rounded-3xl border bg-card p-[18px]">
            <div className="flex items-center justify-between px-1">
              <h2 className="font-display text-xl font-semibold">Jadwal putar</h2>
              <span className="text-[13px] font-bold text-muted-foreground">
                {schedules.filter((s) => s.enabled).length} aktif
              </span>
            </div>
            {schedules.length === 0 && (
              <p className="px-1 text-[13px] font-semibold text-muted-foreground">
                Belum ada jadwal. Musik hanya diputar dari tombol Putar.
              </p>
            )}
            <div className="flex min-h-0 flex-col gap-2.5 overflow-y-auto">
              {schedules.map((s) => (
                <div key={s.id} className="flex shrink-0 items-center gap-3 rounded-xl border-2 px-3 py-2.5">
                  <button
                    type="button"
                    title="Ubah jadwal"
                    onClick={() => setEditing(s)}
                    className="flex min-w-0 flex-1 flex-col gap-1.5 text-left"
                  >
                    <span className="flex items-baseline gap-2">
                      <span className="font-display text-xl leading-none font-semibold">{s.time}</span>
                      <span className="truncate text-[13px] font-semibold text-muted-foreground">
                        {s.endTime ? `sampai ${s.endTime}` : "sampai selesai"}
                      </span>
                    </span>
                    <DayChips days={s.days} />
                  </button>
                  <Switch
                    aria-label={`Jadwal ${s.time} aktif`}
                    checked={s.enabled}
                    onCheckedChange={(enabled) => apply((d) => saveMusicSchedule(d, { ...s, enabled }))}
                  />
                </div>
              ))}
            </div>
            <Button variant="dashed" className="h-10 shrink-0" onClick={() => setEditing("new")}>
              <Plus />
              Tambah jadwal
            </Button>
          </section>

          <div className="flex gap-3 rounded-3xl bg-sun-soft p-[18px]">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-sun text-ink">
              <BellRing className="size-[18px]" />
            </span>
            <div className="flex flex-col gap-1">
              <span className="text-[15px] font-extrabold">Bel selalu didahulukan</span>
              <span className="text-[13px] leading-[1.4] font-semibold text-muted-foreground">
                Musik dijeda saat bel berbunyi dan tidak lanjut sendiri. Tekan Putar lagi di Dasbor atau di sini.
              </span>
            </div>
          </div>
        </div>
      </div>

      <FormDialog
        open={editing !== null}
        onClose={() => setEditing(null)}
        title={editing === "new" ? "Tambah jadwal musik" : "Ubah jadwal musik"}
        subtitle="Antrean diputar dari lagu pertama."
        className="sm:max-w-[440px]"
      >
        <ScheduleForm
          schedule={editing === "new" ? undefined : (editing ?? undefined)}
          onClose={() => setEditing(null)}
          onSave={async (s) => void (await save((d) => saveMusicSchedule(d, s)))}
          onDelete={async (id) => void (await save((d) => deleteMusicSchedule(d, id)))}
        />
      </FormDialog>
    </div>
  );
}

function ScheduleForm({
  schedule,
  onClose,
  onSave,
  onDelete,
}: {
  /** undefined = new schedule. */
  schedule?: MusicSchedule;
  onClose: () => void;
  /** Throws with a user-facing message when refused (e.g. a clash). */
  onSave: (s: MusicSchedule) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}) {
  const [form, setForm] = useState<MusicSchedule>(
    () => schedule ?? { id: newId(), time: "", endTime: "", days: [1, 2, 3, 4, 5], enabled: true },
  );
  const [untilTime, setUntilTime] = useState(!!schedule?.endTime);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<MusicSchedule>) => setForm((f) => ({ ...f, ...patch }));
  const id = useId();

  async function attempt(job: () => Promise<void>) {
    setBusy(true);
    try {
      await job();
      onClose();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    attempt(() => onSave({ ...form, endTime: untilTime ? form.endTime : "" }));
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-5">
      <div className="flex gap-3">
        <div className="w-[130px]">
          <Field label="Mulai" htmlFor={`${id}-time`}>
            <TimeInput id={`${id}-time`} autoFocus value={form.time} onChange={(time) => set({ time })} />
          </Field>
        </div>
        <div className="flex flex-1 flex-col gap-1.5">
          <Field label="Berhenti">
            <div className="flex gap-1.5">
              {[
                { on: false, label: "Sampai selesai" },
                { on: true, label: "Sampai jam" },
              ].map((o) => (
                <button
                  key={o.label}
                  type="button"
                  aria-pressed={untilTime === o.on}
                  onClick={() => setUntilTime(o.on)}
                  className={cn(
                    "h-12 flex-1 rounded-xl border-2 px-2 text-[13px] font-extrabold",
                    untilTime === o.on ? "border-blue bg-blue-soft text-blue" : "border-border text-muted-foreground hover:bg-muted",
                  )}
                >
                  {o.label}
                </button>
              ))}
            </div>
          </Field>
        </div>
      </div>

      {untilTime && (
        <div className="w-[130px]">
          <Field label="Jam selesai" htmlFor={`${id}-end`}>
            <TimeInput id={`${id}-end`} value={form.endTime} onChange={(endTime) => set({ endTime })} />
          </Field>
        </div>
      )}

      <DaysField days={form.days} onChange={(days) => set({ days })} />

      <p className="text-[13px] font-semibold text-muted-foreground">
        {untilTime
          ? "Musik berhenti di jam selesai, walau antrean belum habis."
          : "Dengan mode Ulang semua, musik terus berputar sampai dijeda bel atau dihentikan."}
      </p>

      {error && <ErrorNote>{error}</ErrorNote>}

      <DialogFooter>
        {schedule && (
          <Button
            type="button"
            variant="soft-danger"
            className="mr-auto"
            disabled={busy}
            onClick={() => attempt(() => onDelete(schedule.id))}
          >
            <Trash2 />
            Hapus
          </Button>
        )}
        <Button type="button" variant="ghost" onClick={onClose}>
          Batal
        </Button>
        <Button type="submit" disabled={busy}>
          Simpan jadwal
        </Button>
      </DialogFooter>
    </form>
  );
}
