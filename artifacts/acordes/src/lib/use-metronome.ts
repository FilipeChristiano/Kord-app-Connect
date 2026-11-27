import { useCallback, useEffect, useRef, useState } from "react";

// ── Motor do metrônomo inteligente ────────────────────────────────────────────
// Núcleo compartilhado entre o Metrônomo e o Audio Lab: síntese do clique
// (oscilador) + agendador com lookahead (padrão Chris Wilson). Mantém o tempo
// preciso mesmo com a aba ocupada, agendando os próximos cliques à frente.

export type AccentLevel = "strong" | "medium" | "weak" | "muted";

export const ACCENT_CONFIG: Record<
  AccentLevel,
  { label: string; volume: number; freq: number; peak: number; duration: number }
> = {
  strong: { label: "Forte", volume: 1.0, freq: 1500, peak: 0.7, duration: 0.06 },
  medium: { label: "Médio", volume: 0.7, freq: 1050, peak: 0.49, duration: 0.05 },
  weak: { label: "Fraco", volume: 0.4, freq: 850, peak: 0.28, duration: 0.045 },
  muted: { label: "Mudo", volume: 0, freq: 0, peak: 0, duration: 0 },
};

// Janela de agendamento à frente. 0,2 s absorve travadas curtas da thread
// principal (re-render do React a cada batida, animações no celular) sem perder
// o tempo: os cliques já estão marcados no relógio de áudio.
const SCHEDULE_AHEAD = 0.2; // segundos
const LOOKAHEAD_MS = 25;
// Se o agendador acordar com mais atraso que isto (aba em segundo plano, thread
// travada), a batida "perdida" já passou: em vez de disparar uma rajada de cliques
// atrasados de uma vez, ressincroniza e segue no tempo.
const LATE_RESYNC = 0.05; // segundos

/**
 * Latência de saída (s): o tempo entre o instante agendado no AudioContext e o
 * som sair de fato no alto-falante/fone. Com fone Bluetooth chega a 150–300 ms.
 * Usada para o indicador VISUAL acender junto com o som que se ouve (e não
 * adiantado em relação a ele).
 */
export function getOutputLatency(ctx: AudioContext): number {
  const withOut = ctx as AudioContext & { outputLatency?: number };
  const out = typeof withOut.outputLatency === "number" ? withOut.outputLatency : 0;
  const base = typeof ctx.baseLatency === "number" ? ctx.baseLatency : 0;
  const v = out > 0 ? out : base;
  return Number.isFinite(v) ? Math.min(0.5, Math.max(0, v)) : 0;
}

// ── Núcleo do agendador (puro, testável) ──────────────────────────────────────
export interface TickState {
  /** Instante (relógio do AudioContext) do próximo clique a agendar. */
  nextTime: number;
  /** Posição do clique dentro do compasso (0..beats*mult-1). */
  tick: number;
}

export interface TickEvent {
  time: number;
  beatIndex: number;
  onBeat: boolean;
  level: AccentLevel;
}

/**
 * Devolve os cliques que caem na janela [now, now + ahead) e avança o estado.
 * 1 tempo = 60/bpm; cada clique = (60/bpm) / mult / pulseFactor.
 */
export function collectTicks(
  state: TickState,
  now: number,
  cfg: MetronomeConfig,
  ahead: number = SCHEDULE_AHEAD,
): TickEvent[] {
  const out: TickEvent[] = [];
  const bpm = Number.isFinite(cfg.bpm) && cfg.bpm > 0 ? cfg.bpm : 0;
  if (bpm === 0) return out;

  // Atraso grande (thread travada / aba em segundo plano): não despeja cliques
  // vencidos de uma vez; recomeça logo à frente, mantendo a posição no compasso.
  if (now - state.nextTime > LATE_RESYNC) state.nextTime = now + 0.02;

  const mult = Math.max(1, cfg.subdivisionMultiplier);
  const beats = Math.max(1, cfg.beatsPerBar);
  const totalTicks = beats * mult;
  const pulse = cfg.pulseFactor && cfg.pulseFactor > 0 ? cfg.pulseFactor : 1;
  const secondsPerTick = 60 / bpm / mult / pulse;

  let guard = 0;
  while (state.nextTime < now + ahead && guard++ < 256) {
    const beatIndex = Math.floor(state.tick / mult);
    const onBeat = state.tick % mult === 0;
    out.push({
      time: state.nextTime,
      beatIndex,
      onBeat,
      level: onBeat ? (cfg.accents[beatIndex] ?? "weak") : "weak",
    });
    state.nextTime += secondsPerTick;
    state.tick = (state.tick + 1) % totalTicks;
  }
  return out;
}

// ── Som do clique (oscilador sintetizado) ────────────────────────────────────
// Função compartilhada: agenda um clique no `time` (relógio do AudioContext),
// roteado por `destination` (permite um ganho mestre para controlar o volume).
export function playClick(
  ctx: AudioContext,
  destination: AudioNode,
  time: number,
  kind: AccentLevel | "subdivision",
): void {
  // Tique da subdivisão: mais grave e mais suave que os tempos, mas com volume
  // suficiente para ser ouvido com clareza entre os cliques principais.
  let freq = 640;
  let peak = 0.24;
  let duration = 0.035;

  if (kind === "subdivision") {
    freq = 640;
    peak = 0.24;
    duration = 0.035;
  } else {
    const cfg = ACCENT_CONFIG[kind];
    if (cfg.peak <= 0) return; // "Mudo" — não emite som
    freq = cfg.freq;
    peak = cfg.peak;
    duration = cfg.duration;
  }

  const osc = ctx.createOscillator();
  const gain = ctx.createGain();

  osc.type = "triangle";
  osc.frequency.setValueAtTime(freq, time);

  gain.gain.setValueAtTime(0, time);
  gain.gain.linearRampToValueAtTime(peak, time + 0.002);
  gain.gain.exponentialRampToValueAtTime(0.0001, time + duration);

  osc.connect(gain);
  gain.connect(destination);

  osc.start(time);
  osc.stop(time + duration + 0.02);
}

export interface MetronomeConfig {
  bpm: number;
  beatsPerBar: number;
  /** Ticks por tempo: 1 = sem subdivisão, 2 = colcheias, 4 = semicolcheias. */
  subdivisionMultiplier: number;
  /** Acentuação por tempo (índice 0 = tempo 1). */
  accents: AccentLevel[];
  /**
   * Cliques de "tempo" por unidade de BPM (padrão 1). Em compasso composto com o
   * BPM referindo-se à semínima pontuada (6/8, 9/8, 12/8), cada colcheia dura
   * 1/3 do pulso, então vale 3.
   */
  pulseFactor?: number;
}

export interface UseMetronome {
  isPlaying: boolean;
  /** Tempo atual do compasso (0..beatsPerBar-1), sincronizado ao áudio. */
  currentBeat: number;
  start: () => Promise<void>;
  stop: () => void;
  toggle: () => void;
  /** Reinicia a contagem do compasso (sem parar), p/ trocas de compasso/preset. */
  resetBeat: () => void;
}

export function useMetronome(config: MetronomeConfig): UseMetronome {
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentBeat, setCurrentBeat] = useState(0);

  // ── Refs do agendador (Web Audio) ──────────────────────────────────────────
  const audioCtxRef = useRef<AudioContext | null>(null);
  const nextNoteTimeRef = useRef(0);
  const currentTickRef = useRef(0);
  const schedulerIdRef = useRef<number | null>(null);
  const beatQueueRef = useRef<{ tick: number; time: number }[]>([]);
  const rafIdRef = useRef<number | null>(null);
  const isRunningRef = useRef(false);

  // Configuração viva (lida dentro do agendador sem recriar o loop)
  const cfgRef = useRef(config);
  useEffect(() => {
    cfgRef.current = config;
  }, [config]);

  // ── Agendador com lookahead (padrão Chris Wilson) ──────────────────────────
  const scheduler = useCallback(() => {
    const ctx = audioCtxRef.current;
    if (!ctx) return;

    const state: TickState = {
      nextTime: nextNoteTimeRef.current,
      tick: currentTickRef.current,
    };
    const events = collectTicks(state, ctx.currentTime, cfgRef.current);
    nextNoteTimeRef.current = state.nextTime;
    currentTickRef.current = state.tick;

    for (const ev of events) {
      if (ev.onBeat) {
        playClick(ctx, ctx.destination, ev.time, ev.level);
        beatQueueRef.current.push({ tick: ev.beatIndex, time: ev.time });
      } else {
        playClick(ctx, ctx.destination, ev.time, "subdivision");
      }
    }
  }, []);

  // ── Loop visual sincronizado com o áudio ───────────────────────────────────
  // O indicador acende na hora em que o clique é OUVIDO (instante agendado +
  // latência de saída), não quando é agendado — senão fica adiantado no fone.
  const visualLoop = useCallback(() => {
    const ctx = audioCtxRef.current;
    if (ctx) {
      const now = ctx.currentTime - getOutputLatency(ctx);
      while (beatQueueRef.current.length > 0 && beatQueueRef.current[0].time <= now) {
        const beat = beatQueueRef.current.shift()!;
        setCurrentBeat(beat.tick);
      }
    }
    rafIdRef.current = requestAnimationFrame(visualLoop);
  }, []);

  // ── Start / Stop ───────────────────────────────────────────────────────────
  const stop = useCallback(() => {
    if (schedulerIdRef.current !== null) {
      window.clearInterval(schedulerIdRef.current);
      schedulerIdRef.current = null;
    }
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    beatQueueRef.current = [];
    currentTickRef.current = 0;
    setCurrentBeat(0);
    setIsPlaying(false);
    isRunningRef.current = false;
  }, []);

  const start = useCallback(async () => {
    if (isRunningRef.current) return;
    isRunningRef.current = true;

    // Defensive: limpa qualquer loop órfão antes de iniciar
    if (schedulerIdRef.current !== null) {
      window.clearInterval(schedulerIdRef.current);
      schedulerIdRef.current = null;
    }
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }

    if (!audioCtxRef.current) {
      const Ctor: typeof AudioContext =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      audioCtxRef.current = new Ctor();
    }
    const ctx = audioCtxRef.current;
    if (ctx.state === "suspended") {
      try {
        await ctx.resume();
      } catch {
        // Sem permissão de áudio (gesto do usuário ausente): desfaz o estado de
        // "tocando" para o botão não ficar preso.
        isRunningRef.current = false;
        return;
      }
    }
    currentTickRef.current = 0;
    beatQueueRef.current = [];
    nextNoteTimeRef.current = ctx.currentTime + 0.05;
    setIsPlaying(true);
    schedulerIdRef.current = window.setInterval(scheduler, LOOKAHEAD_MS);
    rafIdRef.current = requestAnimationFrame(visualLoop);
  }, [scheduler, visualLoop]);

  const toggle = useCallback(() => {
    if (isRunningRef.current) stop();
    else void start();
  }, [start, stop]);

  // Reinicia a contagem do compasso sem interromper a reprodução.
  const resetBeat = useCallback(() => {
    currentTickRef.current = 0;
    beatQueueRef.current = [];
    setCurrentBeat(0);
  }, []);

  // Limpeza ao desmontar
  useEffect(() => {
    return () => {
      if (schedulerIdRef.current !== null) window.clearInterval(schedulerIdRef.current);
      if (rafIdRef.current !== null) cancelAnimationFrame(rafIdRef.current);
      if (audioCtxRef.current) audioCtxRef.current.close().catch(() => {});
    };
  }, []);

  return { isPlaying, currentBeat, start, stop, toggle, resetBeat };
}

// ── Metrônomo sincronizado a uma fonte externa (ex.: faixa de áudio) ──────────
// Em vez de um transporte próprio, este motor agenda os cliques alinhados à
// posição de reprodução de outra faixa (o instrumental, na mesa de mistura).
// Assim o metrônomo fica "embutido" no áudio: toca junto, no tempo da música,
// com um ganho mestre próprio para controlar o volume do clique.

export interface SyncedMetronomeConfig {
  /** Posição atual da faixa-mestre, em segundos. */
  getPosition: () => number;
  bpm: number;
  beatsPerBar: number;
  /**
   * Fase da grade: posição (s) da batida 0 no tempo da música. As batidas caem
   * em `beatOffsetSec + n·(60/bpm)`. Sem isso, o clique fica deslocado por um
   * erro constante (a batida 1 quase nunca cai em t=0; há introdução antes).
   */
  beatOffsetSec: number;
  /**
   * Compensação de latência (s) entre o áudio em streaming (elemento <audio>) e
   * o relógio do Web Audio que toca o clique. Os dois caminhos de saída têm
   * latências um pouco diferentes, então o clique tende a soar levemente à
   * FRENTE da música. Um valor POSITIVO atrasa o clique para colá-lo na música.
   * É uma calibração por dispositivo (a latência varia entre aparelhos).
   */
  syncOffsetSec: number;
  /**
   * Lista de INSTANTES (s, no tempo da música) de cada batida detectada por
   * rastreamento profissional (beat tracking) no servidor. Quando presente, o
   * clique cai EXATAMENTE em cada batida real da música — em vez de uma grade
   * rígida (bpm + fase) estimada. É o que mantém o clique colado mesmo com
   * pequenas variações de andamento. Deve estar ordenada. Sem ela (ou com menos
   * de 2 batidas), o motor volta para a grade baseada no BPM.
   */
  beatTimes?: number[];
  /** Volume do clique (0..1). */
  volume: number;
  /**
   * Grafo de áudio compartilhado (opcional). Quando presente, os cliques são
   * agendados no MESMO AudioContext em que a música toca (a música entra no
   * grafo via MediaElementSource). Assim o clique e o áudio compartilham o
   * MESMO relógio de saída — some a diferença de latência entre o <audio> em
   * streaming e o Web Audio que sempre deixava o clique levemente adiantado.
   * É exatamente como o módulo "Metrônomo" fica preciso: ele toca o trecho por
   * BufferSource e agenda o clique no mesmo ctx. Sem isso, o motor cria o
   * próprio AudioContext (comportamento antigo, com a calibração de latência).
   */
  getAudioGraph?: () => { ctx: AudioContext; destination: AudioNode } | null;
}

export interface UseSyncedMetronome {
  currentBeat: number;
  start: () => Promise<void>;
  stop: () => void;
}

// Quanto agendamos à frente, no relógio do AudioContext. Uma janela larga deixa
// o metrônomo imune a travadas da thread principal (ex.: arrastar um fader):
// mesmo que o agendador atrase, as batidas já foram marcadas no relógio de áudio.
const SYNCED_SCHEDULE_AHEAD = 0.25; // segundos
// Acima deste desvio entre a posição real da música e a prevista pela âncora,
// reancoramos suavemente (mantendo a contagem) para colar de volta no tempo.
const DRIFT_CORRECTION = 0.045; // segundos
// Acima deste salto, tratamos como seek/pausa: reancoramos e recontamos do zero.
const SEEK_JUMP = 0.4; // segundos
// Re-sincronização suave no grafo compartilhado: se a música ficar defasada do
// clique de forma ESTÁVEL (ex.: o <audio> travou/rebuferizou por 0,1–0,3 s, abaixo
// do SEEK_JUMP), o clique ficaria deslocado para sempre. Olhamos a MEDIANA dos
// últimos desvios — o jitter de leitura do currentTime não passa na mediana, só
// um deslocamento real — e corrigimos aos poucos (sem estalo nem "arrasto").
const SLEW_WINDOW = 12; // leituras (~300 ms com o agendador a 25 ms)
const SLEW_THRESHOLD = 0.03; // só age acima de 30 ms de desvio estável
const SLEW_MAX_SPREAD = 0.03; // leituras muito dispersas = jitter, não age
const SLEW_STEP = 0.03; // corrige no máximo 30 ms por vez

export function useSyncedMetronome(config: SyncedMetronomeConfig): UseSyncedMetronome {
  const [currentBeat, setCurrentBeat] = useState(0);

  const audioCtxRef = useRef<AudioContext | null>(null);
  // Se `true`, o AudioContext foi criado por este motor e deve ser fechado ao
  // desmontar. Quando o grafo é COMPARTILHADO (mesa de mistura), quem o criou é
  // dono dele — aqui só nos conectamos, sem fechar.
  const ownsCtxRef = useRef(true);
  const masterGainRef = useRef<GainNode | null>(null);
  const schedulerIdRef = useRef<number | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const beatQueueRef = useRef<{ beat: number; time: number }[]>([]);
  const runningRef = useRef(false);

  // Âncora: mapeamento estável entre a posição da música (s) e o relógio do
  // AudioContext (s). Todas as batidas derivam DAÍ — não da posição "ao vivo"
  // (que tem jitter) lida a cada tique. Só reancoramos quando há desvio real.
  const anchorSongRef = useRef(0);
  const anchorCtxRef = useRef(0);
  const nextBeatRef = useRef(0); // índice absoluto da próxima batida a agendar
  const secPerBeatRef = useRef(0);
  const beatOffsetRef = useRef(0); // fase corrente da grade (s)
  const syncOffsetRef = useRef(0); // compensação de latência corrente (s)
  // Lista de batidas corrente (modo "mapa de batidas"). null = grade por BPM.
  const beatTimesRef = useRef<number[] | null>(null);
  // Após reancorar (mudança de BPM/fase/calibração ou seek), as batidas já
  // agendadas na janela de lookahead continuam tocando (não dá p/ cancelá-las
  // sem estalo). Seguramos o agendamento das NOVAS batidas até este instante do
  // relógio para não sobrepor cliques (evita "duplo"/flam ao calibrar ao vivo).
  const holdUntilRef = useRef(0);
  // Últimos desvios (posição real − prevista) para a re-sincronização suave.
  const diffHistoryRef = useRef<number[]>([]);

  const cfgRef = useRef(config);
  useEffect(() => {
    cfgRef.current = config;
  }, [config]);

  // Volume do clique aplicado ao ganho mestre (transição suave, sem estalos).
  useEffect(() => {
    const g = masterGainRef.current;
    const ctx = audioCtxRef.current;
    if (g && ctx) g.gain.setTargetAtTime(Math.max(0, config.volume), ctx.currentTime, 0.01);
  }, [config.volume]);

  // (Re)ancora o mapeamento música↔AudioContext na posição informada. A próxima
  // batida respeita a fase: as batidas caem em `offset + n·secPerBeat`.
  const anchorAt = useCallback(
    (songPos: number, ctxNow: number, secPerBeat: number, offset: number, beatTimes?: number[] | null) => {
      anchorSongRef.current = songPos;
      anchorCtxRef.current = ctxNow;
      if (beatTimes && beatTimes.length >= 2) {
        // Modo mapa de batidas: próxima batida = primeira cujo instante é >= à
        // posição atual da música (busca binária na lista ordenada).
        let lo = 0;
        let hi = beatTimes.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (beatTimes[mid] < songPos) lo = mid + 1;
          else hi = mid;
        }
        nextBeatRef.current = lo;
      } else {
        nextBeatRef.current = Math.ceil((songPos - offset) / secPerBeat - 1e-6);
      }
    },
    [],
  );

  const scheduler = useCallback(() => {
    const ctx = audioCtxRef.current;
    const master = masterGainRef.current;
    if (!ctx || !master) return;

    const { getPosition, bpm, beatsPerBar, beatOffsetSec, syncOffsetSec, beatTimes } = cfgRef.current;
    // Modo "mapa de batidas": clicamos nos instantes reais detectados (estilo
    // profissional). Sem lista válida, voltamos para a grade baseada no BPM.
    const map = Array.isArray(beatTimes) && beatTimes.length >= 2 ? beatTimes : null;
    if (!map && (!bpm || bpm <= 0)) return;

    const secPerBeat = bpm > 0 ? 60 / bpm : 0;
    const offset = Number.isFinite(beatOffsetSec) ? beatOffsetSec : 0;
    const syncOffset = Number.isFinite(syncOffsetSec) ? syncOffsetSec : 0;
    const beats = Math.max(1, beatsPerBar);
    const ctxNow = ctx.currentTime;
    const actualSong = getPosition();

    // A música ainda não começou de fato (buffering pós-play): a posição fica
    // colada em ~0 por alguns instantes. Se agendássemos agora, sairia um clique
    // prematuro seguido de um vão até a música entrar ("primeiro clique + espaço").
    // Mantemos a âncora colada no zero e só começamos a agendar quando a posição
    // realmente avança — aí a contagem entra já alinhada.
    if (actualSong <= 0.01) {
      secPerBeatRef.current = secPerBeat;
      beatOffsetRef.current = offset;
      syncOffsetRef.current = syncOffset;
      beatTimesRef.current = map;
      anchorAt(actualSong, ctxNow, secPerBeat, offset, map);
      beatQueueRef.current = [];
      return;
    }

    // Se a FONTE da grade mudou (lista de batidas, BPM, fase ou calibração), a
    // contagem perde o sentido (ou as batidas já agendadas ficariam fora): reancora.
    const beatTimesChanged = map !== beatTimesRef.current;
    const gridChanged = secPerBeat !== secPerBeatRef.current || offset !== beatOffsetRef.current;
    if (beatTimesChanged || syncOffset !== syncOffsetRef.current || (!map && gridChanged)) {
      secPerBeatRef.current = secPerBeat;
      beatOffsetRef.current = offset;
      syncOffsetRef.current = syncOffset;
      beatTimesRef.current = map;
      anchorAt(actualSong, ctxNow, secPerBeat, offset, map);
      beatQueueRef.current = [];
      holdUntilRef.current = ctxNow + SYNCED_SCHEDULE_AHEAD;
      diffHistoryRef.current = [];
    } else {
      // Posição prevista pela âncora vs. posição real da música.
      const predicted = anchorSongRef.current + (ctxNow - anchorCtxRef.current);
      const diff = actualSong - predicted;
      if (Math.abs(diff) > SEEK_JUMP) {
        // Salto grande (seek/pausa-retomada): recontagem a partir da nova posição.
        anchorAt(actualSong, ctxNow, secPerBeat, offset, map);
        beatQueueRef.current = [];
        holdUntilRef.current = ctxNow + SYNCED_SCHEDULE_AHEAD;
        diffHistoryRef.current = [];
      } else if (!ownsCtxRef.current) {
        // Grafo compartilhado: a grade corre livre no relógio do ctx (sem perseguir
        // o jitter do currentTime). Só corrigimos um desvio ESTÁVEL (mediana),
        // aos poucos — cobre travadas/rebuffer menores que o SEEK_JUMP.
        const hist = diffHistoryRef.current;
        hist.push(diff);
        if (hist.length > SLEW_WINDOW) hist.shift();
        if (hist.length === SLEW_WINDOW) {
          const sorted = [...hist].sort((a, b) => a - b);
          const med = sorted[SLEW_WINDOW >> 1];
          const spread = sorted[SLEW_WINDOW - 1] - sorted[0];
          if (Math.abs(med) > SLEW_THRESHOLD && spread < SLEW_MAX_SPREAD) {
            // med > 0: a música está À FRENTE da prevista → as batidas vêm mais cedo.
            anchorSongRef.current += Math.max(-SLEW_STEP, Math.min(SLEW_STEP, med));
            diffHistoryRef.current = [];
          }
        }
      } else if (Math.abs(diff) > DRIFT_CORRECTION) {
        // Desvio pequeno: só corrigimos quando o clique roda num AudioContext
        // SEPARADO da música (sem grafo compartilhado) — aí é preciso perseguir
        // a posição do <audio> para colar na música.
        //
        // COM o grafo compartilhado (mesa de mistura), o clique divide o MESMO
        // relógio de saída da música — exatamente como o módulo "Metrônomo", que
        // roda LIVRE no relógio do AudioContext. O `currentTime` do <audio> é
        // atualizado em blocos e desliza um pouco desse relógio real de saída;
        // persegui-lo aqui só ARRASTA o clique (deixa "atrasando"). Então, no
        // grafo compartilhado, deixamos a grade correr livre no ctx e só
        // reancoramos em saltos grandes (seek/pausa), no ramo acima — é isso que
        // dá a MESMA precisão do módulo Metrônomo.
        anchorSongRef.current = actualSong;
        anchorCtxRef.current = ctxNow;
      }
    }

    // Agenda todas as batidas que caem dentro da janela de lookahead, derivando
    // o instante no relógio do AudioContext a partir da âncora (estável).
    const windowEndCtx = ctxNow + SYNCED_SCHEDULE_AHEAD;
    // Trava de segurança contra loop infinito se o BPM for absurdamente alto.
    let guard = 0;
    for (;;) {
      if (guard++ > 512) break;
      const n = nextBeatRef.current;
      let songTime: number;
      if (map) {
        if (n >= map.length) break; // acabaram as batidas detectadas
        songTime = map[n];
      } else {
        songTime = offset + n * secPerBeat;
      }
      // `syncOffset` (positivo) atrasa o clique para compensar a latência do
      // áudio em streaming e colá-lo exatamente na música.
      const ctxTime = anchorCtxRef.current + (songTime - anchorSongRef.current) + syncOffset;
      if (ctxTime < ctxNow - 0.005 || ctxTime < holdUntilRef.current) {
        // Batida já passou (atraso/seek à frente) OU está dentro da janela
        // "segurada" pós-reancoragem (já coberta pelos cliques antigos): pula
        // sem tocar para não sobrepor.
        nextBeatRef.current = n + 1;
        continue;
      }
      if (ctxTime > windowEndCtx) break;
      const beatInBar = ((n % beats) + beats) % beats;
      // Mixer: todas as batidas iguais, sem acentuação forte no tempo 1.
      playClick(ctx, master, ctxTime, "weak");
      beatQueueRef.current.push({ beat: beatInBar, time: ctxTime });
      nextBeatRef.current = n + 1;
    }
  }, [anchorAt]);

  const visualLoop = useCallback(() => {
    const ctx = audioCtxRef.current;
    if (ctx) {
      // Acende junto com o som ouvido (instante agendado + latência de saída).
      const now = ctx.currentTime - getOutputLatency(ctx);
      while (beatQueueRef.current.length > 0 && beatQueueRef.current[0].time <= now) {
        const b = beatQueueRef.current.shift()!;
        setCurrentBeat(b.beat);
      }
    }
    rafIdRef.current = requestAnimationFrame(visualLoop);
  }, []);

  const stop = useCallback(() => {
    runningRef.current = false;
    if (schedulerIdRef.current !== null) {
      window.clearInterval(schedulerIdRef.current);
      schedulerIdRef.current = null;
    }
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    beatQueueRef.current = [];
    setCurrentBeat(0);
  }, []);

  const start = useCallback(async () => {
    if (runningRef.current) return;

    const shared = cfgRef.current.getAudioGraph?.() ?? null;
    if (shared && audioCtxRef.current !== shared.ctx) {
      // Grafo compartilhado (mesa de mistura): agenda no MESMO ctx da música.
      // Se antes usávamos um ctx próprio, descarta-o; se o ctx compartilhado
      // mudou (nova faixa recriou o grafo), re-vincula o ganho mestre.
      if (ownsCtxRef.current && audioCtxRef.current) {
        audioCtxRef.current.close().catch(() => {});
      }
      const master = shared.ctx.createGain();
      master.gain.setValueAtTime(Math.max(0, cfgRef.current.volume), shared.ctx.currentTime);
      master.connect(shared.destination);
      audioCtxRef.current = shared.ctx;
      masterGainRef.current = master;
      ownsCtxRef.current = false;
    } else if (!audioCtxRef.current) {
      const Ctor: typeof AudioContext =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new Ctor();
      const master = ctx.createGain();
      master.gain.setValueAtTime(Math.max(0, cfgRef.current.volume), ctx.currentTime);
      master.connect(ctx.destination);
      audioCtxRef.current = ctx;
      masterGainRef.current = master;
      ownsCtxRef.current = true;
    }
    const ctx = audioCtxRef.current!;
    if (ctx.state === "suspended") await ctx.resume();

    const bpm = cfgRef.current.bpm;
    const secPerBeat = bpm > 0 ? 60 / bpm : 0;
    const offset = Number.isFinite(cfgRef.current.beatOffsetSec) ? cfgRef.current.beatOffsetSec : 0;
    const syncOffset = Number.isFinite(cfgRef.current.syncOffsetSec) ? cfgRef.current.syncOffsetSec : 0;
    const map =
      Array.isArray(cfgRef.current.beatTimes) && cfgRef.current.beatTimes.length >= 2
        ? cfgRef.current.beatTimes
        : null;
    secPerBeatRef.current = secPerBeat;
    beatOffsetRef.current = offset;
    syncOffsetRef.current = syncOffset;
    beatTimesRef.current = map;
    beatQueueRef.current = [];
    diffHistoryRef.current = [];
    if (map || secPerBeat > 0) {
      anchorAt(cfgRef.current.getPosition(), ctx.currentTime, secPerBeat, offset, map);
    }

    runningRef.current = true;
    schedulerIdRef.current = window.setInterval(scheduler, LOOKAHEAD_MS);
    rafIdRef.current = requestAnimationFrame(visualLoop);
  }, [anchorAt, scheduler, visualLoop]);

  useEffect(() => {
    return () => {
      if (schedulerIdRef.current !== null) window.clearInterval(schedulerIdRef.current);
      if (rafIdRef.current !== null) cancelAnimationFrame(rafIdRef.current);
      // Só fecha o ctx se for NOSSO. O grafo compartilhado é fechado por quem o
      // criou (a mesa de mistura), ao trocar de faixa/desmontar.
      if (ownsCtxRef.current && audioCtxRef.current) audioCtxRef.current.close().catch(() => {});
    };
  }, []);

  return { currentBeat, start, stop };
}
