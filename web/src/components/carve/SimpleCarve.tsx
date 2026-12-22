"use client";

import Link from "next/link";
import { CarveMachine } from "@/lib/carveMachine";
import {
  EDGE_ALLOWANCE_MM,
  EXTRA_DEPTH_MM,
  fitProblems,
  flipOver,
  largestScale,
  MACHINE_TRAVEL,
  orientForCarving,
  rotate90,
  shouldStartTurned,
  type Board,
  type Oriented,
} from "@/lib/relief/fit";
import type { BitShape, FinishMode } from "@/lib/relief/reliefCam";
import { FAST_SETTINGS, loadOriginal, motionWithSpeed, type SpeedSettings } from "@/lib/speedCheck";
import { FINISHES, FinishPreview, finishTitle, type SpeedChoice } from "./FinishChoice";
import type { ReliefWorkerMessage, ReliefWorkerRequest, TimedResult } from "@/lib/relief/relief.worker";
import { deriveReliefSettings } from "@/lib/relief/settings";
import { PROVER_PRESET } from "@/lib/presets/prover";
import { parseBinaryStl, scaleVertices } from "@/lib/stl";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { loadFactor, loadMotion } from "@/lib/carveTime";
import { PROVER_MOTION } from "@/lib/relief/motionTime";
import { MachineBar } from "./MachineBar";
import { MachineStep } from "./MachineStep";
import { PUSH_OFF, ReliefPreview } from "./ReliefPreview";

type Units = "in" | "mm";
const MM = 25.4;
const PREFS_KEY = "cncarve:simplePrefs";

type Prefs = { units: Units; board: Board; wood: string; toolId: number; finish: FinishMode; speed: SpeedChoice };
const DEFAULT_PREFS: Prefs = {
  units: "in",
  board: { widthMm: 4 * MM, lengthMm: 6 * MM, thicknessMm: 0.75 * MM },
  wood: "hardwood",
  toolId: PROVER_PRESET.defaultDetailToolId,
  finish: "standard",
  speed: "fast",
};

const WOODS = [
  { id: "softwood", label: "Soft wood", hint: "pine, basswood, cedar" },
  { id: "hardwood", label: "Hard wood", hint: "oak, maple, walnut" },
  { id: "mdf", label: "MDF / plywood", hint: "practice pieces" },
];

function loadPrefs(): Prefs {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "null");
    return p ? { ...DEFAULT_PREFS, ...p, board: { ...DEFAULT_PREFS.board, ...p.board } } : DEFAULT_PREFS;
  } catch {
    return DEFAULT_PREFS;
  }
}

type Design = {
  /** New for every file loaded and every flip, so toolpaths made for another model are never used. */
  id: number;
  name: string;
  base: Oriented;
  turned: boolean;
  autoTurned: boolean;
};

/** How big to carve: the STL's own size (1 unit = 1 mm), filling the board, or a size typed in. */
type Sizing = { kind: "actual" } | { kind: "fit" } | { kind: "custom"; scale: number };

/** An STL smaller than this was probably saved in inches or metres, not mm. */
const TINY_MM = 12;

type Toolpaths =
  | { kind: "idle" }
  | { kind: "running"; fraction: number; label: string }
  | { kind: "error"; message: string }
  | { kind: "done"; key: string; result: TimedResult; bitLabel: string; spindleS: number; bit: BitShape };

export function SimpleCarve() {
  const [prefs, setPrefs] = useState<Prefs>(DEFAULT_PREFS);
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  useEffect(() => {
    // Read saved choices once on the client (localStorage isn't available during the server render).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPrefs(loadPrefs());
    setPrefsLoaded(true);
  }, []);
  useEffect(() => {
    if (!prefsLoaded) return;
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {
      /* ignore */
    }
  }, [prefs, prefsLoaded]);

  const [machine] = useState(() => new CarveMachine());
  // Machine speed settings: read live when connected, otherwise the ones remembered on this device.
  const machineMotion = useSyncExternalStore(machine.subscribe, () => machine.getState().motion, () => null);
  const [stored, setStored] = useState<{ motion: typeof PROVER_MOTION; fromMachine: boolean }>({
    motion: PROVER_MOTION,
    fromMachine: false,
  });
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setStored(loadMotion());
  }, [machineMotion]);
  const baseMotion = machineMotion ?? stored.motion;
  // The machine's original speed settings (from before the first speed check), if remembered.
  const original = useSyncExternalStore(noopSubscribe, () => JSON.stringify(loadOriginal()), () => "null");
  const originalSpeed = useMemo(() => JSON.parse(original) as SpeedSettings | null, [original]);
  const speedSettings: Record<SpeedChoice, SpeedSettings | null> = { fast: FAST_SETTINGS, original: originalSpeed };
  const speed: SpeedChoice = prefs.speed === "original" && !originalSpeed ? "fast" : prefs.speed;
  const motionFor = (sp: SpeedChoice) => {
    const st = speedSettings[sp];
    return st ? motionWithSpeed(baseMotion, st) : baseMotion;
  };
  const motionKnown = !!machineMotion || stored.fromMachine;
  // What real carves on this machine took compared with the prediction (1 = no correction yet).
  const learned = useSyncExternalStore(noopSubscribe, () => loadFactor()?.factor ?? 0, () => 0);
  const factor = learned || 1;
  const [design, setDesign] = useState<Design | null>(null);
  const nextDesignId = useRef(1);
  const [fileError, setFileError] = useState<string | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  const [sizing, setSizing] = useState<Sizing>({ kind: "actual" });
  const [tp, setTp] = useState<Toolpaths>({ kind: "idle" });
  const workerRef = useRef<Worker | null>(null);

  const u = prefs.units;
  const fmt = (mm: number) => (u === "in" ? `${(mm / MM).toFixed(2)} in` : `${mm.toFixed(1)} mm`);

  const oriented = design ? (design.turned ? rotate90(design.base) : design.base) : null;
  const maxScale = oriented ? largestScale(oriented.size, prefs.board) : 0;
  const scale = !oriented ? 0 : sizing.kind === "fit" ? maxScale : sizing.kind === "custom" ? sizing.scale : 1;
  const sized = oriented && scale > 0
    ? { x: oriented.size.x * scale, y: oriented.size.y * scale, z: oriented.size.z * scale }
    : null;
  const tooBigForMachine =
    !!sized &&
    (sized.x + 2 * EDGE_ALLOWANCE_MM > MACHINE_TRAVEL.xMm || sized.y + 2 * EDGE_ALLOWANCE_MM > MACHINE_TRAVEL.yMm);
  const problems = [
    ...(oriented && sized ? fitProblems(oriented.size, scale, prefs.board, fmt) : []),
    ...(tooBigForMachine ? ["That's bigger than the 3018 can reach (about 300 × 180 mm)."] : []),
  ];
  const fits = !!sized && problems.length === 0 && maxScale > 0;

  const settings = useMemo(
    () =>
      sized
        ? deriveReliefSettings(
            { machineId: PROVER_PRESET.id, toolId: prefs.toolId, materialId: prefs.wood, qualityId: "balanced" },
            sized,
            prefs.finish,
          )
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sized?.x, sized?.y, prefs.toolId, prefs.wood, prefs.finish],
  );

  // Everything that changes the program, except the finish (so other finishes can be compared).
  const baseKey = design && sized && settings
    ? [design.id, design.name, design.turned, sized.x.toFixed(2), sized.y.toFixed(2), JSON.stringify(prefs.board), JSON.stringify({ ...settings.params, finish: undefined, resMm: undefined }), JSON.stringify(settings.bit), JSON.stringify(baseMotion), original].join("|")
    : null;
  const key = baseKey ? `${baseKey}|${prefs.finish}` : null;

  // Make toolpaths automatically once everything fits (short pause so typing doesn't restart it).
  useEffect(() => {
    if (!fits || !key || !oriented || !settings || !design) return;
    if (tp.kind === "done" && tp.key === key) return;
    const timer = window.setTimeout(() => {
      workerRef.current?.terminate();
      const w = new Worker(new URL("../../lib/relief/relief.worker.ts", import.meta.url), { type: "module" });
      workerRef.current = w;
      setTp({ kind: "running", fraction: 0, label: "Starting" });
      w.onmessage = (ev: MessageEvent<ReliefWorkerMessage>) => {
        const m = ev.data;
        if (m.type === "progress") setTp({ kind: "running", fraction: m.fraction, label: m.label });
        else if (m.type === "error") {
          setTp({ kind: "error", message: m.message });
          w.terminate();
        } else if (m.type === "done") {
          setTp({
            kind: "done",
            key,
            result: m.result,
            bitLabel: settings.bitLabel,
            spindleS: settings.params.spindleS,
            bit: settings.bit,
          });
          w.terminate();
        }
      };
      w.onerror = (ev) => setTp({ kind: "error", message: ev.message || "The toolpath maker stopped unexpectedly." });
      const req: ReliefWorkerRequest = {
        vertices: scaleVertices(oriented.vertices, scale, scale, scale),
        bit: settings.bit,
        params: settings.params,
        board: { widthMm: prefs.board.widthMm, depthMm: prefs.board.lengthMm, thicknessMm: prefs.board.thicknessMm },
        name: design.name,
        // Times for Fast; Original is worked out alongside, so switching speed needs no remake.
        motion: motionFor("fast"),
        extraMotions: [motionFor("fast"), motionFor("original")],
      };
      w.postMessage(req, [req.vertices.buffer]);
    }, 700);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, fits]);
  useEffect(() => () => workerRef.current?.terminate(), []);

  const current = tp.kind === "done" && tp.key === key ? tp : null;

  // Times for the other finishes (Fast, Original), worked out one after another once the chosen
  // one is ready. Keyed by everything but the finish.
  const [estimates, setEstimates] = useState<Record<string, [number, number]>>({});
  const estRef = useRef<Worker | null>(null);
  useEffect(() => {
    if (!current || !baseKey || !oriented || !settings || !design || !sized) return;
    const next = FINISHES.find((f) => f.id !== prefs.finish && !estimates[`${baseKey}|${f.id}`]);
    if (!next) return;
    const w = new Worker(new URL("../../lib/relief/relief.worker.ts", import.meta.url), { type: "module" });
    estRef.current = w;
    w.onmessage = (ev: MessageEvent<ReliefWorkerMessage>) => {
      const m = ev.data;
      if (m.type === "estimate") {
        setEstimates((e) => ({ ...e, [`${baseKey}|${next.id}`]: [m.minutes[1], m.minutes[2]] }));
        w.terminate();
      } else if (m.type === "error") w.terminate();
    };
    const req: ReliefWorkerRequest = {
      vertices: scaleVertices(oriented.vertices, scale, scale, scale),
      bit: settings.bit,
      // Each finish with its own settings (its grid can differ), exactly as if it were chosen.
      params: deriveReliefSettings(
        { machineId: PROVER_PRESET.id, toolId: prefs.toolId, materialId: prefs.wood, qualityId: "balanced" },
        sized ?? { x: 0, y: 0 },
        next.id,
      ).params,
      board: { widthMm: prefs.board.widthMm, depthMm: prefs.board.lengthMm, thicknessMm: prefs.board.thicknessMm },
      name: design.name,
      motion: motionFor("fast"),
      extraMotions: [motionFor("fast"), motionFor("original")],
      estimateOnly: true,
    };
    w.postMessage(req, [req.vertices.buffer]);
    return () => w.terminate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, baseKey, estimates]);
  useEffect(() => () => estRef.current?.terminate(), []);
  const estimateFor = (f: FinishMode): [number, number] | undefined =>
    f === prefs.finish && current
      ? [current.result.extraMinutes[0], current.result.extraMinutes[1]]
      : baseKey
        ? estimates[`${baseKey}|${f}`]
        : undefined;

  // The program's times were worked out for Fast; Original scales them.
  const speedRatio = current
    ? (() => {
        const [f, o] = current.result.extraMinutes;
        return speed === "original" && f > 0 ? o / f : 1;
      })()
    : 1;
  const job = current
    ? {
        ...current.result.program,
        estMinutes: current.result.program.estMinutes * speedRatio,
        sectionMinutes: current.result.program.sectionMinutes.map((m) => m * speedRatio),
        timeline: current.result.program.timeline.map((t) => t * speedRatio),
        speed: speedSettings[speed],
        speedName: speed,
        name: design?.name ?? "carving",
        bitLabel: current.bitLabel,
        spindleS: current.spindleS,
        bit: current.bit,
        sizeMm: sized ? { x: sized.x, y: sized.y } : undefined,
        area: {
          minX: current.result.summary.workMinX,
          maxX: current.result.summary.workMaxX,
          minY: current.result.summary.workMinY,
          maxY: current.result.summary.workMaxY,
        },
      }
    : null;

  const onFile = async (f: File | undefined) => {
    if (!f) return;
    setFileError(null);
    setLoadingFile(true);
    try {
      const buf = await f.arrayBuffer();
      const head = new TextDecoder().decode(buf.slice(0, 5));
      const n = buf.byteLength >= 84 ? new DataView(buf).getUint32(80, true) : 0;
      if (head === "solid" && 84 + n * 50 !== buf.byteLength)
        throw new Error("This is a text (ASCII) STL. Please export it as a binary STL.");
      const raw = parseBinaryStl(buf);
      if (raw.length < 9) throw new Error("The file has no triangles in it.");
      const base = orientForCarving(raw);
      const autoTurned = shouldStartTurned(base.size, rotate90(base).size, prefs.board);
      setDesign({ id: nextDesignId.current++, name: f.name.replace(/\.stl$/i, ""), base, turned: autoTurned, autoTurned });
      setSizing({ kind: "actual" });
      setTp({ kind: "idle" });
    } catch (e) {
      setDesign(null);
      setFileError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingFile(false);
    }
  };

  // Same size either way, so the chosen height stays. The new id makes the toolpaths again.
  const flipDesign = () => {
    if (!design) return;
    setDesign({ ...design, id: nextDesignId.current++, base: flipOver(design.base, design.turned) });
  };

  const setBoard = (patch: Partial<Board>) => setPrefs((p) => ({ ...p, board: { ...p.board, ...patch } }));

  const step1 = !!design;
  const step2 = prefs.board.widthMm > 0 && prefs.board.lengthMm > 0 && prefs.board.thicknessMm > 0;
  const step3 = step1 && fits;
  const step4 = !!current && current.result.summary.problems.length === 0;

  return (
    <div className="h-full overflow-y-auto bg-slate-950 text-slate-100">
      <div className="mx-auto max-w-2xl px-4 pb-40 pt-6">
        <header className="mb-6 flex items-start justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold text-white">CNCarve</h1>
            <p className="text-sm text-slate-400">Carve a relief on the 3018 in five steps.</p>
          </div>
          <Link
            href="/advanced"
            className="shrink-0 rounded-lg border border-white/15 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-200 hover:border-teal-500/60 hover:text-white"
          >
            Advanced (Kiri:Moto) →
          </Link>
        </header>

        <div className="space-y-4">
          <Card n={1} title="Choose your design" done={step1} summary={design ? `${design.name}` : undefined}>
            <label
              className="flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed border-white/15 bg-slate-900/60 px-4 py-8 text-center hover:border-teal-500/60"
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                void onFile(e.dataTransfer.files?.[0]);
              }}
            >
              <span className="text-sm font-medium text-white">
                {loadingFile ? "Reading the file…" : design ? "Choose a different STL file" : "Choose an STL file"}
              </span>
              <span className="mt-1 text-xs text-slate-400">or drop it here</span>
              <input
                id="carve-stl-input"
                type="file"
                accept=".stl,model/stl"
                className="sr-only"
                onChange={(e) => void onFile(e.target.files?.[0])}
              />
            </label>
            {fileError && <p className="mt-2 text-sm text-rose-300">{fileError}</p>}
            {design?.base.note && <p className="mt-2 text-xs text-slate-400">{design.base.note}</p>}
          </Card>

          <Card
            n={2}
            title="Your board"
            done={step1 && step2}
            summary={`${fmt(prefs.board.widthMm)} × ${fmt(prefs.board.lengthMm)} × ${fmt(prefs.board.thicknessMm)}, ${WOODS.find((w) => w.id === prefs.wood)?.label.toLowerCase()}`}
            open={step1}
          >
            <div className="mb-3 flex gap-1 text-xs">
              {(["in", "mm"] as Units[]).map((x) => (
                <button
                  key={x}
                  type="button"
                  onClick={() => setPrefs((p) => ({ ...p, units: x }))}
                  className={`rounded-md px-2.5 py-1 ${u === x ? "bg-teal-600 text-white" : "bg-slate-800 text-slate-300"}`}
                >
                  {x === "in" ? "Inches" : "Millimetres"}
                </button>
              ))}
            </div>
            <div className="grid grid-cols-3 gap-2">
              <NumberField label="Width (left to right)" mm={prefs.board.widthMm} units={u} onChange={(v) => setBoard({ widthMm: v })} />
              <NumberField label="Length (front to back)" mm={prefs.board.lengthMm} units={u} onChange={(v) => setBoard({ lengthMm: v })} />
              <NumberField label="Thickness" mm={prefs.board.thicknessMm} units={u} onChange={(v) => setBoard({ thicknessMm: v })} />
            </div>
            <p className="mt-3 text-xs text-slate-400">Wood</p>
            <div className="mt-1 grid grid-cols-3 gap-2">
              {WOODS.map((w) => (
                <button
                  key={w.id}
                  type="button"
                  onClick={() => setPrefs((p) => ({ ...p, wood: w.id }))}
                  className={`rounded-xl border px-2 py-2 text-left text-sm ${prefs.wood === w.id ? "border-teal-500 bg-teal-950/50 text-white" : "border-white/10 bg-slate-900/60 text-slate-300"}`}
                >
                  {w.label}
                  <span className="block text-[11px] text-slate-500">{w.hint}</span>
                </button>
              ))}
            </div>
          </Card>

          <Card
            n={3}
            title="Size on the board"
            done={step3}
            open={step1 && step2}
            keepOpen
          >
            {oriented && sized && (
              <div className="flex flex-wrap items-start gap-5">
                <BoardDiagram board={prefs.board} design={sized} />
                <div className="min-w-[12rem] flex-1 space-y-3">
                  <div className="rounded-xl border border-teal-500/40 bg-teal-950/30 p-3">
                    <p className="text-xs font-medium text-teal-200">Size of the finished carving</p>
                    <dl className="mt-1 grid grid-cols-2 gap-3">
                      <div>
                        <dt className="text-xs text-slate-400">Front to back</dt>
                        <dd className="text-xl font-semibold text-white">{fmt(sized.y)}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-slate-400">Left to right</dt>
                        <dd className="text-xl font-semibold text-white">{fmt(sized.x)}</dd>
                      </div>
                    </dl>
                    <p className="mt-1 text-xs text-slate-400">
                      {Math.abs(scale - 1) < 0.0005
                        ? "The STL's actual size."
                        : `${(scale * 100).toFixed(0)}% of the STL's actual size.`}{" "}
                      Carved {fmt(sized.z + EXTRA_DEPTH_MM)} deep.
                      {design?.autoTurned && design.turned && " Turned 90° to suit the board."}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => setSizing({ kind: "actual" })}
                      aria-pressed={sizing.kind === "actual"}
                      className={`rounded-lg border px-3 py-1.5 text-xs ${sizing.kind === "actual" ? "border-teal-700 bg-teal-700 text-white" : "border-white/15 text-slate-200"}`}
                    >
                      Actual size
                    </button>
                    <button
                      type="button"
                      onClick={() => setSizing({ kind: "fit" })}
                      disabled={maxScale <= 0}
                      aria-pressed={sizing.kind === "fit"}
                      title="The biggest size that fits your board"
                      className={`rounded-lg border px-3 py-1.5 text-xs disabled:opacity-40 ${sizing.kind === "fit" ? "border-teal-700 bg-teal-700 text-white" : "border-white/15 text-slate-200"}`}
                    >
                      Fit to board
                    </button>
                    <button
                      type="button"
                      onClick={() => setDesign({ ...design!, turned: !design!.turned })}
                      className="rounded-lg border border-white/15 px-3 py-1.5 text-xs text-slate-200"
                    >
                      Turn 90°
                    </button>
                    <button
                      type="button"
                      onClick={flipDesign}
                      title="Carve the other side of the model. Nothing is mirrored."
                      className="rounded-lg border border-white/15 px-3 py-1.5 text-xs text-slate-200"
                    >
                      Flip over
                    </button>
                  </div>
                  <NumberField
                    label="Or type a size (front to back)"
                    mm={sized.y}
                    units={u}
                    onChange={(v) => setSizing({ kind: "custom", scale: v / oriented.size.y })}
                  />
                  {sizing.kind === "actual" && Math.max(sized.x, sized.y) < TINY_MM && (
                    <p className="text-sm text-amber-200">
                      This STL is very small. It may have been saved in inches instead of mm: type the size you want, or
                      use Fit to board.
                    </p>
                  )}
                  {problems.map((p) => (
                    <p key={p} className="text-sm text-amber-200">
                      {p}
                    </p>
                  ))}
                  {problems.length > 0 && maxScale > 0 && sizing.kind !== "fit" && (
                    <p className="text-sm text-slate-300">
                      Use Fit to board, type a smaller size, or change the board in step 2.
                    </p>
                  )}
                  {maxScale <= 0 && <p className="text-sm text-amber-200">The board is too small to carve on.</p>}
                </div>
              </div>
            )}
          </Card>

          <Card
            n={4}
            title="Toolpaths"
            done={step4}
            summary={current ? `about ${minutesText(current.result.program.estMinutes * factor)} of carving` : undefined}
            open={step3}
          >
            <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-slate-400">
              Bit:
              <select
                value={prefs.toolId}
                onChange={(e) => setPrefs((p) => ({ ...p, toolId: Number(e.target.value) }))}
                className="rounded-md border border-white/15 bg-slate-900 px-2 py-1 text-xs text-slate-100"
              >
                {PROVER_PRESET.tools.map((t) => (
                  <option key={t.id as number} value={t.id as number}>
                    {String(t.name)}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-2">
              <p className="text-sm font-medium text-white">Finish</p>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                {FINISHES.map((f) => {
                  const est = estimateFor(f.id);
                  const sel = prefs.finish === f.id;
                  return (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setPrefs((p) => ({ ...p, finish: f.id }))}
                      className={`rounded-xl border p-2 text-left ${sel ? "border-teal-500 bg-teal-950/50" : "border-white/10 bg-slate-900/60 hover:border-white/25"}`}
                    >
                      <p className="text-sm font-medium text-white">
                        {f.title}
                        {f.id === "standard" && <span className="ml-1.5 text-[10px] font-normal text-teal-300">recommended</span>}
                      </p>
                      <p className="mb-1.5 text-[11px] text-slate-400">{f.detail}</p>
                      {settings && <FinishPreview mode={f.id} bit={settings.bit} params={settings.params} />}
                      <p className="mt-1 text-[11px] text-slate-200">
                        {est ? (
                          <>
                            Fast: {minutesText(est[0] * factor)}
                            {originalSpeed && <> · Original: {minutesText(est[1] * factor)}</>}
                          </>
                        ) : sized && fits ? (
                          <span className="text-slate-500">Working out the time…</span>
                        ) : null}
                      </p>
                    </button>
                  );
                })}
              </div>
              {prefs.finish === "asBefore" ? (
                <p className="rounded-lg border border-amber-500/40 bg-amber-950/30 p-2 text-[11px] text-amber-100">
                  Using the original program: exactly what the app made before the clean-up and the shorter
                  moves were added (no clean-up, slower).{" "}
                  <button type="button" className="underline" onClick={() => setPrefs((p) => ({ ...p, finish: "standard" }))}>
                    Back to Standard
                  </button>
                </p>
              ) : (
                <button
                  type="button"
                  className="text-[11px] text-slate-500 underline hover:text-slate-300"
                  onClick={() => setPrefs((p) => ({ ...p, finish: "asBefore" }))}
                >
                  Use the original program instead
                </button>
              )}
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <span className="text-sm font-medium text-white">Speed</span>
                {(["fast", "original"] as const).map((sp) => (
                  <button
                    key={sp}
                    type="button"
                    disabled={sp === "original" && !originalSpeed}
                    onClick={() => setPrefs((p) => ({ ...p, speed: sp }))}
                    title={
                      sp === "fast"
                        ? "30 mm/s² on all motors, corner setting 0.02 (what the speed check set)"
                        : originalSpeed
                          ? `${originalSpeed[120]} mm/s², corner setting ${originalSpeed[11]}: your machine's own settings`
                          : "This device doesn't remember your original settings"
                    }
                    className={`rounded-lg border px-3 py-1.5 text-xs font-medium disabled:opacity-40 ${speed === sp ? "border-teal-500 bg-teal-950/50 text-white" : "border-white/15 text-slate-300 hover:bg-white/5"}`}
                  >
                    {sp === "fast" ? "Fast" : "Original"}
                  </button>
                ))}
              </div>
              {!originalSpeed && (
                <p className="text-[11px] text-amber-200/80">
                  Original isn&apos;t available on this device: your machine&apos;s own settings are remembered by the
                  computer that ran the speed check (your Pi).
                </p>
              )}
              <p className="text-[11px] text-slate-500">
                The speed is put on the machine when the carve starts, and again if it has to continue after a stop.
                Fast is 30 mm/s² on all motors; Original is your machine&apos;s own settings from before the speed check.
                The original program with Original speed carves the same way as your first cross.
              </p>
            </div>
            {tp.kind === "running" && (
              <div>
                <div className="h-2 overflow-hidden rounded-full bg-slate-800">
                  <div className="h-full bg-teal-500 transition-[width]" style={{ width: `${Math.round(tp.fraction * 100)}%` }} />
                </div>
                <p className="mt-1 text-xs text-slate-400">{tp.label}…</p>
              </div>
            )}
            {tp.kind === "error" && <p className="text-sm text-rose-300">{tp.message}</p>}
            {current && (
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-3">
                  <ReliefPreview preview={current.result.preview} which="target" label="Your design" />
                  <ReliefPreview
                    preview={current.result.preview}
                    which="likely"
                    pushOff={PUSH_OFF[speed]}
                    label="What your bit will carve (estimate)"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
                  Blank, or showing the back?
                  <button
                    type="button"
                    onClick={flipDesign}
                    className="rounded-lg border border-white/15 px-3 py-1.5 text-xs text-slate-200"
                  >
                    Flip over
                  </button>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <ReliefPreview
                    preview={current.result.preview}
                    which="beforeDetail"
                    zoomMm={12}
                    label={`Close-up before the detail pass (${finishTitle(prefs.finish)})`}
                  />
                  <ReliefPreview
                    preview={current.result.preview}
                    which="likely"
                    pushOff={PUSH_OFF[speed]}
                    zoomMm={12}
                    label="Same spot after the detail pass (estimate)"
                  />
                </div>
                <p className="text-xs text-slate-400">
                  The most detailed {fmt(12)} of your design. Left: after roughing{prefs.finish === "asBefore" || prefs.finish === "quick" ? "" : " and clean-up"},
                  just before the detail pass. The lines are fins of wood left between roughing rows: the taller they are,
                  the harder the detail bit has to work and the more likely it is to tear or leave ridges. Right: the
                  same spot finished, estimated for a real 3018: where the bit meets more wood than planned it is
                  pushed off a little and cuts slightly shallow, which shows as lines. The estimate follows your own
                  carvings: clear lines with tall fins at Fast, a clean result at Original.
                </p>
                {current.result.program.estMinutes * speedRatio * factor > 240 && (
                  <p className="text-xs text-amber-200">
                    That&apos;s a long carve. Carving time grows with the area, so a slightly smaller size is much
                    faster — change the height in step 3.
                  </p>
                )}
                {current.result.summary.problems.length === 0 ? (
                  <p className="rounded-xl border border-emerald-500/30 bg-emerald-950/30 p-3 text-sm text-emerald-100">
                    ✓ Ready: about {minutesText(current.result.program.estMinutes * speedRatio * factor)} of carving in one go,
                    with a {current.bitLabel}. Checked for the machine, and the bit never cuts into the design.
                    <span className="mt-1 block text-xs text-emerald-200/70">
                      {!motionKnown
                        ? "Connect the machine once and this time will be worked out from its own speed settings."
                        : learned
                          ? "Worked out from your machine's speed settings and corrected by how long your carves really take."
                          : "Worked out from your machine's speed settings. It gets more exact after each carve."}
                    </span>
                  </p>
                ) : (
                  <ul className="space-y-1 rounded-xl border border-rose-500/40 bg-rose-950/40 p-3 text-sm text-rose-100">
                    {current.result.summary.problems.map((p) => (
                      <li key={p}>⚠ {p}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </Card>

          <Card n={5} title="Carve" done={false} open>
            <MachineStep machine={machine} job={step4 ? job : null} fmt={fmt} />
          </Card>
        </div>
      </div>
      <MachineBar machine={machine} />
    </div>
  );
}

const noopSubscribe = () => () => {};

function minutesText(min: number) {
  const m = Math.max(1, Math.round(min));
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
}

function Card({
  n,
  title,
  done,
  summary,
  open = true,
  keepOpen = false,
  children,
}: {
  n: number;
  title: string;
  done: boolean;
  summary?: string;
  open?: boolean;
  /** Stay unfolded when done. */
  keepOpen?: boolean;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const showBody = open && (!done || expanded || keepOpen || n >= 4);
  return (
    <section className={`rounded-2xl border bg-slate-900/70 p-4 ${open ? "border-white/10" : "border-white/5 opacity-50"}`}>
      <div className="flex items-center gap-3">
        <span
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-sm font-bold ${done ? "bg-emerald-500 text-white" : "bg-slate-700 text-slate-200"}`}
        >
          {done ? "✓" : n}
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold text-white">{title}</h2>
          {done && summary && !showBody && <p className="truncate text-xs text-slate-400">{summary}</p>}
        </div>
        {done && open && !keepOpen && n < 4 && (
          <button type="button" onClick={() => setExpanded((x) => !x)} className="text-xs text-slate-400 underline">
            {expanded ? "Done" : "Change"}
          </button>
        )}
      </div>
      {showBody && <div className="mt-4">{children}</div>}
    </section>
  );
}

/** Number box in inches or mm that stores mm; commits on blur or Enter so typing isn't fought. */
function NumberField({
  label,
  mm,
  units,
  onChange,
}: {
  label: string;
  mm: number;
  units: Units;
  onChange: (mm: number) => void;
}) {
  const shown = units === "in" ? (mm / MM).toFixed(2) : mm.toFixed(1);
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const v = Number(draft.replace(",", "."));
    if (Number.isFinite(v) && v > 0) onChange(units === "in" ? v * MM : v);
    setDraft(null);
  };
  return (
    <label className="block text-xs text-slate-400">
      {label}
      <div className="mt-1 flex items-center rounded-lg border border-white/15 bg-slate-950 focus-within:border-teal-500">
        <input
          inputMode="decimal"
          value={draft ?? shown}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          }}
          className="w-full min-w-0 bg-transparent px-2.5 py-2 text-sm text-white outline-none"
        />
        <span className="pr-2.5 text-xs text-slate-500">{units}</span>
      </div>
    </label>
  );
}

/** Top view: the board, and the carving (with its saw groove) centred on it. */
function BoardDiagram({ board, design }: { board: Board; design: { x: number; y: number } }) {
  const W = 150;
  const k = W / Math.max(board.widthMm, board.lengthMm);
  const bw = board.widthMm * k,
    bl = board.lengthMm * k;
  const dw = (design.x + 2 * 1.5) * k,
    dl = (design.y + 2 * 1.5) * k;
  return (
    <svg width={W + 20} height={W + 34} viewBox={`-10 -10 ${W + 20} ${W + 34}`} aria-label="Board top view" className="shrink-0">
      <rect x={(W - bw) / 2} y={(W - bl) / 2} width={bw} height={bl} rx={3} fill="#d6b88c" stroke="#a07a4a" />
      <rect
        x={(W - dw) / 2}
        y={(W - dl) / 2}
        width={dw}
        height={dl}
        rx={2}
        fill="#8a6a42"
        fillOpacity={0.55}
        stroke="#3b2a17"
        strokeDasharray="3 2"
      />
      <line x1={W / 2 - 4} y1={W / 2} x2={W / 2 + 4} y2={W / 2} stroke="#1e293b" />
      <line x1={W / 2} y1={W / 2 - 4} x2={W / 2} y2={W / 2 + 4} stroke="#1e293b" />
      <text x={W / 2} y={W + 18} textAnchor="middle" fontSize="10" fill="#94a3b8">
        front of the machine
      </text>
    </svg>
  );
}
