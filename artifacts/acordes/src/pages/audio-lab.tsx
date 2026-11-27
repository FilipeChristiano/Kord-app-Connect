import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  AudioWaveform,
  UploadCloud,
  Loader2,
  Music2,
  Gauge,
  Clock,
  FileAudio,
  RotateCcw,
  Wand2,
  Info,
  AlertTriangle,
  Copy,
  Check,
  Pencil,
  Mic,
  Square,
  Search,
  Sparkles,
  ChevronRight,
  Youtube,
  Headphones,
  Download,
  Music,
  Play,
  Pause,
  Volume2,
  Minus,
  Plus,
  Heart,
} from "lucide-react";
import { useLocation } from "wouter";
import {
  analyzeAudioBuffer,
  decodeAudioFile,
  formatDuration,
  type AnalysisStep,
  type AudioAnalysisResult,
} from "@/lib/audio-analysis";
import { transcribeAudio, type TranscribeOutcome } from "@/lib/transcription";
import { captureYoutubeAudio, isYoutubeCaptureSupported } from "@/lib/youtube-capture";
import { analyzeChordsRemote } from "@/lib/chord-remote";
import {
  fetchCifra,
  fetchCifraByLyrics,
  fetchYoutubeAudio,
  pickCifra,
  prepareStemsUpload,
  pollStemsStatus,
  stemsFileUrl,
  type FetchedCifra,
  type CifraCandidate,
} from "@/lib/cifra-remote";
import {
  fileToAudioBuffer,
  makeInstrumentalViaWorker,
  emphasizeVocalsViaWorker,
  encodeWav,
  MonoSourceError,
} from "@/lib/audio-stems";
import { LiveStudioPlayer } from "@/lib/audio-live";
import {
  analyzeBpm,
  type BpmOption,
  type BpmRelation,
  type DetectedTimeSignature,
} from "@/lib/bpm-detector";
import { useSyncedMetronome } from "@/lib/use-metronome";
import {
  classifyLine,
  transposeChart,
  parseKeyName,
  keyName,
  keyOptions,
  preferFlatsForKey,
  detectKeyFromChart,
} from "@/lib/chord-transpose";
import { cn } from "@/lib/utils";
import { useIsActive } from "@/components/KeepAlive";
import { useCifrasFavoritas } from "@/hooks/use-cifras-favoritas";
import { processChordChartFull, type SophisticationLevel } from "@/data/substitutions";

const MAX_SIZE = 50 * 1024 * 1024; // 50MB
const MAX_DURATION = 15 * 60; // 15 minutos (limita memória/CPU mesmo com arquivos comprimidos)
const MAX_RECORD_SECONDS = 30; // gravação de canto: um trecho curto já identifica a música
const ACCEPT = ".mp3,.wav,.m4a,audio/mpeg,audio/wav,audio/x-m4a,audio/mp4,audio/*";

const STEPS: { key: AnalysisStep; label: string }[] = [
  { key: "lendo", label: "Lendo o áudio" },
  { key: "tom", label: "Detectando o tom" },
  { key: "bpm", label: "Detectando o BPM" },
  { key: "acordes", label: "Refinando a análise" },
  { key: "finalizando", label: "Gerando o resultado" },
];

type Phase = "idle" | "analyzing" | "result" | "error";
type InputMode = "upload" | "record" | "search";
// Estado do pipeline que identifica a música pela letra e busca a cifra pronta.
type CifraStatus = "idle" | "transcribing" | "searching" | "done" | "failed";

// Chave usada para enviar a cifra montada ao Sofisticador de Cifras.
// O mesmo literal é lido em chord-substitutor.tsx.
const SOFISTICADOR_PREFILL_KEY = "harmonic:sofisticador:prefill";

function isAllowedFile(file: File): boolean {
  const name = file.name.toLowerCase();
  return /\.(mp3|wav|m4a)$/.test(name) || file.type.startsWith("audio/");
}

function formatClock(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) ? Math.max(0, totalSeconds) : 0;
  const m = Math.floor(safe / 60);
  const s = Math.floor(safe % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

// Mensagem amigável a partir de uma falha de transcrição.
function transcribeErrorMessage(outcome: Extract<TranscribeOutcome, { ok: false }>): string {
  switch (outcome.reason) {
    case "external_processing_required":
      return "A transcrição automática não está ativa neste ambiente no momento. Você pode ajustar o nome da música abaixo.";
    case "empty":
      return "Nenhum áudio para transcrever.";
    case "unauthorized":
      return "Sua sessão expirou. Atualize a página e entre novamente.";
    default:
      return (
        outcome.message ||
        "Não consegui entender a letra desse áudio. Tente um trecho mais limpo (voz clara) ou ajuste o nome da música abaixo."
      );
  }
}

// ── Renderização nativa da cifra (folha de cifra) ─────────────────────────────
// Classificamos cada linha e estilizamos: seções viram etiquetas, acordes ganham
// cor e a letra fica legível. O alinhamento acorde-sobre-letra é preservado com
// fonte monoespaçada e bastante respiro vertical para facilitar a leitura.

// A classificação de linhas e a transposição vivem em "@/lib/chord-transpose"
// para que a renderização da cifra e a mudança de tom usem a mesma lógica.

function SectionLabel({ text }: { text: string }) {
  return (
    <span className="inline-block font-sans text-xs font-semibold uppercase tracking-wider text-primary bg-primary/10 border border-primary/20 rounded-md px-2.5 py-1">
      {text}
    </span>
  );
}

// Quebra uma linha de acordes em tokens, ignorando separadores soltos.
function chordRowTokens(s: string): string[] {
  return s.trim().split(/\s+/).filter((t) => t && !/^[()|]+$/.test(t));
}

// Fileira de acordes com espaçamento uniforme (intro/solo/passagem sem letra).
function ChordRow({ source }: { source: string }) {
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-primary font-semibold tracking-wide">
      {chordRowTokens(source).map((t, k) => (
        <span key={k}>{t}</span>
      ))}
    </div>
  );
}

function ChordSheet({ text }: { text: string }) {
  const lines = text.replace(/\r/g, "").split("\n");
  const kinds = lines.map(classifyLine);

  // Uma linha de acordes é "instrumental" quando a próxima linha com conteúdo
  // NÃO é uma letra — aí os recuos enormes da fonte não alinham nada e podem
  // ser normalizados. Se houver letra embaixo, mantemos o alinhamento exato.
  const isInstrumental = (i: number): boolean => {
    for (let j = i + 1; j < lines.length; j++) {
      if (kinds[j] !== "blank") return kinds[j] !== "lyric";
    }
    return true;
  };

  return (
    <div className="w-full overflow-x-auto rounded-2xl border border-foreground/10 bg-secondary/30 px-5 py-5 sm:px-7 sm:py-6 font-mono text-[13px] sm:text-[15px] leading-[1.85] notranslate" translate="no">
      {lines.map((line, i) => {
        const kind = kinds[i];
        if (kind === "blank") return <div key={i} className="h-5" aria-hidden />;
        if (kind === "section") {
          return (
            <div key={i} className="mt-7 mb-2 first:mt-0">
              <SectionLabel text={line.trim().replace(/^\[|\]$/g, "")} />
            </div>
          );
        }
        // Linha que começa com [Seção] seguida de acordes na mesma linha. Se
        // houver letra logo abaixo, preserva o alinhamento; senão, fileira limpa.
        const inline = line.match(/^\s*\[([^\]]+)\]\s*(.*)$/);
        if (inline && inline[2].trim()) {
          return (
            <div key={i} className="mt-7 first:mt-0">
              <div className="mb-2">
                <SectionLabel text={inline[1]} />
              </div>
              {isInstrumental(i) ? (
                <ChordRow source={inline[2]} />
              ) : (
                <div className="whitespace-pre text-primary font-semibold tracking-wide">
                  {inline[2]}
                </div>
              )}
            </div>
          );
        }
        if (kind === "chords") {
          // Sem letra embaixo → normaliza; com letra embaixo → preserva a grade.
          if (isInstrumental(i)) {
            return <ChordRow key={i} source={line} />;
          }
          return (
            <div key={i} className="whitespace-pre text-primary font-semibold tracking-wide">
              {line || " "}
            </div>
          );
        }
        if (kind === "annotation") {
          return (
            <div key={i} className="whitespace-pre text-foreground/40 italic">
              {line || " "}
            </div>
          );
        }
        if (kind === "tab") {
          return (
            <div key={i} className="whitespace-pre text-foreground/40">
              {line || " "}
            </div>
          );
        }
        return (
          <div key={i} className="whitespace-pre text-foreground/90">
            {line || " "}
          </div>
        );
      })}
    </div>
  );
}

export default function AudioLab() {
  const [, navigate] = useLocation();

  const [phase, setPhase] = useState<Phase>("idle");
  const [inputMode, setInputMode] = useState<InputMode | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [fileName, setFileName] = useState<string>("");
  const [step, setStep] = useState<AnalysisStep>("lendo");
  const [error, setError] = useState<string>("");

  const [result, setResult] = useState<AudioAnalysisResult | null>(null);

  // ── Gravação (cantar) ──────────────────────────────────────────────────────
  const [isRecording, setIsRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);

  // ── Identificação da música + cifra pronta ─────────────────────────────────
  const [cifraStatus, setCifraStatus] = useState<CifraStatus>("idle");
  const [cifraNotice, setCifraNotice] = useState("");
  const [cifraMeta, setCifraMeta] = useState<FetchedCifra | null>(null);
  const [cifraQuery, setCifraQuery] = useState(""); // rede de segurança: ajustar nome
  const [searchTitle, setSearchTitle] = useState(""); // busca por título na tela inicial
  const [cifraVersions, setCifraVersions] = useState<CifraCandidate[]>([]); // versões sugeridas
  const [pickingId, setPickingId] = useState<string | null>(null); // versão sendo carregada

  // ── Cifra exibida ──────────────────────────────────────────────────────────
  const [chart, setChart] = useState("");
  const [chartReady, setChartReady] = useState(false);
  const [editingChart, setEditingChart] = useState(false);
  const [copied, setCopied] = useState(false);

  // ── Mudar o tom (transposição) ─────────────────────────────────────────────
  // `transpose` é o deslocamento em semitons sobre o tom-base da cifra exibida.
  // `baseKeyName` é o tom da cifra quando transpose = 0 (vem do tom marcado na
  // cifra ou, quando ausente, é detectado pelos próprios acordes).
  const [transpose, setTranspose] = useState(0);
  const [baseKeyName, setBaseKeyName] = useState<string | null>(null);

  // Estúdio de áudio
  const [stemFileName, setStemFileName] = useState(""); // áudio carregado para o estúdio

  // ── "Sem voz" AO VIVO (cancelamento de centro em tempo real) ───────────────
  const [liveStarted, setLiveStarted] = useState(false); // já começou a tocar
  const [liveLoading, setLiveLoading] = useState(false); // preparando o áudio para tocar
  const [liveActive, setLiveActive] = useState(true); // efeito "sem voz" ligado
  const [liveError, setLiveError] = useState("");
  const liveAudioRef = useRef<HTMLAudioElement | null>(null);
  const livePlayerRef = useRef<LiveStudioPlayer | null>(null);
  const liveBlobUrlRef = useRef<string | null>(null); // blob do arquivo enviado (revogar)

  // ── "Voz em destaque" (STFT pesado, fora da thread principal) ──────────────
  const [vocalsBusy, setVocalsBusy] = useState(false);
  const [vocalsFetching, setVocalsFetching] = useState(false); // baixando o áudio do YouTube
  const [vocalsProgress, setVocalsProgress] = useState(0);
  const [vocalsUrl, setVocalsUrl] = useState<string | null>(null);
  const [vocalsError, setVocalsError] = useState("");
  const vocalsUrlRef = useRef<string | null>(null);
  const stemRunIdRef = useRef(0); // "voz em destaque" (legado)
  const fastRunIdRef = useRef(0); // mesa de mistura rápida
  const hqRunIdRef = useRef(0); // máxima qualidade (servidor)
  const vocalsCancelRef = useRef<(() => void) | null>(null);

  // ── Download do "sem voz" (gerado offline sob demanda) ─────────────────────
  const [instDownloadBusy, setInstDownloadBusy] = useState(false);

  // ── Mesa de mistura RÁPIDA (gera voz + sem voz no navegador) ───────────────
  const [fastMixBusy, setFastMixBusy] = useState(false);
  const [fastMixFetching, setFastMixFetching] = useState(false);
  const [fastMixFetchMode, setFastMixFetchMode] = useState<"server" | "capture">("server");
  const [fastMixProgress, setFastMixProgress] = useState(0);
  const [fastMixUrls, setFastMixUrls] = useState<{ vocals: string; instrumental: string } | null>(
    null,
  );
  const [fastMixError, setFastMixError] = useState("");
  const fastVocalsUrlRef = useRef<string | null>(null);
  const fastInstUrlRef = useRef<string | null>(null);

  // ── Máxima qualidade: separação completa no servidor (gera as duas faixas) ──
  const [studioQuality, setStudioQuality] = useState<"fast" | "max">("fast");
  // Aviso mostrado no modo rápido quando a máxima qualidade falhou e o app
  // voltou sozinho para a separação rápida (fallback automático).
  const [fastFallbackNotice, setFastFallbackNotice] = useState("");
  // Preenchido depois que prepareFastMix é definido; permite ao fluxo de
  // máxima qualidade disparar o preparo rápido sem problema de ordem.
  const fastPrepareRef = useRef<(() => void) | null>(null);
  const [hqStatus, setHqStatus] = useState<"idle" | "preparing" | "ready" | "error">("idle");
  const [hqKey, setHqKey] = useState<string | null>(null);
  const [hqError, setHqError] = useState("");
  const hqPollTimerRef = useRef<number | null>(null);

  const studioInputRef = useRef<HTMLInputElement | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const audioFileRef = useRef<File | null>(null);
  const runIdRef = useRef(0); // análise local
  const pipelineRunIdRef = useRef(0); // transcrição + identificação
  const chartClaimRef = useRef(0); // última escrita em `chart` vence
  const busyRef = useRef(false);
  // Para parar a mesa de mistura na hora (o StemMixer registra aqui sua função de
  // parada). Ao trocar de música, a animação de saída atrasa o desmontar do
  // componente — então paramos o áudio imediatamente, sem esperar o desmontar.
  const stemStopRef = useRef<(() => void) | null>(null);

  // Gravação
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);

  // Player incorporado do YouTube (usado também para capturar o áudio da aba
  // na Mesa de Mistura — ver youtube-capture.ts).
  const ytIframeRef = useRef<HTMLIFrameElement | null>(null);

  const stopStream = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      runIdRef.current++;
      pipelineRunIdRef.current++;
      stemRunIdRef.current++;
      fastRunIdRef.current++;
      hqRunIdRef.current++;
      vocalsCancelRef.current?.();
      vocalsCancelRef.current = null;
      if (vocalsUrlRef.current) {
        URL.revokeObjectURL(vocalsUrlRef.current);
        vocalsUrlRef.current = null;
      }
      if (fastVocalsUrlRef.current) {
        URL.revokeObjectURL(fastVocalsUrlRef.current);
        fastVocalsUrlRef.current = null;
      }
      if (fastInstUrlRef.current) {
        URL.revokeObjectURL(fastInstUrlRef.current);
        fastInstUrlRef.current = null;
      }
      if (hqPollTimerRef.current !== null) {
        clearTimeout(hqPollTimerRef.current);
        hqPollTimerRef.current = null;
      }
      livePlayerRef.current?.dispose();
      livePlayerRef.current = null;
      if (liveBlobUrlRef.current) {
        URL.revokeObjectURL(liveBlobUrlRef.current);
        liveBlobUrlRef.current = null;
      }
      stopStream();
    };
  }, [stopStream]);

  // Limpa qualquer resultado do estúdio de áudio (ao recomeçar/enviar outro áudio).
  const clearStems = useCallback(() => {
    // Para o áudio da mesa AGORA (síncrono): em uso rápido, trocar/pesquisar antes
    // do React desmontar o StemMixer deixava a música anterior tocando. Não dá para
    // esperar a limpeza de desmontagem.
    stemStopRef.current?.();
    stemRunIdRef.current++;
    fastRunIdRef.current++;
    hqRunIdRef.current++;
    setFastFallbackNotice("");
    vocalsCancelRef.current?.();
    vocalsCancelRef.current = null;
    if (vocalsUrlRef.current) {
      URL.revokeObjectURL(vocalsUrlRef.current);
      vocalsUrlRef.current = null;
    }
    // Não descartamos o LiveStudioPlayer: o nó MediaElementSource só pode ser
    // criado uma vez por elemento <audio>; recriá-lo no mesmo elemento lança erro.
    // Apenas paramos e limpamos a fonte para que o próximo "Ouvir" resolva um
    // áudio novo. O player é descartado de fato só ao desmontar a tela.
    const liveEl = liveAudioRef.current;
    if (liveEl) {
      try {
        liveEl.pause();
      } catch {
        // ignore
      }
      liveEl.removeAttribute("src");
      try {
        liveEl.load();
      } catch {
        // ignore
      }
    }
    if (liveBlobUrlRef.current) {
      URL.revokeObjectURL(liveBlobUrlRef.current);
      liveBlobUrlRef.current = null;
    }
    setStemFileName("");
    setLiveStarted(false);
    setLiveLoading(false);
    setLiveActive(true);
    setLiveError("");
    setVocalsBusy(false);
    setVocalsFetching(false);
    setVocalsProgress(0);
    setVocalsUrl(null);
    setVocalsError("");
    setInstDownloadBusy(false);
    if (fastVocalsUrlRef.current) {
      URL.revokeObjectURL(fastVocalsUrlRef.current);
      fastVocalsUrlRef.current = null;
    }
    if (fastInstUrlRef.current) {
      URL.revokeObjectURL(fastInstUrlRef.current);
      fastInstUrlRef.current = null;
    }
    setFastMixBusy(false);
    setFastMixFetching(false);
    setFastMixProgress(0);
    setFastMixUrls(null);
    setFastMixError("");
    if (hqPollTimerRef.current !== null) {
      clearTimeout(hqPollTimerRef.current);
      hqPollTimerRef.current = null;
    }
    setHqStatus("idle");
    setHqKey(null);
    setHqError("");
  }, []);

  const reset = useCallback(() => {
    runIdRef.current++;
    pipelineRunIdRef.current++;
    chartClaimRef.current++;
    busyRef.current = false;
    stopStream();
    setPhase("idle");
    setInputMode(null);
    setFileName("");
    setError("");
    setResult(null);
    setIsRecording(false);
    setRecordSeconds(0);
    setCifraStatus("idle");
    setCifraNotice("");
    setCifraMeta(null);
    setCifraQuery("");
    setSearchTitle("");
    setChart("");
    setChartReady(false);
    setEditingChart(false);
    setCopied(false);
    setTranspose(0);
    setBaseKeyName(null);
    clearStems();
    audioFileRef.current = null;
    setStep("lendo");
  }, [stopStream, clearStems]);

  // Trocou de música (outro vídeo do YouTube, por nova busca ou por escolher outra
  // versão): zera a mesa de mistura E o áudio da faixa anterior. Sem isso a mesa
  // antiga continuava na tela e o "Preparar" reaproveitava o arquivo da música
  // velha. Só vale no modo de busca por título — num arquivo enviado pelo usuário,
  // trocar a cifra não muda o áudio dele.
  const lastYoutubeIdRef = useRef<string | null>(null);
  useEffect(() => {
    const current = cifraMeta?.youtubeId ?? null;
    const previous = lastYoutubeIdRef.current;
    lastYoutubeIdRef.current = current;
    if (previous !== null && previous !== current && inputMode === "search") {
      clearStems();
      audioFileRef.current = null;
    }
  }, [cifraMeta?.youtubeId, inputMode, clearStems]);

  // Define a fonte de áudio (URL) para o player ao vivo, sem baixar o arquivo
  // inteiro: arquivo enviado vira um blob; no modo pesquisa, tocamos em streaming
  // direto do servidor (que extrai o áudio do YouTube).
  const resolveLiveSrc = useCallback((): string | null => {
    if (liveBlobUrlRef.current) return liveBlobUrlRef.current;
    if (audioFileRef.current) {
      const url = URL.createObjectURL(audioFileRef.current);
      liveBlobUrlRef.current = url;
      return url;
    }
    return null;
  }, []);

  // ── "Sem voz" AO VIVO: começa a tocar com o cancelamento de centro ligado ──
  // O efeito é aplicado em tempo real (nós nativos do Web Audio), então começa
  // quase instantâneo e não pesa no aparelho.
  const startLive = useCallback(async () => {
    const el = liveAudioRef.current;
    if (!el) return;
    setLiveError("");

    if (!el.getAttribute("src")) {
      if (!audioFileRef.current) {
        const ytId = cifraMeta?.youtubeId;
        if (inputMode === "search" && ytId) {
          if (!isYoutubeCaptureSupported()) {
            setLiveError(
              "Esse recurso funciona no computador (Chrome ou Edge). No celular, baixe o áudio da música e envie o arquivo manualmente.",
            );
            return;
          }
          const iframe = ytIframeRef.current;
          if (!iframe) {
            setLiveError("Não consegui preparar o player do YouTube. Tente recarregar a página.");
            return;
          }
          setLiveLoading(true);
          const res = await captureYoutubeAudio(iframe);
          if (!res.ok || !res.blob) {
            setLiveLoading(false);
            setLiveError(
              res.reason === "cancelled"
                ? "Captura cancelada. Pra usar, autorize o compartilhamento de áudio da aba quando o navegador pedir."
                : "Não consegui capturar o áudio dessa música agora. Você pode enviar o arquivo manualmente.",
            );
            return;
          }
          audioFileRef.current = new File([res.blob], "audio.webm", {
            type: res.blob.type || "audio/webm",
          });
          setStemFileName(
            cifraMeta?.title ? `${cifraMeta.title} — áudio do YouTube` : "Áudio do YouTube",
          );
        } else {
          setLiveError("Envie o arquivo de áudio da música para usar o estúdio.");
          return;
        }
      }
      const src = resolveLiveSrc();
      if (!src) {
        setLiveError("Envie o arquivo de áudio da música para usar o estúdio.");
        return;
      }
      setLiveLoading(true);
      el.src = src;
    }
    setLiveStarted(true);

    try {
      // O elemento <audio> pode ser remontado (troca de tela/estado). Como o nó
      // MediaElementSource fica preso ao elemento original, recriamos o player só
      // quando o elemento muda; caso contrário reaproveitamos o mesmo.
      if (livePlayerRef.current && livePlayerRef.current.element !== el) {
        livePlayerRef.current.dispose();
        livePlayerRef.current = null;
      }
      if (!livePlayerRef.current) livePlayerRef.current = new LiveStudioPlayer(el);
      await livePlayerRef.current.resume();
      await livePlayerRef.current.setMode(liveActive ? "instrumental" : "original");
      await el.play();
    } catch {
      // A reprodução pode ser bloqueada até o áudio carregar; os controles
      // nativos (play) seguem disponíveis para o usuário tentar de novo.
    }
  }, [resolveLiveSrc, inputMode, cifraMeta, liveActive]);

  // Liga/desliga o efeito "sem voz" durante a reprodução (instantâneo).
  const toggleLive = useCallback(async () => {
    const next = !liveActive;
    setLiveActive(next);
    if (livePlayerRef.current) {
      await livePlayerRef.current.setMode(next ? "instrumental" : "original");
    }
  }, [liveActive]);

  // ── "Voz em destaque": processa fora da thread principal (Web Worker) ──────
  // O áudio é decodificado aqui e o cálculo pesado (STFT) roda no Worker, então
  // a interface não trava. No modo pesquisa, baixamos o áudio do YouTube antes.
  const prepareVocals = useCallback(async () => {
    if (vocalsBusy || vocalsFetching) return;
    const runId = ++stemRunIdRef.current;
    setVocalsError("");

    let file = audioFileRef.current;
    if (!file) {
      const ytId = cifraMeta?.youtubeId;
      if (inputMode === "search" && ytId) {
        if (!isYoutubeCaptureSupported()) {
          setVocalsError(
            "Esse recurso funciona no computador (Chrome ou Edge). No celular, baixe o áudio da música e envie o arquivo manualmente.",
          );
          return;
        }
        const iframe = ytIframeRef.current;
        if (!iframe) {
          setVocalsError("Não consegui preparar o player do YouTube. Tente recarregar a página.");
          return;
        }
        setVocalsFetching(true);
        try {
          const res = await captureYoutubeAudio(iframe);
          if (stemRunIdRef.current !== runId) return;
          if (!res.ok || !res.blob) {
            setVocalsError(
              res.reason === "cancelled"
                ? "Captura cancelada. Pra usar, autorize o compartilhamento de áudio da aba quando o navegador pedir."
                : "Não consegui capturar o áudio dessa música agora. Você pode enviar o arquivo manualmente.",
            );
            return;
          }
          file = new File([res.blob], "audio.webm", { type: res.blob.type || "audio/webm" });
          audioFileRef.current = file;
          setStemFileName(
            cifraMeta?.title ? `${cifraMeta.title} — áudio do YouTube` : "Áudio do YouTube",
          );
        } finally {
          if (stemRunIdRef.current === runId) setVocalsFetching(false);
        }
      } else {
        setVocalsError("Envie o arquivo de áudio da música para usar o estúdio.");
        return;
      }
    }
    if (!file || stemRunIdRef.current !== runId) return;

    setVocalsBusy(true);
    setVocalsProgress(0);
    if (vocalsUrlRef.current) {
      URL.revokeObjectURL(vocalsUrlRef.current);
      vocalsUrlRef.current = null;
      setVocalsUrl(null);
    }
    try {
      const buffer = await fileToAudioBuffer(file);
      if (stemRunIdRef.current !== runId) return;
      const { promise, cancel } = emphasizeVocalsViaWorker(buffer, (p) => {
        if (stemRunIdRef.current === runId) setVocalsProgress(p);
      });
      vocalsCancelRef.current = cancel;
      const stem = await promise;
      vocalsCancelRef.current = null;
      // Outro run começou (reset/novo áudio/desmontagem): descarta este resultado.
      if (stemRunIdRef.current !== runId) return;
      const blob = encodeWav(stem);
      const url = URL.createObjectURL(blob);
      vocalsUrlRef.current = url;
      setVocalsUrl(url);
    } catch (err) {
      vocalsCancelRef.current = null;
      if (stemRunIdRef.current !== runId) return;
      setVocalsUrl(null);
      setVocalsError(
        err instanceof MonoSourceError
          ? "Esse áudio é mono (um canal só), então não dá para separar a voz. Envie a faixa estéreo original da música."
          : "Não consegui processar esse áudio agora. Tente enviar a música em MP3 ou WAV.",
      );
    } finally {
      if (stemRunIdRef.current === runId) setVocalsBusy(false);
    }
  }, [vocalsBusy, vocalsFetching, inputMode, cifraMeta]);

  // ── Máxima qualidade: prepara as DUAS faixas no servidor (voz + sem voz) ────
  // Uma única preparação gera tudo. É mais lenta (alguns minutos), então o app
  // pede a preparação, acompanha o status e libera as faixas quando prontas.
  // Falha na máxima qualidade → volta AUTOMATICAMENTE para o modo rápido
  // (que roda no aparelho), avisando o usuário e já preparando as faixas.
  const fallbackToFast = useCallback((msg: string) => {
    setHqStatus("error");
    setHqError(msg);
    setFastFallbackNotice(
      "A máxima qualidade não está disponível agora, então voltei para a separação rápida — ela toca na hora, direto no seu aparelho.",
    );
    setStudioQuality("fast");
    fastPrepareRef.current?.();
  }, []);

  const prepareHq = useCallback(async () => {
    if (hqStatus === "preparing") return;
    const runId = ++hqRunIdRef.current;
    setHqError("");
    setHqStatus("preparing");

    // Descobre a fonte: arquivo enviado tem prioridade; senão, captura o áudio
    // do player do YouTube na própria aba e envia como se fosse um upload.
    let outcome: Awaited<ReturnType<typeof prepareStemsUpload>>;
    let file = audioFileRef.current;
    if (!file) {
      const ytId = cifraMeta?.youtubeId;
      if (inputMode === "search" && ytId) {
        // 1ª opção: o servidor extrai o áudio (usa o cache permanente: se a
        // música já foi baixada, não gasta o proxy de novo).
        const dl = await fetchYoutubeAudio(ytId);
        if (hqRunIdRef.current !== runId) return;
        if (dl.ok) {
          file = new File([dl.blob], "audio.m4a", { type: dl.blob.type || "audio/mp4" });
        } else if (dl.reason === "unauthorized") {
          setHqStatus("error");
          setHqError("Sua sessão expirou. Atualize a página e entre novamente.");
          return;
        } else {
          // 2ª opção (reserva): captura o áudio da aba (computador apenas).
          const iframe = ytIframeRef.current;
          if (!isYoutubeCaptureSupported() || !iframe) {
            setHqStatus("error");
            setHqError(
              "Não consegui baixar o áudio dessa música agora. Tente de novo em instantes ou envie o arquivo (MP3/WAV) manualmente.",
            );
            return;
          }
          const res = await captureYoutubeAudio(iframe);
          if (hqRunIdRef.current !== runId) return;
          if (!res.ok || !res.blob) {
            setHqStatus("error");
            setHqError(
              res.reason === "cancelled"
                ? "Captura cancelada. Pra usar, autorize o compartilhamento de áudio da aba quando o navegador pedir."
                : "Não consegui obter o áudio dessa música agora. Você pode enviar o arquivo (MP3/WAV) manualmente.",
            );
            return;
          }
          file = new File([res.blob], "audio.webm", { type: res.blob.type || "audio/webm" });
        }
        audioFileRef.current = file;
        if (!stemFileName) {
          setStemFileName(
            cifraMeta?.title ? `${cifraMeta.title} — áudio do YouTube` : "Áudio do YouTube",
          );
        }
      } else {
        setHqStatus("error");
        setHqError("Envie o arquivo de áudio da música para usar a máxima qualidade.");
        return;
      }
    }
    outcome = await prepareStemsUpload(file);
    if (hqRunIdRef.current !== runId) return;

    if (!outcome.ok) {
      if (outcome.reason === "unauthorized") {
        setHqStatus("error");
        setHqError("Sua sessão expirou. Atualize a página e entre novamente.");
      } else if (
        outcome.reason === "busy" ||
        outcome.reason === "limit" ||
        outcome.reason === "too_long"
      ) {
        // Recusa do servidor (fila cheia / limite diário / música longa): mostra o
        // motivo e já oferece a mesa rápida, que roda no aparelho do usuário.
        fallbackToFast(
          outcome.message ?? "A máxima qualidade não está disponível agora.",
        );
      } else {
        fallbackToFast("Não consegui preparar a máxima qualidade agora. Tente novamente em instantes.");
      }
      return;
    }

    const key = outcome.key;
    setHqKey(key);
    if (outcome.status === "ready") {
      setHqStatus("ready");
      return;
    }

    // Acompanha o status até concluir. A separação completa pode levar alguns
    // minutos; o prazo inclui separação e análise de batidas de músicas de até 15 min.
    const startedAt = Date.now();
    const MAX_WAIT_MS = 35 * 60 * 1000;
    const tick = async () => {
      if (hqRunIdRef.current !== runId) return;
      const status = await pollStemsStatus(key);
      if (hqRunIdRef.current !== runId) return;
      if (status === "ready") {
        setHqStatus("ready");
        return;
      }
      if (status === "too_long") {
        fallbackToFast(
          "Essa música é longa demais para a máxima qualidade. Use a mesa de mistura rápida.",
        );
        return;
      }
      if (status === "error") {
        fallbackToFast("Não consegui preparar a máxima qualidade dessa música. Tente outra vez.");
        return;
      }
      if (Date.now() - startedAt > MAX_WAIT_MS) {
        fallbackToFast("A preparação está demorando mais que o esperado. Tente novamente.");
        return;
      }
      hqPollTimerRef.current = window.setTimeout(() => void tick(), 3000);
    };
    hqPollTimerRef.current = window.setTimeout(() => void tick(), 3000);
  }, [hqStatus, inputMode, cifraMeta, stemFileName, fallbackToFast]);

  // ── Baixar a versão "sem voz" (gerada offline sob demanda) ─────────────────
  // O efeito ao vivo não gera arquivo; quando o usuário quer baixar, calculamos
  // o instrumental no momento e disparamos o download (WAV).
  const downloadInstrumental = useCallback(async () => {
    if (instDownloadBusy) return;
    setLiveError("");

    let file = audioFileRef.current;
    if (!file) {
      const ytId = cifraMeta?.youtubeId;
      if (inputMode === "search" && ytId) {
        if (!isYoutubeCaptureSupported()) {
          setLiveError(
            "Esse recurso funciona no computador (Chrome ou Edge). No celular, baixe o áudio da música e envie o arquivo manualmente.",
          );
          return;
        }
        const iframe = ytIframeRef.current;
        if (!iframe) {
          setLiveError("Não consegui preparar o player do YouTube. Tente recarregar a página.");
          return;
        }
        setInstDownloadBusy(true);
        try {
          const res = await captureYoutubeAudio(iframe);
          if (!res.ok || !res.blob) {
            setLiveError(
              res.reason === "cancelled"
                ? "Captura cancelada. Pra usar, autorize o compartilhamento de áudio da aba quando o navegador pedir."
                : "Não consegui capturar o áudio dessa música agora. Você pode enviar o arquivo manualmente.",
            );
            return;
          }
          file = new File([res.blob], "audio.webm", { type: res.blob.type || "audio/webm" });
          audioFileRef.current = file;
        } finally {
          setInstDownloadBusy(false);
        }
      } else {
        setLiveError("Envie o arquivo de áudio da música para baixar a versão sem voz.");
        return;
      }
    }
    if (!file) return;

    setInstDownloadBusy(true);
    try {
      const buffer = await fileToAudioBuffer(file);
      const stem = await makeInstrumentalViaWorker(buffer).promise;
      const blob = encodeWav(stem);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "harmonic-instrumental.wav";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (err) {
      setLiveError(
        err instanceof MonoSourceError
          ? "Esse áudio é mono (um canal só), então não dá para separar a voz. Envie a faixa estéreo original da música."
          : "Não consegui gerar o arquivo agora. Tente enviar a música em MP3 ou WAV.",
      );
    } finally {
      setInstDownloadBusy(false);
    }
  }, [instDownloadBusy, inputMode, cifraMeta]);

  // ── Mesa de mistura RÁPIDA: gera as DUAS faixas no navegador ────────────────
  // Mesma ideia da máxima qualidade (um player, dois faders), mas processado
  // localmente: rápido e sem espera de servidor. Decodifica uma vez e roda os
  // dois cálculos (voz e sem voz) fora da thread principal.
  const revokeFastMixUrls = useCallback(() => {
    if (fastVocalsUrlRef.current) {
      URL.revokeObjectURL(fastVocalsUrlRef.current);
      fastVocalsUrlRef.current = null;
    }
    if (fastInstUrlRef.current) {
      URL.revokeObjectURL(fastInstUrlRef.current);
      fastInstUrlRef.current = null;
    }
  }, []);

  const prepareFastMix = useCallback(async () => {
    if (fastMixBusy || fastMixFetching) return;
    const runId = ++fastRunIdRef.current;
    setFastMixError("");

    let file = audioFileRef.current;
    if (!file) {
      const ytId = cifraMeta?.youtubeId;
      if (inputMode === "search" && ytId) {
        setFastMixFetching(true);
        setFastMixFetchMode("server");
        try {
          // 1ª opção: o SERVIDOR extrai o áudio do vídeo (yt-dlp) e devolve o
          // arquivo — funciona em qualquer aparelho, sem pedir permissão nem
          // tocar a música. Pode levar alguns segundos (e fica em cache).
          const dl = await fetchYoutubeAudio(ytId);
          if (fastRunIdRef.current !== runId) return;
          if (dl.ok) {
            file = new File([dl.blob], "audio.m4a", { type: dl.blob.type || "audio/mp4" });
          } else if (dl.reason === "unauthorized") {
            setFastMixError("Sua sessão expirou. Atualize a página e entre novamente.");
            return;
          }

          // 2ª opção (reserva): se o servidor não conseguiu extrair (ex.: o
          // YouTube barrou), grava o áudio da própria aba — computador apenas.
          if (!file) {
            const iframe = ytIframeRef.current;
            if (!isYoutubeCaptureSupported() || !iframe) {
              setFastMixError(
                "Não consegui baixar o áudio dessa música agora. Tente de novo em instantes ou envie o arquivo (MP3/WAV) manualmente.",
              );
              return;
            }
            setFastMixFetchMode("capture");
            const res = await captureYoutubeAudio(iframe);
            if (fastRunIdRef.current !== runId) return;
            if (!res.ok || !res.blob) {
              setFastMixError(
                res.reason === "cancelled"
                  ? "Captura cancelada. Pra usar, autorize o compartilhamento de áudio da aba quando o navegador pedir."
                  : "Não consegui obter o áudio dessa música agora. Você pode enviar o arquivo (MP3/WAV) manualmente.",
              );
              return;
            }
            file = new File([res.blob], "audio.webm", { type: res.blob.type || "audio/webm" });
          }
          audioFileRef.current = file;
          setStemFileName(
            cifraMeta?.title ? `${cifraMeta.title} — áudio do YouTube` : "Áudio do YouTube",
          );
        } finally {
          if (fastRunIdRef.current === runId) setFastMixFetching(false);
        }
      } else {
        setFastMixError("Envie o arquivo de áudio da música para usar a mesa de mistura.");
        return;
      }
    }
    if (!file || fastRunIdRef.current !== runId) return;

    setFastMixBusy(true);
    setFastMixProgress(0);
    revokeFastMixUrls();
    setFastMixUrls(null);
    try {
      const buffer = await fileToAudioBuffer(file);
      if (fastRunIdRef.current !== runId) return;

      // Voz (0–50% do progresso) e, em seguida, sem voz (50–100%).
      const vocals = emphasizeVocalsViaWorker(buffer, (p) => {
        if (fastRunIdRef.current === runId) setFastMixProgress(p * 0.5);
      });
      vocalsCancelRef.current = vocals.cancel;
      const vocalsStem = await vocals.promise;
      if (fastRunIdRef.current !== runId) return;

      const inst = makeInstrumentalViaWorker(buffer, (p) => {
        if (fastRunIdRef.current === runId) setFastMixProgress(0.5 + p * 0.5);
      });
      vocalsCancelRef.current = inst.cancel;
      const instStem = await inst.promise;
      vocalsCancelRef.current = null;
      if (fastRunIdRef.current !== runId) return;

      setFastMixProgress(1);
      const vUrl = URL.createObjectURL(encodeWav(vocalsStem));
      const iUrl = URL.createObjectURL(encodeWav(instStem));
      fastVocalsUrlRef.current = vUrl;
      fastInstUrlRef.current = iUrl;
      setFastMixUrls({ vocals: vUrl, instrumental: iUrl });
    } catch (err) {
      vocalsCancelRef.current = null;
      if (fastRunIdRef.current !== runId) return;
      setFastMixUrls(null);
      setFastMixError(
        err instanceof MonoSourceError
          ? "Esse áudio é mono (um canal só), então não dá para separar a voz. Envie a faixa estéreo original da música."
          : "Não consegui processar esse áudio agora. Tente enviar a música em MP3 ou WAV.",
      );
    } finally {
      if (fastRunIdRef.current === runId) setFastMixBusy(false);
    }
  }, [fastMixBusy, fastMixFetching, inputMode, cifraMeta, revokeFastMixUrls]);

  // Mantém o "gatilho" do preparo rápido acessível ao fluxo de máxima qualidade
  // (fallback automático), sem problema de ordem de declaração.
  useEffect(() => {
    fastPrepareRef.current = () => {
      if (!fastMixUrls && !fastMixBusy && !fastMixFetching) void prepareFastMix();
    };
  }, [fastMixUrls, fastMixBusy, fastMixFetching, prepareFastMix]);

  // ── Pipeline: transcreve a letra do áudio/canto → identifica a música →
  //    busca a cifra pronta na internet. Nunca inventa letra nem acordes.
  const identifyFromAudio = useCallback(async (file: File) => {
    const runId = ++pipelineRunIdRef.current;
    const claim = ++chartClaimRef.current;
    setCifraStatus("transcribing");
    setCifraNotice("");
    setCifraMeta(null);
    setCifraVersions([]);
    setChartReady(false);

    const t = await transcribeAudio(file);
    if (runId !== pipelineRunIdRef.current) return;

    if (!t.ok) {
      setCifraStatus("failed");
      setCifraNotice(transcribeErrorMessage(t));
      return;
    }

    const lyrics = (t.result.text || t.result.lines.map((l) => l.text).join(" ")).trim();
    if (!lyrics) {
      setCifraStatus("failed");
      setCifraNotice(
        "Não consegui entender a letra desse áudio. Tente um trecho mais limpo ou ajuste o nome da música abaixo.",
      );
      return;
    }

    setCifraStatus("searching");
    const out = await fetchCifraByLyrics(lyrics);
    if (runId !== pipelineRunIdRef.current) return;

    if (!out.ok) {
      setCifraStatus("failed");
      setCifraNotice(
        out.reason === "unauthorized"
          ? "Sua sessão expirou. Atualize a página e entre novamente."
          : "Não consegui acessar a cifra agora. Verifique sua conexão e tente de novo.",
      );
      return;
    }

    if (!out.found) {
      setCifraVersions(out.candidates);
      setCifraStatus("failed");
      setCifraNotice(
        out.candidates.length > 0
          ? "Detectei a letra e encontrei algumas versões dessa música. Escolha a sua abaixo."
          : "Detectei a letra, mas não consegui reconhecer a cifra dessa música. Ajuste o nome (ex.: “Artista - Música”) abaixo.",
      );
      return;
    }

    // Se uma busca/identificação mais recente já reivindicou a escrita, não sobrescreve.
    if (claim !== chartClaimRef.current) {
      setCifraMeta(out.cifra);
      return;
    }

    setCifraVersions([]);
    setCifraMeta(out.cifra);
    setChart(out.cifra.body);
    setChartReady(true);
    setEditingChart(false);
    setTranspose(0);
    setBaseKeyName(out.cifra.key ?? detectKeyFromChart(out.cifra.body));
    setCopied(false);
    setCifraQuery(
      out.cifra.artist ? `${out.cifra.artist} - ${out.cifra.title}` : out.cifra.title,
    );
    setCifraStatus("done");
  }, []);

  // ── Enviar áudio (Opção A) ─────────────────────────────────────────────────
  const handleFile = useCallback(
    async (file: File) => {
      if (busyRef.current) return;
      if (!isAllowedFile(file)) {
        setPhase("error");
        setError("Envie um arquivo MP3, WAV ou M4A.");
        return;
      }
      if (file.size > MAX_SIZE) {
        setPhase("error");
        setError("Esse arquivo é muito grande. Tente enviar um áudio menor (até 50MB).");
        return;
      }

      const runId = ++runIdRef.current;
      busyRef.current = true;
      audioFileRef.current = file;
      clearStems();
      setInputMode("upload");
      setFileName(file.name);
      setError("");
      setResult(null);
      setCifraStatus("idle");
      setCifraNotice("");
      setCifraMeta(null);
      setChart("");
      setChartReady(false);
      setStep("lendo");
      setPhase("analyzing");

      try {
        const data = await file.arrayBuffer();
        if (runId !== runIdRef.current) return;
        const buffer = await decodeAudioFile(data);
        if (runId !== runIdRef.current) return;

        if (buffer.duration > MAX_DURATION) {
          setPhase("error");
          setError("Esse áudio é muito longo. Envie uma música ou um trecho de até 15 minutos.");
          return;
        }

        const analysis = await analyzeAudioBuffer(buffer, (s) => {
          if (runId === runIdRef.current) setStep(s);
        });
        if (runId !== runIdRef.current) return;

        if (!analysis.bpm.bpm && analysis.chords.length === 0) {
          setPhase("error");
          setError(
            "Não conseguimos analisar esse áudio com precisão. Tente um trecho mais limpo ou com menos instrumentos.",
          );
          return;
        }

        // Refino harmônico no servidor (tom mais preciso). Best-effort: em falha
        // fica com o detector local.
        let finalAnalysis = analysis;
        try {
          setStep("acordes");
          const remote = await analyzeChordsRemote(file, analysis.bpm.bpm);
          if (runId !== runIdRef.current) return;
          if (remote.ok && remote.result.chords.length > 0) {
            finalAnalysis = {
              ...analysis,
              key: remote.result.key ?? analysis.key,
              chords: remote.result.chords,
              chordTimeline: remote.result.chordTimeline,
            };
          }
        } catch {
          // mantém local
        }

        setResult(finalAnalysis);
        setPhase("result");
        // Identifica a música pela letra e busca a cifra pronta.
        void identifyFromAudio(file);
      } catch {
        if (runId !== runIdRef.current) return;
        setPhase("error");
        setError(
          "Não foi possível analisar esse áudio. O formato pode não ser suportado neste navegador (tente MP3 ou WAV).",
        );
      } finally {
        if (runId === runIdRef.current) busyRef.current = false;
      }
    },
    [identifyFromAudio, clearStems],
  );

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setDragOver(false);
      const file = e.dataTransfer.files?.[0];
      if (file) handleFile(file);
    },
    [handleFile],
  );

  // ── Cantar / gravar (Opção B) ──────────────────────────────────────────────
  const startRecording = useCallback(async () => {
    setError("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      chunksRef.current = [];
      const recorder = new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };
      recorder.onstop = () => {
        const type = chunksRef.current[0]?.type || "audio/webm";
        const blob = new Blob(chunksRef.current, { type });
        stopStream();
        setIsRecording(false);
        if (blob.size === 0) {
          setError("A gravação ficou vazia. Tente novamente.");
          return;
        }
        const file = new File([blob], "gravacao.webm", { type });
        audioFileRef.current = file;
        setInputMode("record");
        setFileName("Sua gravação");
        setResult(null);
        setPhase("result");
        void identifyFromAudio(file);
      };

      recorder.start();
      setIsRecording(true);
      setRecordSeconds(0);
      timerRef.current = window.setInterval(() => {
        setRecordSeconds((prev) => {
          const next = prev + 1;
          if (next >= MAX_RECORD_SECONDS) {
            mediaRecorderRef.current?.stop();
          }
          return next;
        });
      }, 1000);
    } catch {
      setError("Não foi possível acessar o microfone. Verifique a permissão do navegador.");
      stopStream();
      setIsRecording(false);
    }
  }, [identifyFromAudio, stopStream]);

  const stopRecording = useCallback(() => {
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== "inactive") recorder.stop();
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const cancelRecording = useCallback(() => {
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      recorder.onstop = null;
      recorder.stop();
    }
    stopStream();
    setIsRecording(false);
    setRecordSeconds(0);
  }, [stopStream]);

  // ── Busca da cifra pronta a partir de um título ────────────────────────────
  const runCifraSearch = useCallback(async (rawQuery: string) => {
    const q = rawQuery.trim();
    if (!q) return;
    // Uma nova busca SEMPRE cancela a anterior: incrementamos os tokens
    // (pipelineRunIdRef/chartClaimRef) para que um resultado antigo, que ainda
    // esteja chegando, seja descartado e nunca sobrescreva a busca mais recente.
    const runId = ++pipelineRunIdRef.current;
    const claim = ++chartClaimRef.current;
    setCifraStatus("searching");
    setCifraNotice("");

    const out = await fetchCifra(q);
    if (runId !== pipelineRunIdRef.current) return;

    if (!out.ok) {
      setCifraStatus("failed");
      setCifraNotice(
        out.reason === "unauthorized"
          ? "Sua sessão expirou. Atualize a página e entre novamente."
          : out.reason === "empty"
            ? "Digite o nome da música (de preferência: Artista - Música)."
            : "Não consegui acessar a cifra agora. Verifique sua conexão e tente de novo.",
      );
      return;
    }
    if (!out.found) {
      setCifraVersions(out.candidates);
      setCifraStatus("failed");
      setCifraNotice(
        out.candidates.length > 0
          ? "Encontrei algumas versões dessa música. Escolha a sua abaixo."
          : "Não reconheci a cifra dessa música. Confira o nome (ex.: “Artista - Música”).",
      );
      setCifraMeta(null);
      return;
    }
    if (claim !== chartClaimRef.current) {
      setCifraMeta(out.cifra);
      return;
    }
    setCifraVersions([]);
    setCifraMeta(out.cifra);
    setChart(out.cifra.body);
    setChartReady(true);
    setEditingChart(false);
    setTranspose(0);
    setBaseKeyName(out.cifra.key ?? detectKeyFromChart(out.cifra.body));
    setCopied(false);
    setCifraStatus("done");
  }, []);

  // ── Rede de segurança: ajustar o nome e buscar de novo ─────────────────────
  const handleFetchCifraByName = useCallback(() => {
    void runCifraSearch(cifraQuery);
  }, [cifraQuery, runCifraSearch]);

  // ── Pesquisar pelo título na tela inicial → player do YouTube + cifra ──────
  const handleSearchByTitle = useCallback(() => {
    const q = searchTitle.trim();
    if (!q) return;
    runIdRef.current++;
    busyRef.current = false;
    stopStream();
    clearStems();
    setInputMode("search");
    setFileName(q);
    setError("");
    setResult(null);
    setCifraVersions([]);
    setCifraMeta(null);
    setChart("");
    setChartReady(false);
    setEditingChart(false);
    setCopied(false);
    setCifraQuery(q);
    audioFileRef.current = null;
    setPhase("result");
    void runCifraSearch(q);
  }, [searchTitle, stopStream, clearStems, runCifraSearch]);

  // ── Carregar o áudio da música para usar o estúdio (modo pesquisa) ─────────
  const loadStudioFile = useCallback(
    (file: File) => {
      if (!isAllowedFile(file)) {
        setLiveError("Envie um arquivo MP3, WAV ou M4A.");
        return;
      }
      if (file.size > MAX_SIZE) {
        setLiveError("Esse arquivo é muito grande. Tente enviar um áudio menor (até 50MB).");
        return;
      }
      clearStems();
      audioFileRef.current = file;
      setStemFileName(file.name);
    },
    [clearStems],
  );

  // ── Carregar uma das versões sugeridas ─────────────────────────────────────
  const handlePickVersion = useCallback(async (cand: CifraCandidate) => {
    if (pickingId) return;
    const runId = ++pipelineRunIdRef.current;
    const claim = ++chartClaimRef.current;
    setPickingId(cand.id);
    setCifraNotice("");

    const out = await pickCifra(cand.id);
    if (runId !== pipelineRunIdRef.current) {
      setPickingId(null);
      return;
    }

    if (!out.ok || !out.found) {
      setPickingId(null);
      setCifraStatus("failed");
      setCifraNotice(
        "Não consegui carregar essa versão agora. Tente outra versão ou ajuste o nome abaixo.",
      );
      return;
    }
    if (claim !== chartClaimRef.current) {
      setPickingId(null);
      setCifraMeta(out.cifra);
      return;
    }
    setPickingId(null);
    setCifraVersions([]);
    setCifraMeta(out.cifra);
    setChart(out.cifra.body);
    setChartReady(true);
    setEditingChart(false);
    setTranspose(0);
    setBaseKeyName(out.cifra.key ?? detectKeyFromChart(out.cifra.body));
    setCopied(false);
    setCifraQuery(
      out.cifra.artist ? `${out.cifra.artist} - ${out.cifra.title}` : out.cifra.title,
    );
    setCifraStatus("done");
  }, [pickingId]);

  // ── Transposição: valores derivados ────────────────────────────────────────
  const baseKeyParsed = useMemo(() => parseKeyName(baseKeyName), [baseKeyName]);
  // Grafia (sustenidos/bemóis) que combina com o tom atual depois de transpor.
  const transposePreferFlats = baseKeyParsed
    ? preferFlatsForKey(baseKeyParsed.pc + transpose, baseKeyParsed.isMinor)
    : transpose < 0; // sem tom conhecido: descer tende a bemóis, subir a sustenidos
  // Tom atual (após transpor) para mostrar no selo.
  const currentKeyName = baseKeyParsed
    ? keyName(baseKeyParsed.pc + transpose, baseKeyParsed.isMinor)
    : null;
  // Cifra como deve aparecer/ser copiada (já no tom escolhido).
  const displayChart = useMemo(
    () => transposeChart(chart, transpose, transposePreferFlats),
    [chart, transpose, transposePreferFlats],
  );
  // Opções do seletor "tom específico" (12 tons no mesmo modo do tom-base).
  const keySelectOptions = useMemo(
    () => (baseKeyParsed ? keyOptions(baseKeyParsed.isMinor) : []),
    [baseKeyParsed],
  );
  const currentKeyPc = baseKeyParsed
    ? (((baseKeyParsed.pc + transpose) % 12) + 12) % 12
    : null;

  const stepSemitone = useCallback((delta: number) => {
    setTranspose((t) => t + delta);
  }, []);

  // Selecionar um tom específico: ajusta o deslocamento para chegar nele.
  const selectKeyPc = useCallback(
    (targetPc: number) => {
      if (!baseKeyParsed) return;
      const diff = (((targetPc - baseKeyParsed.pc) % 12) + 12) % 12;
      setTranspose(diff);
    },
    [baseKeyParsed],
  );

  // Entrar em edição com o tom mudado: fixa o tom atual no texto para que o
  // usuário edite exatamente o que vê (e a base passa a ser o tom atual).
  const toggleEditChart = useCallback(() => {
    setEditingChart((v) => {
      const next = !v;
      if (next && transpose !== 0) {
        setChart(displayChart);
        if (currentKeyName) setBaseKeyName(currentKeyName);
        setTranspose(0);
      }
      return next;
    });
  }, [transpose, displayChart, currentKeyName]);

  const copyChart = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(displayChart);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // clipboard indisponível — ignora
    }
  }, [displayChart]);

  const sendChartToSofisticador = useCallback(() => {
    try {
      sessionStorage.setItem(SOFISTICADOR_PREFILL_KEY, displayChart);
    } catch {
      // sessionStorage indisponível — segue mesmo assim
    }
    navigate("/sofisticador");
  }, [displayChart, navigate]);

  // ── Salvar a cifra gerada nos Favoritos (original ou sofisticada) ─────────
  const { salvarCifra } = useCifrasFavoritas();
  const [favModalOpen, setFavModalOpen] = useState(false);
  const [favTitulo, setFavTitulo] = useState("");
  const [favVersao, setFavVersao] = useState<"original" | SophisticationLevel>("original");
  const [favSalvo, setFavSalvo] = useState(false);

  const abrirModalFavoritos = useCallback(() => {
    const sugestao =
      cifraQuery.trim() ||
      (cifraMeta?.artist ? `${cifraMeta.artist} - ${cifraMeta.title}` : cifraMeta?.title) ||
      displayChart.trim().split("\n")[0]?.trim() ||
      "Cifra do Audio Lab";
    setFavTitulo(sugestao);
    setFavVersao("original");
    setFavModalOpen(true);
  }, [cifraQuery, cifraMeta, displayChart]);

  const confirmarSalvarFavoritos = useCallback(() => {
    if (!displayChart.trim()) return;
    const titulo = favTitulo.trim() || "Cifra do Audio Lab";
    if (favVersao === "original") {
      salvarCifra({
        titulo,
        textoOriginal: displayChart,
        textoSofisticado: displayChart,
        nivel: "original",
        mudancas: [],
      });
    } else {
      // Sofistica a cifra no tom em que ela está sendo exibida.
      const { lines } = processChordChartFull(displayChart, favVersao);
      const textoSofisticado = lines
        .map((line) =>
          line.tokens
            .map((t) =>
              t.type === "chord" && t.substitution ? t.substitution.substituted : t.value,
            )
            .join(""),
        )
        .join("\n");
      const seen = new Set<string>();
      const mudancas: Array<{
        original: string;
        substituted: string;
        category: string;
        chordId?: string;
      }> = [];
      lines.forEach((line) => {
        line.tokens.forEach((t) => {
          if (
            t.type === "chord" &&
            t.substitution &&
            t.substitution.original !== t.substitution.substituted
          ) {
            const key = `${t.substitution.original}→${t.substitution.substituted}`;
            if (!seen.has(key)) {
              seen.add(key);
              mudancas.push(t.substitution);
            }
          }
        });
      });
      salvarCifra({
        titulo,
        textoOriginal: displayChart,
        textoSofisticado,
        nivel: favVersao,
        mudancas,
      });
    }
    setFavModalOpen(false);
    setFavSalvo(true);
    window.setTimeout(() => setFavSalvo(false), 2500);
  }, [displayChart, favTitulo, favVersao, salvarCifra]);

  const bpmOpt = result?.bpm.options[result.bpm.recommendedIndex];

  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 py-8 lg:py-12">
      {/* Header */}
      <div className="mb-8">
        <div className="flex items-center gap-3 mb-3">
          <div className="w-10 h-10 rounded-xl bg-primary/20 flex items-center justify-center">
            <AudioWaveform className="w-5 h-5 text-primary" />
          </div>
          <h1 className="font-display text-3xl font-bold text-foreground">Audio <span className="text-gradient-primary">Lab</span></h1>
        </div>
        <p className="text-muted-foreground text-base leading-relaxed">
          Envie a música ou cante um trecho. O Kordi descobre a música pela letra e
          entrega a cifra pronta — depois é só ajustar e mandar para o Sofisticador.
          Você também pode separar o áudio: ouça a música <strong className="text-foreground/80">sem a
          voz</strong> (só o instrumental) ou deixe a <strong className="text-foreground/80">voz em
          destaque</strong> — ótimo para cantar ou tocar por cima.
        </p>
      </div>

      <AnimatePresence mode="wait">
        {/* ── Início: escolher como obter a cifra ──────────────────────────── */}
        {(phase === "idle" || phase === "error") && (
          <motion.div
            key="idle"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
          >
            {isRecording ? (
              <RecordingPanel
                seconds={recordSeconds}
                onStop={stopRecording}
                onCancel={cancelRecording}
              />
            ) : (
              <>
              {/* Pesquisar pelo título → ouvir no YouTube + cifra */}
              <div className="glass-card rounded-3xl border border-foreground/15 p-6 mb-4">
                <div className="flex items-center gap-2 mb-1.5">
                  <Search className="w-4 h-4 text-primary" />
                  <h2 className="font-display text-lg font-bold text-foreground">
                    Pesquisar pelo título
                  </h2>
                </div>
                <p className="text-sm text-muted-foreground mb-4">
                  Já sabe a música? Digite o nome e o Kordi abre o player para você ouvir e
                  entrega a cifra pronta.
                </p>
                <div className="flex flex-col sm:flex-row gap-3">
                  <input
                    type="text"
                    value={searchTitle}
                    onChange={(e) => setSearchTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleSearchByTitle();
                      }
                    }}
                    placeholder="Ex.: Gabriela Rocha - Atos 2"
                    className="flex-1 bg-secondary/40 border border-foreground/10 rounded-xl px-4 py-3 text-foreground text-sm placeholder:text-muted-foreground/40 focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent transition-all"
                  />
                  <button
                    onClick={handleSearchByTitle}
                    disabled={searchTitle.trim().length === 0}
                    className={cn(
                      "inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl font-semibold text-sm transition-all shrink-0",
                      searchTitle.trim().length === 0
                        ? "bg-foreground/5 text-foreground/30 cursor-not-allowed"
                        : "btn-kordi",
                    )}
                  >
                    <Search className="w-4 h-4" /> Pesquisar
                  </button>
                </div>
              </div>

              <div className="flex items-center gap-3 my-4">
                <div className="h-px flex-1 bg-foreground/10" />
                <span className="text-xs uppercase tracking-wider text-foreground/30">ou</span>
                <div className="h-px flex-1 bg-foreground/10" />
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                {/* Opção A: enviar áudio */}
                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOver(true);
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={onDrop}
                  onClick={() => fileInputRef.current?.click()}
                  className={cn(
                    "glass-card rounded-3xl border-2 border-dashed p-8 text-center cursor-pointer transition-all flex flex-col items-center",
                    dragOver
                      ? "border-primary bg-primary/10"
                      : "border-foreground/15 hover:border-primary/50 hover:bg-foreground/[0.03]",
                  )}
                >
                  <div className="w-14 h-14 rounded-2xl bg-primary/15 border border-primary/20 flex items-center justify-center text-primary mb-4">
                    <UploadCloud className="w-7 h-7" />
                  </div>
                  <h2 className="font-display text-lg font-bold text-foreground mb-1.5">
                    Enviar o áudio da música
                  </h2>
                  <p className="text-sm text-muted-foreground mb-5">
                    O Kordi detecta o tom, descobre a música pela letra e entrega a cifra.
                    Arraste o arquivo ou clique para escolher.
                  </p>
                  <span className="mt-auto inline-flex items-center gap-2 px-5 py-3 rounded-2xl font-semibold btn-kordi">
                    <FileAudio className="w-5 h-5" />
                    Escolher áudio
                  </span>
                  <p className="text-xs text-muted-foreground/60 mt-4">
                    MP3, WAV ou M4A • até 15 minutos • até 50MB
                  </p>
                </div>

                {/* Opção B: cantar */}
                <div className="glass-card rounded-3xl border border-foreground/15 p-8 text-center flex flex-col items-center">
                  <div className="w-14 h-14 rounded-2xl bg-primary/15 border border-primary/20 flex items-center justify-center text-primary mb-4">
                    <Mic className="w-7 h-7" />
                  </div>
                  <h2 className="font-display text-lg font-bold text-foreground mb-1.5">
                    Cantar a música
                  </h2>
                  <p className="text-sm text-muted-foreground mb-5">
                    Cante um trecho e o Kordi identifica a música pela letra e entrega a
                    cifra. Funciona melhor com voz clara e pouca música ao fundo.
                  </p>
                  <button
                    onClick={startRecording}
                    className="mt-auto inline-flex items-center gap-2 px-5 py-3 rounded-2xl font-semibold btn-kordi"
                  >
                    <Mic className="w-5 h-5" />
                    Gravar canto
                  </button>
                  <p className="text-xs text-muted-foreground/60 mt-4">
                    Até {MAX_RECORD_SECONDS}s • precisa de microfone
                  </p>
                </div>
              </div>
              </>
            )}

            <input
              ref={fileInputRef}
              type="file"
              accept={ACCEPT}
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) handleFile(f);
                e.target.value = "";
              }}
            />

            {phase === "error" && error && (
              <div className="flex items-start gap-2 mt-5 text-sm text-rose-300 bg-rose-500/10 border border-rose-500/30 rounded-xl px-4 py-3">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            {!isRecording && (
              <div className="flex items-start gap-2 mt-5 text-[12px] text-muted-foreground/80 bg-foreground/5 border border-foreground/10 rounded-xl px-3 py-2.5">
                <Info className="w-4 h-4 shrink-0 mt-0.5 text-primary/70" />
                <span>
                  A cifra é detectada automaticamente por inteligência a partir da letra — e
                  pode errar. Se não for a versão certa, você poderá escolher outra versão,
                  ajustar o nome da música e a cifra antes de sofisticar.
                </span>
              </div>
            )}
          </motion.div>
        )}

        {/* ── Analisando o áudio enviado ───────────────────────────────────── */}
        {phase === "analyzing" && (
          <motion.div
            key="analyzing"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            className="glass-card rounded-3xl border border-foreground/10 p-8 sm:p-10"
          >
            <div className="flex items-center gap-3 mb-6">
              <Loader2 className="w-6 h-6 text-primary animate-spin" />
              <div className="min-w-0">
                <p className="font-display font-bold text-foreground">Analisando sua música</p>
                <p className="text-xs text-muted-foreground truncate">{fileName}</p>
              </div>
            </div>

            <div className="space-y-3">
              {STEPS.map((s, i) => {
                const currentIdx = STEPS.findIndex((x) => x.key === step);
                const state = i < currentIdx ? "done" : i === currentIdx ? "active" : "todo";
                return (
                  <div key={s.key} className="flex items-center gap-3">
                    <span
                      className={cn(
                        "w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold border transition-colors",
                        state === "done" && "bg-primary border-primary text-primary-foreground",
                        state === "active" && "border-primary text-primary",
                        state === "todo" && "border-foreground/15 text-foreground/30",
                      )}
                    >
                      {state === "active" ? <Loader2 className="w-3 h-3 animate-spin" /> : i + 1}
                    </span>
                    <span
                      className={cn(
                        "text-sm transition-colors",
                        state === "todo" ? "text-foreground/35" : "text-foreground/85",
                      )}
                    >
                      {s.label}
                    </span>
                  </div>
                );
              })}
            </div>
          </motion.div>
        )}

        {/* ── Resultado ────────────────────────────────────────────────────── */}
        {phase === "result" && (
          <motion.div
            key="result"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            className="space-y-5"
          >
            {/* Resumo (só quando há análise do áudio enviado) */}
            {result ? (
              <div className="glass-card rounded-3xl border border-foreground/10 p-6">
                <div className="flex items-center justify-between gap-3 mb-5">
                  <div className="flex items-center gap-2 min-w-0">
                    <FileAudio className="w-4 h-4 text-primary shrink-0" />
                    <p className="text-sm text-foreground/80 truncate">{fileName}</p>
                  </div>
                  <button
                    onClick={reset}
                    className="flex items-center gap-1.5 text-xs text-foreground/40 hover:text-foreground/80 transition-colors shrink-0"
                  >
                    <RotateCcw className="w-3.5 h-3.5" /> Nova música
                  </button>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <SummaryCard icon={Music2} label="Tom" value={result.key.symbol} hint={result.key.ptLabel} />
                  <SummaryCard
                    icon={Gauge}
                    label="BPM"
                    value={String(bpmOpt?.bpm ?? result.bpm.bpm)}
                  />
                  <SummaryCard
                    icon={AudioWaveform}
                    label="Compasso"
                    value={result.bpm.timeSignature ?? "—"}
                  />
                  <SummaryCard icon={Clock} label="Duração" value={formatDuration(result.duration)} />
                </div>
              </div>
            ) : (
              <div className="glass-card rounded-3xl border border-foreground/10 p-5">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2 min-w-0">
                    {inputMode === "search" ? (
                      <Search className="w-4 h-4 text-primary shrink-0" />
                    ) : (
                      <Mic className="w-4 h-4 text-primary shrink-0" />
                    )}
                    <p className="text-sm text-foreground/80 truncate">{fileName}</p>
                  </div>
                  <button
                    onClick={reset}
                    className="flex items-center gap-1.5 text-xs text-foreground/40 hover:text-foreground/80 transition-colors shrink-0"
                  >
                    <RotateCcw className="w-3.5 h-3.5" /> Nova música
                  </button>
                </div>
              </div>
            )}

            {/* ── Cifra da música ──────────────────────────────────────────── */}
            <div className="glass-card rounded-3xl border border-primary/20 bg-primary/5 p-6">
              {/* Status do pipeline */}
              {(cifraStatus === "transcribing" || cifraStatus === "searching") && (
                <div className="flex items-center gap-2 text-sm text-foreground/70">
                  <Loader2 className="w-4 h-4 animate-spin text-primary" />
                  {cifraStatus === "transcribing"
                    ? inputMode === "record"
                      ? "Ouvindo o que você cantou…"
                      : "Lendo a letra do áudio…"
                    : "Detectando a cifra dessa música…"}
                </div>
              )}

              {cifraStatus === "done" && cifraMeta && (
                <div>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h3 className="font-display font-bold text-foreground text-lg leading-tight">
                        {cifraMeta.title || "Cifra"}
                      </h3>
                      {cifraMeta.artist && (
                        <p className="text-sm text-foreground/50 mt-0.5">{cifraMeta.artist}</p>
                      )}
                    </div>
                    {currentKeyName && (
                      <span className="shrink-0 inline-flex items-center gap-1.5 rounded-xl border border-primary/30 bg-primary/10 px-3 py-1.5 text-sm font-semibold text-primary">
                        <Music2 className="w-3.5 h-3.5" /> Tom {currentKeyName}
                        {transpose !== 0 && (
                          <span className="text-primary/60">
                            ({transpose > 0 ? "+" : ""}
                            {transpose})
                          </span>
                        )}
                      </span>
                    )}
                  </div>
                  <p className="flex items-center gap-1.5 text-[12px] text-emerald-300 mt-2">
                    <Check className="w-3.5 h-3.5 shrink-0" /> Cifra encontrada — veja abaixo.
                  </p>

                  {/* Áudio da música para ouvir enquanto toca */}
                  {(cifraMeta.youtubeId || cifraMeta.youtubeUrl) && (
                    <div className="mt-4">
                      <div className="flex items-center gap-2 mb-2">
                        <Youtube className="w-4 h-4 text-primary" />
                        <p className="text-sm font-semibold text-foreground/90">Ouça a música</p>
                      </div>
                      {cifraMeta.youtubeId ? (
                        <div className="overflow-hidden rounded-2xl border border-foreground/10 bg-black aspect-video">
                          <iframe
                            ref={ytIframeRef}
                            key={cifraMeta.youtubeId}
                            src={`https://www.youtube-nocookie.com/embed/${cifraMeta.youtubeId}?enablejsapi=1`}
                            title={`${cifraMeta.title} — ${cifraMeta.artist}`}
                            className="w-full h-full"
                            allow="accelerometer; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                            allowFullScreen
                          />
                        </div>
                      ) : (
                        <a
                          href={cifraMeta.youtubeUrl ?? undefined}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold border border-foreground/10 text-foreground/80 hover:border-primary/50 hover:bg-primary/[0.06] transition-all"
                        >
                          <Youtube className="w-4 h-4" /> Ouvir no YouTube
                        </a>
                      )}
                    </div>
                  )}
                </div>
              )}

              {cifraStatus === "failed" && cifraNotice && (
                <div className="flex items-start gap-2 text-sm text-amber-900 bg-amber-100 border border-amber-400/60 rounded-xl px-4 py-3">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{cifraNotice}</span>
                </div>
              )}

              {/* Versões detectadas — o usuário escolhe a sua */}
              {cifraVersions.length > 0 && (
                <div className="mt-4">
                  <div className="flex items-center gap-2 mb-3">
                    <Sparkles className="w-4 h-4 text-primary" />
                    <p className="text-sm font-semibold text-foreground/90">
                      Versões que o Kordi detectou
                    </p>
                  </div>
                  <div className="grid gap-2.5">
                    {cifraVersions.map((v) => {
                      const loading = pickingId === v.id;
                      const disabled = pickingId !== null && !loading;
                      return (
                        <button
                          key={v.id}
                          onClick={() => handlePickVersion(v)}
                          disabled={pickingId !== null}
                          className={cn(
                            "group flex items-center justify-between gap-3 text-left rounded-2xl border px-4 py-3 transition-all",
                            disabled
                              ? "border-foreground/5 bg-foreground/[0.02] opacity-50 cursor-not-allowed"
                              : "border-foreground/10 bg-secondary/40 hover:border-primary/50 hover:bg-primary/[0.06]",
                          )}
                        >
                          <div className="min-w-0">
                            <p className="font-medium text-foreground truncate">{v.title}</p>
                            {v.artist && (
                              <p className="text-[13px] text-foreground/50 truncate">{v.artist}</p>
                            )}
                          </div>
                          {loading ? (
                            <Loader2 className="w-4 h-4 shrink-0 animate-spin text-primary" />
                          ) : (
                            <span className="shrink-0 inline-flex items-center gap-1.5 text-[13px] font-semibold text-primary/80 group-hover:text-primary">
                              Usar esta <ChevronRight className="w-4 h-4" />
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Rede de segurança: ajustar o nome e buscar de novo */}
              {cifraStatus !== "transcribing" && cifraStatus !== "searching" && (
                <div className="mt-4">
                  <label className="block text-sm font-medium text-foreground/80 mb-2">
                    {cifraStatus === "done"
                      ? "Não é essa música? Ajuste o nome e detecte de novo"
                      : "Ajuste o nome da música e tente de novo"}
                  </label>
                  <div className="flex flex-col sm:flex-row gap-3">
                    <input
                      type="text"
                      value={cifraQuery}
                      onChange={(e) => setCifraQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void handleFetchCifraByName();
                        }
                      }}
                      placeholder="Ex.: Gabriela Rocha - Atos 2"
                      className="flex-1 bg-secondary/40 border border-foreground/10 rounded-xl px-4 py-3 text-foreground text-sm placeholder:text-muted-foreground/40 focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent transition-all"
                    />
                    <button
                      onClick={handleFetchCifraByName}
                      disabled={cifraQuery.trim().length === 0}
                      className={cn(
                        "inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl font-semibold text-sm transition-all shrink-0",
                        cifraQuery.trim().length === 0
                          ? "bg-foreground/5 text-foreground/30 cursor-not-allowed"
                          : "btn-kordi",
                      )}
                    >
                      <Sparkles className="w-4 h-4" /> Detectar cifra
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* ── Estúdio de áudio: sem voz / voz em destaque ───────────────── */}
            {(inputMode === "upload" || inputMode === "search") && (
              <div className="glass-card rounded-3xl border border-foreground/10 p-6">
                <div className="flex items-center gap-2 mb-1">
                  <Headphones className="w-4 h-4 text-primary" />
                  <h3 className="font-display font-bold text-foreground text-base">Estúdio de áudio</h3>
                </div>
                <p className="text-[12px] text-muted-foreground/70 mb-4">
                  Ouça a música <strong className="text-foreground/80">sem a voz</strong> na hora (para
                  cantar/tocar por cima) ou realce a{" "}
                  <strong className="text-foreground/80">voz em destaque</strong>. É um efeito do próprio
                  app — funciona melhor em gravações de estúdio em estéreo e não fica perfeito como
                  uma separação profissional.
                </p>

                <input
                  ref={studioInputRef}
                  type="file"
                  accept={ACCEPT}
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) loadStudioFile(f);
                    e.target.value = "";
                  }}
                />

                {inputMode === "search" && !stemFileName && !cifraMeta?.youtubeId ? (
                  <div className="rounded-2xl border border-dashed border-foreground/15 bg-foreground/[0.02] p-5 text-center">
                    <p className="text-sm text-foreground/70 mb-1">
                      Para ouvir a versão sem voz ou destacar o vocal, envie o arquivo de áudio
                      desta música.
                    </p>
                    <p className="text-[12px] text-muted-foreground/60 mb-4">
                      O som do player não pode ser editado — o estúdio trabalha no arquivo que você
                      enviar.
                    </p>
                    <button
                      onClick={() => studioInputRef.current?.click()}
                      className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-sm font-semibold btn-kordi"
                    >
                      <UploadCloud className="w-4 h-4" /> Enviar áudio (MP3, WAV)
                    </button>
                    {liveError && (
                      <div className="mt-4 flex items-start gap-2 text-left text-sm text-amber-900 bg-amber-100 border border-amber-400/60 rounded-xl px-4 py-3">
                        <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                        <span>{liveError}</span>
                      </div>
                    )}
                  </div>
                ) : (
                <>
                {stemFileName ? (
                  <div className="flex items-center gap-2 mb-3 text-[12px] text-foreground/50">
                    <FileAudio className="w-3.5 h-3.5 text-primary shrink-0" />
                    <span className="truncate">{stemFileName}</span>
                  </div>
                ) : (
                  inputMode === "search" && (
                    <p className="text-[12px] text-muted-foreground/70 mb-3">
                      Vamos usar o áudio desta música do YouTube — é só escolher uma opção abaixo.{" "}
                      <button
                        onClick={() => studioInputRef.current?.click()}
                        className="text-primary/90 hover:text-primary underline underline-offset-2"
                      >
                        ou envie seu próprio arquivo
                      </button>
                    </p>
                  )
                )}

                {/* ── Qualidade da separação (escolha por música) ─────────── */}
                <div className="mb-3 rounded-2xl border border-foreground/10 bg-secondary/40 p-3">
                  <div className="flex items-center gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="text-[12px] font-semibold text-foreground/80">Qualidade</p>
                      <p className="text-[11px] text-foreground/45">
                        {studioQuality === "fast"
                          ? "Rápido — toca na hora, direto no seu aparelho"
                          : "Máxima qualidade — separa muito melhor, leva alguns minutos"}
                      </p>
                    </div>
                    <div className="inline-flex rounded-xl border border-foreground/10 bg-foreground/[0.03] p-1 shrink-0">
                      <button
                        onClick={() => setStudioQuality("fast")}
                        className={cn(
                          "px-3 py-1.5 rounded-lg text-[12px] font-semibold transition-all",
                          studioQuality === "fast"
                            ? "bg-primary text-primary-foreground"
                            : "text-foreground/60 hover:text-foreground",
                        )}
                      >
                        Rápido
                      </button>
                      <button
                        onClick={() => {
                          setFastFallbackNotice("");
                          setStudioQuality("max");
                        }}
                        className={cn(
                          "px-3 py-1.5 rounded-lg text-[12px] font-semibold transition-all",
                          studioQuality === "max"
                            ? "bg-primary text-primary-foreground"
                            : "text-foreground/60 hover:text-foreground",
                        )}
                      >
                        Máxima
                      </button>
                    </div>
                  </div>
                </div>

                {/* ── Mesa de mistura RÁPIDA (voz + sem voz no navegador) ───── */}
                {studioQuality === "fast" && (
                <div className="rounded-2xl border border-foreground/10 bg-secondary/40 p-4">
                  <div className="flex items-center gap-3">
                    <Headphones className="w-5 h-5 text-primary shrink-0" />
                    <div className="min-w-0 flex-1">
                      <p className="font-semibold text-foreground text-sm">Mesa de mistura</p>
                      <p className="text-[12px] text-foreground/50">
                        Um player com faders — ajuste a voz, o instrumental e o metrônomo
                      </p>
                    </div>
                    {!fastMixUrls && (
                      <button
                        onClick={() => void prepareFastMix()}
                        disabled={fastMixBusy || fastMixFetching}
                        className={cn(
                          "inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold transition-all shrink-0",
                          fastMixBusy || fastMixFetching
                            ? "bg-foreground/[0.04] text-foreground/40 cursor-not-allowed"
                            : "btn-kordi",
                        )}
                      >
                        {fastMixBusy || fastMixFetching ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <Sparkles className="w-4 h-4" />
                        )}
                        Preparar
                      </button>
                    )}
                  </div>

                  {fastMixFetching && (
                    <div className="mt-3 flex items-center gap-2 text-[12px] text-foreground/60">
                      <Loader2 className="w-4 h-4 shrink-0 animate-spin text-primary" />
                      {fastMixFetchMode === "server"
                        ? "Baixando o áudio da música… pode levar alguns segundos."
                        : "Não deu para baixar direto. Autorize o compartilhamento de áudio da aba quando o navegador pedir — a música toca uma vez para capturarmos o áudio…"}
                    </div>
                  )}

                  {fastMixBusy && (
                    <div className="mt-3">
                      <div className="h-1.5 rounded-full bg-foreground/10 overflow-hidden">
                        <div
                          className="h-full bg-primary transition-all"
                          style={{ width: `${Math.round(fastMixProgress * 100)}%` }}
                        />
                      </div>
                      <p className="text-[12px] text-foreground/50 mt-2">
                        Preparando a mistura… {Math.round(fastMixProgress * 100)}%
                      </p>
                    </div>
                  )}

                  {fastFallbackNotice && (
                    <div className="mt-3 flex items-start gap-2 text-sm text-amber-900 bg-amber-100 border border-amber-400/60 rounded-xl px-4 py-3">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                      <span>{fastFallbackNotice}</span>
                    </div>
                  )}

                  {fastMixError && (
                    <div className="mt-3 flex items-start gap-2 text-sm text-amber-900 bg-amber-100 border border-amber-400/60 rounded-xl px-4 py-3">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                      <span>{fastMixError}</span>
                    </div>
                  )}

                  {fastMixUrls && !fastMixBusy && (
                    <div className="mt-4">
                      <StemMixer
                        key={`fastmix-${fastMixUrls.instrumental}`}
                        vocalsUrl={fastMixUrls.vocals}
                        instrumentalUrl={fastMixUrls.instrumental}
                        downloadExt="wav"
                        initialBpm={result ? bpmOpt?.bpm ?? result.bpm.bpm : undefined}
                        initialTimeSignature={result?.bpm.timeSignature}
                        sourceFile={audioFileRef.current}
                        stopRef={stemStopRef}
                      />
                    </div>
                  )}
                </div>
                )}

                {/* ── Máxima qualidade: separação completa (voz + sem voz) ──── */}
                {studioQuality === "max" && (
                <div className="rounded-2xl border border-foreground/10 bg-secondary/40 p-4">
                  <div className="flex items-center gap-3">
                    <Sparkles className="w-5 h-5 text-primary shrink-0" />
                    <div className="min-w-0 flex-1">
                      <p className="font-semibold text-foreground text-sm">Máxima qualidade</p>
                      <p className="text-[12px] text-foreground/50">
                        Separa a voz e o instrumental com o máximo de isolamento
                      </p>
                    </div>
                    {hqStatus !== "ready" && (
                      <button
                        onClick={() => void prepareHq()}
                        disabled={hqStatus === "preparing"}
                        className={cn(
                          "inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold transition-all shrink-0",
                          hqStatus === "preparing"
                            ? "bg-foreground/[0.04] text-foreground/40 cursor-not-allowed"
                            : "btn-kordi",
                        )}
                      >
                        {hqStatus === "preparing" ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <Sparkles className="w-4 h-4" />
                        )}
                        {hqStatus === "preparing" ? "Preparando…" : "Preparar"}
                      </button>
                    )}
                  </div>

                  {hqStatus === "preparing" && (
                    <div className="mt-3 flex items-start gap-2 text-[12px] text-foreground/60">
                      <Loader2 className="w-4 h-4 shrink-0 animate-spin text-primary mt-0.5" />
                      <span>
                        Preparando a separação de máxima qualidade. Isso pode levar
                        alguns minutos — pode deixar esta tela aberta e voltar daqui a
                        pouco.
                      </span>
                    </div>
                  )}

                  {hqError && (
                    <div className="mt-3 flex items-start gap-2 text-sm text-amber-900 bg-amber-100 border border-amber-400/60 rounded-xl px-4 py-3">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                      <span>{hqError}</span>
                    </div>
                  )}

                  {hqStatus === "ready" && hqKey && (
                    <div className="mt-3 space-y-3">
                      <div className="rounded-2xl border border-primary/20 bg-primary/5 p-4">
                        <div className="flex items-center gap-2 mb-1">
                          <Headphones className="w-4 h-4 text-primary shrink-0" />
                          <p className="text-sm font-semibold text-foreground/90">Mesa de mistura</p>
                        </div>
                        <p className="text-[11px] text-foreground/45 mb-3">
                          Toque a música e ajuste a voz, o instrumental e o metrônomo como quiser
                        </p>
                        <StemMixer
                          key={`mixer-${hqKey}`}
                          vocalsUrl={stemsFileUrl(hqKey, "vocals")}
                          instrumentalUrl={stemsFileUrl(hqKey, "instrumental")}
                          initialBpm={result ? bpmOpt?.bpm ?? result.bpm.bpm : undefined}
                          initialTimeSignature={result?.bpm.timeSignature}
                          sourceFile={audioFileRef.current}
                          stopRef={stemStopRef}
                        />
                      </div>
                    </div>
                  )}
                </div>
                )}
                </>
                )}
              </div>
            )}

            {/* ── Cifra exibida ────────────────────────────────────────────── */}
            <AnimatePresence>
              {chartReady && (
                <motion.div
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: 10 }}
                  className="glass-card rounded-3xl border border-foreground/10 p-6"
                >
                  <p className="text-[12px] text-muted-foreground/70 mb-4">
                    Você pode ajustar o que quiser antes de usar.
                  </p>

                  {/* ── Mudar o tom ──────────────────────────────────────── */}
                  {!editingChart && (
                    <div className="mb-4 flex flex-wrap items-center gap-2 rounded-2xl border border-foreground/10 bg-secondary/30 px-3 py-2.5">
                      <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-foreground/80 mr-1">
                        <Music2 className="w-4 h-4 text-primary" /> Mudar o tom
                      </span>
                      <button
                        onClick={() => stepSemitone(-1)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-sm font-medium border border-foreground/10 text-foreground/80 hover:border-primary/50 hover:bg-primary/[0.06] transition-all"
                        title="Descer meio tom"
                      >
                        <Minus className="w-3.5 h-3.5" /> Descer ½ tom
                      </button>
                      <button
                        onClick={() => stepSemitone(1)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-sm font-medium border border-foreground/10 text-foreground/80 hover:border-primary/50 hover:bg-primary/[0.06] transition-all"
                        title="Subir meio tom"
                      >
                        <Plus className="w-3.5 h-3.5" /> Subir ½ tom
                      </button>

                      {currentKeyName ? (
                        <span className="inline-flex items-center gap-1.5 rounded-xl border border-primary/30 bg-primary/10 px-3 py-1.5 text-sm font-semibold text-primary">
                          {currentKeyName}
                          {transpose !== 0 && (
                            <span className="text-primary/60">
                              ({transpose > 0 ? "+" : ""}
                              {transpose})
                            </span>
                          )}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 rounded-xl border border-foreground/10 bg-foreground/[0.03] px-3 py-1.5 text-sm font-medium text-foreground/50">
                          Tom não detectado
                          {transpose !== 0 && (
                            <span>
                              ({transpose > 0 ? "+" : ""}
                              {transpose})
                            </span>
                          )}
                        </span>
                      )}

                      {keySelectOptions.length > 0 && currentKeyPc !== null && (
                        <label className="inline-flex items-center gap-1.5 text-sm text-foreground/60">
                          <span className="hidden sm:inline">Tom específico:</span>
                          <select
                            value={currentKeyPc}
                            onChange={(e) => selectKeyPc(Number(e.target.value))}
                            className="bg-secondary/60 border border-foreground/10 rounded-xl px-2.5 py-1.5 text-sm font-semibold text-foreground focus:outline-none focus:ring-2 focus:ring-primary"
                          >
                            {keySelectOptions.map((o) => (
                              <option key={o.pc} value={o.pc}>
                                {o.label}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}

                      {transpose !== 0 && (
                        <button
                          onClick={() => setTranspose(0)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-sm font-medium text-foreground/60 hover:text-foreground hover:bg-foreground/5 transition-all"
                          title="Voltar ao tom original"
                        >
                          <RotateCcw className="w-3.5 h-3.5" /> Original
                        </button>
                      )}
                    </div>
                  )}

                  {editingChart ? (
                    <textarea
                      value={chart}
                      onChange={(e) => {
                        chartClaimRef.current++; // edição do usuário tem prioridade
                        setChart(e.target.value);
                      }}
                      spellCheck={false}
                      className="w-full min-h-[260px] bg-secondary/40 border border-primary/30 rounded-xl px-4 py-3 text-foreground font-mono text-sm focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent transition-all resize-y leading-loose whitespace-pre"
                    />
                  ) : (
                    <ChordSheet text={displayChart} />
                  )}

                  <div className="mt-4 flex flex-wrap gap-2">
                    <button
                      onClick={toggleEditChart}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-medium border border-foreground/10 text-foreground/70 hover:bg-foreground/5 hover:text-foreground transition-all"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                      {editingChart ? "Concluir edição" : "Editar"}
                    </button>
                    <button
                      onClick={copyChart}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-medium border border-foreground/10 text-foreground/70 hover:bg-foreground/5 hover:text-foreground transition-all"
                    >
                      {copied ? (
                        <Check className="w-3.5 h-3.5 text-emerald-400" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      {copied ? "Copiado!" : "Copiar cifra"}
                    </button>
                    <button
                      onClick={abrirModalFavoritos}
                      className={cn(
                        "inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-medium border transition-all",
                        favSalvo
                          ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-400"
                          : "border-foreground/10 text-foreground/70 hover:bg-foreground/5 hover:text-foreground",
                      )}
                    >
                      {favSalvo ? (
                        <Check className="w-3.5 h-3.5" />
                      ) : (
                        <Heart className="w-3.5 h-3.5" />
                      )}
                      {favSalvo ? "Salva nos favoritos!" : "Salvar nos favoritos"}
                    </button>
                    <button
                      onClick={sendChartToSofisticador}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-semibold btn-kordi"
                    >
                      <Wand2 className="w-3.5 h-3.5" /> Sofisticar cifra
                    </button>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Modal: salvar cifra nos favoritos (original ou sofisticada) */}
      <AnimatePresence>
        {favModalOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
            onClick={(e) => { if (e.target === e.currentTarget) setFavModalOpen(false); }}
          >
            <motion.div
              initial={{ scale: 0.92, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.92, opacity: 0 }}
              className="bg-modal border border-foreground/10 rounded-2xl p-6 w-full max-w-md shadow-2xl"
            >
              <div className="flex items-center gap-3 mb-5">
                <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-[#C24BF7] to-[#4B45E8] flex items-center justify-center">
                  <Heart className="w-4 h-4 text-white" />
                </div>
                <div>
                  <h2 className="font-display font-bold text-foreground text-lg">Salvar nos favoritos</h2>
                  <p className="text-xs text-muted-foreground">
                    {currentKeyName ? `Tom atual: ${currentKeyName}` : "A cifra é salva como está na tela"}
                  </p>
                </div>
              </div>

              <label className="block text-xs font-bold text-foreground/50 uppercase tracking-widest mb-2">
                Nome da cifra
              </label>
              <input
                autoFocus
                type="text"
                value={favTitulo}
                onChange={(e) => setFavTitulo(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") confirmarSalvarFavoritos(); }}
                placeholder="Ex: Gabriela Rocha - Atos 2"
                className="w-full bg-foreground/5 border border-foreground/10 rounded-xl px-4 py-3 text-foreground text-sm placeholder:text-muted-foreground/40 focus:outline-none focus:ring-2 focus:ring-[#8B5CF6] focus:border-transparent mb-5"
              />

              <label className="block text-xs font-bold text-foreground/50 uppercase tracking-widest mb-2">
                Versão a salvar
              </label>
              <div className="grid grid-cols-2 gap-2 mb-2">
                <button
                  onClick={() => setFavVersao("original")}
                  className={cn(
                    "col-span-2 py-2.5 px-3 rounded-xl border text-sm font-bold transition-all",
                    favVersao === "original"
                      ? "border-[#8B5CF6] bg-[#8B5CF6]/10 text-[#9673FF]"
                      : "border-foreground/10 bg-foreground/[0.02] text-foreground/50 hover:border-foreground/20",
                  )}
                >
                  Cifra original
                </button>
              </div>
              <div className="grid grid-cols-3 gap-2 mb-5">
                {([
                  { key: "suave", label: "Suave" },
                  { key: "intermediario", label: "Intermediário" },
                  { key: "avancado", label: "Avançado" },
                ] as const).map((l) => (
                  <button
                    key={l.key}
                    onClick={() => setFavVersao(l.key)}
                    className={cn(
                      "py-2.5 px-2 rounded-xl border text-xs font-bold transition-all",
                      favVersao === l.key
                        ? "border-[#8B5CF6] bg-[#8B5CF6]/10 text-[#9673FF]"
                        : "border-foreground/10 bg-foreground/[0.02] text-foreground/50 hover:border-foreground/20",
                    )}
                  >
                    {l.label}
                  </button>
                ))}
              </div>
              <p className="text-[11px] text-foreground/30 -mt-3 mb-5">
                "Suave", "Intermediário" e "Avançado" salvam a cifra sofisticada nesse nível.
              </p>

              <div className="flex gap-3">
                <button
                  onClick={() => setFavModalOpen(false)}
                  className="flex-1 py-2.5 rounded-xl border border-foreground/10 text-foreground/50 text-sm font-medium hover:bg-foreground/5 transition-all"
                >
                  Cancelar
                </button>
                <button
                  onClick={confirmarSalvarFavoritos}
                  className="flex-1 py-2.5 rounded-xl btn-kordi text-sm font-bold flex items-center justify-center gap-2"
                >
                  <Heart className="w-4 h-4" /> Salvar
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

// ── Mesa de mistura ───────────────────────────────────────────────────────────
// Toca a voz e o instrumental juntos (streaming, sem baixar/decodificar tudo
// antes) e cada um tem seu próprio controle de volume. O instrumental é o relógio
// mestre; a voz é mantida alinhada com uma correção de sincronia leve.
// Correção de sincronia voz↔instrumental. Antes a voz era "saltada"
// (`currentTime =`) sempre que defasava — mas saltar um <audio> em reprodução
// causa um pequeno corte/silêncio. Com a VOZ ISOLADA (instrumental no zero) cada
// salto vira um corte audível ("vários cortes"). Agora corrigimos a defasagem
// acelerando/desacelerando levemente a voz (sem corte); só saltamos em uma
// defasagem grande (nível de "pulo"), que já é uma descontinuidade de qualquer jeito.
const SYNC_DEADBAND = 0.035; // dentro disso, considera em sincronia (rate = 1)
const SYNC_HARD_THRESHOLD = 0.35; // acima disso, salto inevitável (pulo/seek)
const SYNC_MAX_RATE_ADJ = 0.06; // ajuste máximo de velocidade (±6%) ao recolar

function StemFader({
  icon: Icon,
  label,
  value,
  onChange,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  value: number;
  onChange: (v: number) => void;
}) {
  return (
    <div className="rounded-xl border border-foreground/10 bg-foreground/[0.03] px-3 py-2.5">
      <div className="flex items-center justify-between mb-1.5">
        <span className="inline-flex items-center gap-1.5 text-[12px] text-foreground/70">
          <Icon className="w-3.5 h-3.5 text-primary" /> {label}
        </span>
        <span className="text-[12px] font-mono text-primary tabular-nums">
          {Math.round(value * 100)}%
        </span>
      </div>
      <input
        type="range"
        min={0}
        max={1}
        step={0.01}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full h-1.5 accent-primary cursor-pointer"
        aria-label={`Quantidade de ${label}`}
      />
    </div>
  );
}

// ── Metrônomo da música (usa o motor do metrônomo inteligente) ───────────────
const METRO_MIN_BPM = 40;
const METRO_MAX_BPM = 240;
const METRO_DEFAULT_BPM = 90;

// Ajuste fino de sincronia do clique (em segundos). O clique agora toca no MESMO
// AudioContext da música (mesmo relógio de saída), então não há mais a latência
// do <audio> em streaming para compensar. O controle é um micro-ajuste por
// gosto/aparelho (0 = padrão). A chave v3 descarta os valores salvos pelos
// esquemas anteriores, que ficariam errados com a compensação abaixo.
const METRO_SYNC_KEY = "harmonic.metroSync3";
// Compensação fixa do clique da mesa (s), medida de ouvido numa música real
// (Gabriela Rocha — Atos 2): o clique soava 40 ms atrasado em relação à música.
// Negativo = clique mais CEDO. É somada ao ajuste fino do usuário.
const MIXER_CLICK_COMP_SEC = -0.04;
const METRO_SYNC_DEFAULT = 0;
const METRO_SYNC_MIN = -0.3;
const METRO_SYNC_MAX = 0.4;
const METRO_SYNC_STEP = 0.02;

// Rótulos das 3 opções de tempo (idênticas ao módulo "Metrônomo").
const RELATION_LABEL: Record<BpmRelation, string> = {
  metade: "Metade",
  principal: "Principal",
  dobro: "Dobro",
};

function StemMixer({
  vocalsUrl,
  instrumentalUrl,
  downloadExt = "mp3",
  initialBpm,
  initialTimeSignature,
  sourceFile,
  stopRef,
}: {
  vocalsUrl: string;
  instrumentalUrl: string;
  downloadExt?: "mp3" | "wav";
  initialBpm?: number | null;
  initialTimeSignature?: DetectedTimeSignature | null;
  /**
   * Áudio ORIGINAL da música (mistura completa). Quando presente, a identificação
   * do tempo roda sobre ELE — exatamente como o módulo "Metrônomo" — em vez do
   * instrumental separado, cuja separação atenua bumbo/baixo e distorce a
   * detecção (BPM errado e clique no contratempo).
   */
  sourceFile?: File | null;
  stopRef?: React.MutableRefObject<(() => void) | null>;
}) {
  const instRef = useRef<HTMLAudioElement | null>(null);
  const vocalRef = useRef<HTMLAudioElement | null>(null);
  const vocalVolRef = useRef(1);
  const instVolRef = useRef(1);
  // ── Grafo Web Audio compartilhado (mesa + metrônomo no MESMO relógio) ───────
  // Os dois stems entram no MESMO AudioContext (via MediaElementSource) que o
  // metrônomo usa para agendar o clique. Assim música e clique saem pelo mesmo
  // caminho de áudio — sem a diferença de latência do <audio> em streaming que
  // deixava o clique adiantado. É como o módulo "Metrônomo" fica preciso.
  const audioCtxRef = useRef<AudioContext | null>(null);
  const instSrcRef = useRef<MediaElementAudioSourceNode | null>(null);
  const vocalSrcRef = useRef<MediaElementAudioSourceNode | null>(null);
  const instGainRef = useRef<GainNode | null>(null);
  const vocalGainRef = useRef<GainNode | null>(null);

  const [loadState, setLoadState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [isPlaying, setIsPlaying] = useState(false);
  const [duration, setDuration] = useState(0);
  const [position, setPosition] = useState(0);
  const [vocalVol, setVocalVol] = useState(1);
  const [instVol, setInstVol] = useState(1);

  // ── Metrônomo embutido: toca junto com o áudio, no tempo da música ──────────
  // metroBpm é o BPM PRECISO (não arredondado) que alimenta o motor — é o que
  // evita o arrasto ao longo da música. A exibição usa o valor arredondado.
  // metroOffset é a fase (posição da 1ª batida): mantém o clique colado no tempo.
  const [metroBpm, setMetroBpm] = useState(0);
  const [metroOffset, setMetroOffset] = useState(0);
  // Instantes (s) de cada batida rastreada no servidor (estilo profissional).
  // Quando presente, o metrônomo clica EXATAMENTE em cima de cada batida real
  // da música — em vez de uma grade rígida estimada (que arrastava/errava).
  const [metroBeats, setMetroBeats] = useState<number[] | null>(null);
  const [metroTs, setMetroTs] = useState<DetectedTimeSignature | null>(initialTimeSignature ?? null);
  const [metroVol, setMetroVol] = useState(0.5);
  const [bpmDetecting, setBpmDetecting] = useState(true);
  // 3 opções de tempo (metade / principal / dobro) — a MESMA inteligência do
  // módulo "Metrônomo". O usuário escolhe qual oitava usar; ao trocar, a grade
  // de batidas é recalculada e o clique re-sincroniza com a música.
  const [bpmOptions, setBpmOptions] = useState<BpmOption[]>([]);
  const [bpmChoice, setBpmChoice] = useState(-1);
  const [bpmRecommended, setBpmRecommended] = useState(-1);
  // Token para descartar recálculos de grade obsoletos (troca rápida de opção).
  const gridTokenRef = useRef(0);
  // Calibração de sincronia (s): o áudio em streaming tem uma latência um pouco
  // maior que o clique do Web Audio, então o clique soa levemente À FRENTE. Um
  // valor positivo atrasa o clique para colá-lo na música. É por DISPOSITIVO
  // (a latência varia entre aparelhos), por isso fica salvo no navegador.
  const [metroSync, setMetroSync] = useState<number>(() => {
    try {
      const raw = localStorage.getItem(METRO_SYNC_KEY);
      const n = raw === null ? NaN : Number.parseFloat(raw);
      return Number.isFinite(n) ? Math.max(METRO_SYNC_MIN, Math.min(METRO_SYNC_MAX, n)) : METRO_SYNC_DEFAULT;
    } catch {
      return METRO_SYNC_DEFAULT;
    }
  });
  const changeMetroSync = useCallback((next: number) => {
    const clamped = Math.max(METRO_SYNC_MIN, Math.min(METRO_SYNC_MAX, Math.round(next * 1000) / 1000));
    setMetroSync(clamped);
    try {
      localStorage.setItem(METRO_SYNC_KEY, String(clamped));
    } catch {
      /* armazenamento indisponível: mantém só em memória */
    }
  }, []);

  // 6/8 é composto: 6 colcheias por compasso (a grade do servidor já vem na
  // colcheia). 3/4 → 3 tempos; o resto → 4.
  const beatsPerBar =
    metroTs === "6/8" ? 6 : metroTs === "3/4" ? 3 : metroTs === "2/4" ? 2 : 4;
  const metro = useSyncedMetronome({
    getPosition: () => instRef.current?.currentTime ?? 0,
    bpm: metroBpm,
    beatsPerBar,
    beatOffsetSec: metroOffset,
    syncOffsetSec: metroSync + MIXER_CLICK_COMP_SEC,
    beatTimes: metroBeats ?? undefined,
    volume: metroVol,
    // Clique no MESMO AudioContext em que a música toca: mesmo relógio de saída,
    // sem diferença de latência (exatamente como o módulo "Metrônomo").
    getAudioGraph: () => {
      const ctx = audioCtxRef.current;
      return ctx ? { ctx, destination: ctx.destination } : null;
    },
  });
  // Mantém start/stop do metrônomo acessíveis dentro de efeitos/handlers estáveis.
  const metroStartRef = useRef(metro.start);
  const metroStopRef = useRef(metro.stop);
  useEffect(() => {
    metroStartRef.current = metro.start;
    metroStopRef.current = metro.stop;
  }, [metro.start, metro.stop]);
  // Espelha o estado de detecção num ref para o togglePlay (deps estáveis) poder
  // BLOQUEAR o play enquanto o tempo/compasso ainda está sendo identificado.
  const bpmDetectingRef = useRef(bpmDetecting);
  useEffect(() => {
    bpmDetectingRef.current = bpmDetecting;
  }, [bpmDetecting]);

  // Identifica o andamento EXATAMENTE como o módulo "Metrônomo": `analyzeBpm`
  // varre a música inteira, escolhe sozinho o trecho mais rítmico (~10 s, o
  // mais fácil de ler a batida) e mede ali o BPM e a POSIÇÃO da 1ª batida
  // (phaseSec). O clique da mesa usa ESSE BPM na música inteira e ancora o
  // 1º clique NAQUELA batida (início do trecho + phaseSec), estendendo o pulso
  // constante para frente e para trás — a mesma âncora que faz o módulo
  // Metrônomo soar perfeito. Nenhum outro passo recalcula a fase por cima.
  const analysisSegStartRef = useRef(0);

  // Aplica uma opção (metade/principal/dobro) no motor do clique, ancorando na
  // batida detectada do trecho analisado. Síncrono — trocar de oitava é imediato.
  const applyOptionGrid = useCallback((opt: BpmOption) => {
    // BPM PRECISO (fracionário), refinado sobre a música inteira: o inteiro erra
    // até ±0,5 e, estendido por minutos, deixava o clique sair do tempo (~1 batida
    // em 4 min). A âncora é a mesma batida medida pelo detector.
    const bpm = opt.preciseBpm > 0 ? opt.preciseBpm : opt.bpm;
    const T = 60 / bpm;
    const anchor = opt.anchorSec > 0 ? opt.anchorSec : analysisSegStartRef.current + opt.phaseSec;
    // Fase da grade no tempo 0 da música (pulso constante passa pela âncora).
    const offset = ((anchor % T) + T) % T;
    setMetroBeats(null);
    setMetroBpm(Math.max(METRO_MIN_BPM, Math.min(METRO_MAX_BPM, bpm)));
    setMetroOffset(offset);
  }, []);

  // Troca a oitava do clique para a opção escolhida (metade/principal/dobro),
  // reaproveitando a fase medida pelo detector para essa opção.
  const applyBpmOption = useCallback(
    (index: number) => {
      const opt = bpmOptions[index];
      if (!opt || opt.bpm <= 0) return;
      setBpmChoice(index);
      applyOptionGrid(opt);
    },
    [bpmOptions, applyOptionGrid],
  );

  useEffect(() => {
    let cancelled = false;
    const token = ++gridTokenRef.current;
    setBpmDetecting(true);
    setMetroBeats(null);
    setBpmOptions([]);
    setBpmChoice(-1);
    setBpmRecommended(-1);
    (async () => {
      const bpmHint = typeof initialBpm === "number" && initialBpm > 0 ? initialBpm : null;
      try {
        // Identifica no áudio ORIGINAL (mistura completa) quando disponível —
        // é o MESMO material que o módulo "Metrônomo" analisa. O instrumental
        // separado fica só como reserva: a separação atenua bumbo/baixo e faz a
        // detecção errar o BPM e cair no contratempo.
        let blob: Blob;
        if (sourceFile) {
          blob = sourceFile;
        } else {
          const resp = await fetch(instrumentalUrl);
          blob = await resp.blob();
        }
        const file =
          sourceFile ?? new File([blob], "instrumental", { type: blob.type || "audio/wav" });
        const buffer = await fileToAudioBuffer(file);
        if (cancelled) return;

        // Mapeia a música INTEIRA com o detector do módulo Metrônomo: ele
        // escolhe sozinho o trecho mais rítmico (mais fácil de identificar o
        // BPM), mede o tempo e a posição exata da 1ª batida ali, e gera as
        // 3 opções (metade/principal/dobro). O padrão selecionado é a oitava
        // mais próxima do BPM já confirmado no envio (mesmo detector, mesmo
        // áudio — consistente); o usuário pode trocar.
        const analysis = await analyzeBpm(buffer);
        if (cancelled || token !== gridTokenRef.current) return;

        const gridTs: DetectedTimeSignature | null =
          analysis.timeSignature ?? initialTimeSignature ?? null;
        setMetroTs(gridTs);

        if (analysis.options.length > 0) {
          analysisSegStartRef.current = analysis.segment?.start ?? 0;
          let chosenIndex =
            analysis.recommendedIndex >= 0 && analysis.recommendedIndex < analysis.options.length
              ? analysis.recommendedIndex
              : 0;
          if (bpmHint && bpmHint > 0) {
            let bestDelta = Infinity;
            analysis.options.forEach((opt, i) => {
              const d = Math.abs(opt.bpm - bpmHint);
              if (d < bestDelta) {
                bestDelta = d;
                chosenIndex = i;
              }
            });
          }
          setBpmOptions(analysis.options);
          setBpmChoice(chosenIndex);
          setBpmRecommended(analysis.recommendedIndex);
          const chosen = analysis.options[chosenIndex];
          if (chosen && chosen.bpm > 0) {
            // Mesma âncora do módulo Metrônomo: 1ª batida do trecho analisado,
            // estendida com pulso constante para a música inteira.
            applyOptionGrid(chosen);
          } else {
            setMetroBeats(null);
            setMetroBpm(bpmHint ?? METRO_DEFAULT_BPM);
            setMetroOffset(0);
          }
        } else {
          // Sem batida clara: fica com o BPM do envio, sem âncora de fase.
          setMetroBeats(null);
          setMetroBpm(bpmHint ?? METRO_DEFAULT_BPM);
          setMetroOffset(0);
        }
      } catch {
        if (!cancelled && token === gridTokenRef.current) {
          setMetroBeats(null);
          setMetroBpm(bpmHint ?? METRO_DEFAULT_BPM);
          setMetroOffset(0);
          setMetroTs(initialTimeSignature ?? null);
        }
      } finally {
        if (!cancelled) setBpmDetecting(false);
      }
    })();
    return () => {
      cancelled = true;
      // Invalida qualquer recálculo de grade em voo (inclusive troca de opção),
      // para não aplicar estado após desmontar/trocar de música.
      gridTokenRef.current++;
    };
  }, [instrumentalUrl, initialBpm, initialTimeSignature, sourceFile, applyOptionGrid]);

  // Cria os dois elementos de áudio uma única vez por par de faixas.
  useEffect(() => {
    const inst = new Audio();
    inst.src = instrumentalUrl;
    inst.preload = "auto";
    inst.volume = 1;
    const vocal = new Audio();
    vocal.src = vocalsUrl;
    vocal.preload = "auto";
    vocal.volume = 1;
    instRef.current = inst;
    vocalRef.current = vocal;

    const onMeta = () => setDuration(inst.duration || 0);
    const onTime = () => {
      setPosition(inst.currentTime);
      // Correção de sincronia: mantém a voz alinhada ao instrumental (mestre).
      // Em vez de saltar a voz (que corta o áudio quando ela está isolada),
      // ajustamos levemente a velocidade dela para recolar sem corte; só saltamos
      // em uma defasagem grande (pulo/seek), que já é uma descontinuidade.
      const v = vocalRef.current;
      if (!v || inst.paused) return;
      const drift = v.currentTime - inst.currentTime; // + = voz adiantada
      const ad = Math.abs(drift);
      if (ad > SYNC_HARD_THRESHOLD) {
        v.currentTime = inst.currentTime;
        v.playbackRate = 1;
      } else if (ad > SYNC_DEADBAND) {
        // Recola proporcionalmente à defasagem (suave, limitado a ±SYNC_MAX_RATE_ADJ).
        const adj = Math.max(-SYNC_MAX_RATE_ADJ, Math.min(SYNC_MAX_RATE_ADJ, drift * 0.5));
        v.playbackRate = 1 - adj; // adiantada → desacelera; atrasada → acelera
      } else if (v.playbackRate !== 1) {
        v.playbackRate = 1;
      }
    };
    const onCanPlay = () => setLoadState((s) => (s === "error" ? s : "ready"));
    const onWaiting = () => setLoadState((s) => (s === "ready" ? "loading" : s));
    const onPlaying = () => setLoadState("ready");
    const onEnded = () => {
      const v = vocalRef.current;
      inst.pause();
      inst.currentTime = 0;
      if (v) {
        v.pause();
        v.currentTime = 0;
        v.playbackRate = 1;
      }
      metroStopRef.current();
      setIsPlaying(false);
      setPosition(0);
    };
    const onError = () => setLoadState("error");

    inst.addEventListener("loadedmetadata", onMeta);
    inst.addEventListener("timeupdate", onTime);
    inst.addEventListener("canplay", onCanPlay);
    inst.addEventListener("waiting", onWaiting);
    inst.addEventListener("playing", onPlaying);
    inst.addEventListener("ended", onEnded);
    inst.addEventListener("error", onError);
    vocal.addEventListener("error", onError);

    return () => {
      inst.removeEventListener("loadedmetadata", onMeta);
      inst.removeEventListener("timeupdate", onTime);
      inst.removeEventListener("canplay", onCanPlay);
      inst.removeEventListener("waiting", onWaiting);
      inst.removeEventListener("playing", onPlaying);
      inst.removeEventListener("ended", onEnded);
      inst.removeEventListener("error", onError);
      vocal.removeEventListener("error", onError);
      metroStopRef.current();
      inst.pause();
      vocal.pause();
      inst.src = "";
      vocal.src = "";
      inst.load();
      vocal.load();
      instRef.current = null;
      vocalRef.current = null;
      // Descarta o grafo Web Audio: cada faixa precisa dos próprios
      // MediaElementSource (só podem ser criados uma vez por elemento). O
      // metrônomo re-vincula ao novo ctx no próximo play.
      audioCtxRef.current?.close().catch(() => {});
      audioCtxRef.current = null;
      instSrcRef.current = null;
      vocalSrcRef.current = null;
      instGainRef.current = null;
      vocalGainRef.current = null;
    };
  }, [vocalsUrl, instrumentalUrl]);

  // Ao sair do Audio Lab (keep-alive o mantém montado), pausa a reprodução para
  // não deixar a música tocando em segundo plano. A posição/volume é preservada.
  const active = useIsActive();
  useEffect(() => {
    if (active) return;
    instRef.current?.pause();
    vocalRef.current?.pause();
    metroStopRef.current();
    setIsPlaying(false);
  }, [active]);

  // Parada imediata (ex.: "Nova música"): a animação de saída atrasa o desmontar
  // do componente, então o pai chama esta função para parar o áudio na hora.
  useEffect(() => {
    if (!stopRef) return;
    stopRef.current = () => {
      instRef.current?.pause();
      vocalRef.current?.pause();
      metroStopRef.current();
      setIsPlaying(false);
    };
    return () => {
      stopRef.current = null;
    };
  }, [stopRef]);

  // Monta (uma vez) o grafo Web Audio: ambos os stems entram no MESMO ctx que o
  // metrônomo, cada um com seu ganho (os faders). O MediaElementSource só pode
  // ser criado UMA vez por elemento <audio>, então guardamos os nós. Chamado
  // dentro do gesto do usuário (togglePlay) para o AudioContext poder iniciar.
  const ensureAudioGraph = useCallback((): AudioContext | null => {
    const inst = instRef.current;
    const vocal = vocalRef.current;
    if (!inst || !vocal) return null;
    let ctx = audioCtxRef.current;
    if (!ctx) {
      const Ctor: typeof AudioContext =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      ctx = new Ctor();
      audioCtxRef.current = ctx;
      const instGain = ctx.createGain();
      instGain.gain.value = instVolRef.current;
      const vocalGain = ctx.createGain();
      vocalGain.gain.value = vocalVolRef.current;
      const instSrc = ctx.createMediaElementSource(inst);
      const vocalSrc = ctx.createMediaElementSource(vocal);
      instSrc.connect(instGain);
      instGain.connect(ctx.destination);
      vocalSrc.connect(vocalGain);
      vocalGain.connect(ctx.destination);
      instSrcRef.current = instSrc;
      vocalSrcRef.current = vocalSrc;
      instGainRef.current = instGain;
      vocalGainRef.current = vocalGain;
      // Os ganhos assumem o volume; os elementos ficam neutros (sem dupla atenuação).
      inst.volume = 1;
      vocal.volume = 1;
    }
    return ctx;
  }, []);

  const togglePlay = useCallback(async () => {
    const inst = instRef.current;
    const vocal = vocalRef.current;
    if (!inst || !vocal) return;
    if (!inst.paused) {
      inst.pause();
      vocal.pause();
      vocal.playbackRate = 1;
      metroStopRef.current();
      setIsPlaying(false);
      return;
    }
    // Não liberar a reprodução antes de identificar o tempo/compasso da música —
    // assim o metrônomo já começa cravado na pulsação certa.
    if (bpmDetectingRef.current) return;
    setLoadState((s) => (s === "ready" ? s : "loading"));
    vocal.currentTime = inst.currentTime;
    vocal.playbackRate = 1;
    // Grafo Web Audio (música + clique no mesmo relógio). Criado aqui, dentro do
    // gesto do usuário, então o AudioContext pode iniciar sem bloqueio.
    const ctx = ensureAudioGraph();
    if (ctx && ctx.state === "suspended") await ctx.resume();
    if (ctx) {
      instGainRef.current?.gain.setTargetAtTime(instVolRef.current, ctx.currentTime, 0.01);
      vocalGainRef.current?.gain.setTargetAtTime(vocalVolRef.current, ctx.currentTime, 0.01);
    }
    try {
      await Promise.all([inst.play(), vocal.play()]);
      // Metrônomo embutido: inicia junto com o áudio (dentro do gesto do usuário).
      void metroStartRef.current();
      setIsPlaying(true);
    } catch {
      inst.pause();
      vocal.pause();
      metroStopRef.current();
      setIsPlaying(false);
      setLoadState("error");
    }
  }, [ensureAudioGraph]);

  const seek = useCallback((t: number) => {
    const inst = instRef.current;
    const vocal = vocalRef.current;
    if (!inst || !vocal) return;
    const clamped = Math.max(0, Math.min(t, inst.duration || t));
    inst.currentTime = clamped;
    vocal.currentTime = clamped;
    vocal.playbackRate = 1;
    setPosition(clamped);
  }, []);

  const changeVocal = useCallback((v: number) => {
    vocalVolRef.current = v;
    setVocalVol(v);
    // Depois do grafo montado, o volume é o ganho do nó (transição suave). Antes
    // disso (nada tocou ainda), guarda no elemento — o grafo assume ao iniciar.
    const g = vocalGainRef.current;
    const ctx = audioCtxRef.current;
    if (g && ctx) g.gain.setTargetAtTime(v, ctx.currentTime, 0.01);
    else if (vocalRef.current) vocalRef.current.volume = v;
  }, []);

  const changeInst = useCallback((v: number) => {
    instVolRef.current = v;
    setInstVol(v);
    const g = instGainRef.current;
    const ctx = audioCtxRef.current;
    if (g && ctx) g.gain.setTargetAtTime(v, ctx.currentTime, 0.01);
    else if (instRef.current) instRef.current.volume = v;
  }, []);

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={() => void togglePlay()}
          disabled={loadState === "loading" || bpmDetecting}
          className={cn(
            "shrink-0 w-11 h-11 rounded-full flex items-center justify-center transition-all",
            loadState === "loading" || bpmDetecting
              ? "bg-foreground/[0.06] text-foreground/40"
              : "btn-kordi",
          )}
          aria-label={bpmDetecting ? "Identificando o tempo…" : isPlaying ? "Pausar" : "Tocar"}
        >
          {loadState === "loading" || bpmDetecting ? (
            <Loader2 className="w-5 h-5 animate-spin" />
          ) : isPlaying ? (
            <Pause className="w-5 h-5" />
          ) : (
            <Play className="w-5 h-5 ml-0.5" />
          )}
        </button>
        <input
          type="range"
          min={0}
          max={duration || 0.0001}
          step={0.05}
          value={position}
          onChange={(e) => seek(Number(e.target.value))}
          disabled={loadState !== "ready"}
          className="flex-1 h-1.5 accent-primary cursor-pointer disabled:cursor-not-allowed"
          aria-label="Posição da música"
        />
        <span className="text-[11px] font-mono text-foreground/50 tabular-nums w-[88px] text-right">
          {formatClock(position)} / {formatClock(duration)}
        </span>
      </div>

      {/* Tempo da música (BPM) — 3 opções (metade/principal/dobro), a MESMA
          inteligência do módulo "Metrônomo". O usuário escolhe a oitava certa e
          o clique re-sincroniza com a música. */}
      <div className="rounded-xl border border-foreground/10 bg-foreground/[0.03] px-3 py-2.5">
        <div className="flex items-center justify-between gap-3">
          <span className="inline-flex items-center gap-1.5 text-[12px] text-foreground/70">
            <Gauge className="w-3.5 h-3.5 text-primary" /> Tempo da música
          </span>
          {bpmDetecting || metroBpm <= 0 ? (
            <span className="inline-flex items-center gap-1.5 text-[12px] text-foreground/50">
              <Loader2 className="w-3.5 h-3.5 animate-spin" /> Identificando o tempo…
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-[11px] text-foreground/40">
              <span className="notranslate" translate="no">
                {Math.round(metroTs === "6/8" ? metroBpm / 3 : metroBpm)} BPM
                {metroTs === "6/8" ? " ♩." : ""} · {metroTs ?? "4/4"}
              </span>
            </span>
          )}
        </div>

        {!bpmDetecting && metroBpm > 0 && bpmOptions.length > 0 && (
          <>
            <div className="grid grid-cols-3 gap-1.5 mt-2.5">
              {bpmOptions.map((opt, idx) => {
                const active = bpmChoice === idx;
                return (
                  <button
                    key={opt.relation}
                    type="button"
                    onClick={() => applyBpmOption(idx)}
                    className={cn(
                      "relative rounded-xl border px-2 py-2 flex flex-col items-center transition-all",
                      active
                        ? "border-primary bg-primary/10 shadow-lg shadow-primary/10"
                        : "border-foreground/10 bg-foreground/[0.03] hover:border-foreground/25",
                    )}
                  >
                    {bpmRecommended === idx && (
                      <span className="absolute -top-1.5 right-1 text-[7px] font-bold uppercase tracking-wide text-primary bg-primary/15 border border-primary/25 rounded-full px-1 py-px">
                        Sugerido
                      </span>
                    )}
                    <span
                      className={cn(
                        "text-[9px] font-semibold uppercase tracking-wide",
                        active ? "text-primary" : "text-foreground/45",
                      )}
                    >
                      {RELATION_LABEL[opt.relation]}
                    </span>
                    <span
                      className="font-mono tabular-nums text-lg text-foreground leading-none mt-1 notranslate"
                      translate="no"
                    >
                      {metroTs === "6/8" ? Math.round(opt.bpm / 3) : opt.bpm}
                    </span>
                  </button>
                );
              })}
            </div>
            <p className="text-[10px] text-foreground/35 mt-1.5 leading-snug">
              Toque numa opção para o clique seguir esse tempo.
            </p>
          </>
        )}
      </div>

      {/* Ajuste fino do clique — calibração de sincronia (latência do aparelho).
          O som tem um pequeno atraso que muda de aparelho p/ aparelho; um toque
          aqui cola o clique 100% na música e fica salvo neste dispositivo. */}
      <div className="flex items-center justify-between gap-3 rounded-xl border border-foreground/10 bg-foreground/[0.03] px-3 py-2.5">
        <div className="flex flex-col">
          <span className="inline-flex items-center gap-1.5 text-[12px] text-foreground/70">
            <Gauge className="w-3.5 h-3.5 text-primary" /> Ajuste fino do clique
          </span>
          <span className="text-[11px] text-foreground/40 mt-0.5">
            {metroSync === 0
              ? "no tempo da música"
              : metroSync > 0
                ? `clique ${Math.round(metroSync * 1000)} ms mais tarde`
                : `clique ${Math.round(-metroSync * 1000)} ms mais cedo`}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => changeMetroSync(metroSync - METRO_SYNC_STEP)}
            disabled={metroSync <= METRO_SYNC_MIN}
            className="w-8 h-8 rounded-lg flex items-center justify-center bg-foreground/[0.06] text-foreground/80 hover:bg-foreground/10 transition-all disabled:opacity-30 disabled:cursor-not-allowed"
            aria-label="Clique mais cedo"
            title="Clique mais cedo"
          >
            <Minus className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => changeMetroSync(METRO_SYNC_DEFAULT)}
            className="px-2 h-8 rounded-lg text-[11px] font-medium bg-foreground/[0.06] text-foreground/70 hover:bg-foreground/10 transition-all"
            title="Voltar ao ajuste padrão"
          >
            Padrão
          </button>
          <button
            type="button"
            onClick={() => changeMetroSync(metroSync + METRO_SYNC_STEP)}
            disabled={metroSync >= METRO_SYNC_MAX}
            className="w-8 h-8 rounded-lg flex items-center justify-center bg-foreground/[0.06] text-foreground/80 hover:bg-foreground/10 transition-all disabled:opacity-30 disabled:cursor-not-allowed"
            aria-label="Clique mais tarde"
            title="Clique mais tarde"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <StemFader icon={Mic} label="Voz" value={vocalVol} onChange={changeVocal} />
        <StemFader icon={Music} label="Instrumental" value={instVol} onChange={changeInst} />
        <StemFader icon={Gauge} label="Metrônomo" value={metroVol} onChange={setMetroVol} />
      </div>

      {loadState === "error" && (
        <p className="text-[12px] text-amber-900">
          Não foi possível carregar o áudio para a mistura. Tente novamente.
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        <a
          href={instrumentalUrl}
          download={`harmonic-sem-voz.${downloadExt}`}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold bg-foreground/[0.06] text-foreground/90 hover:bg-foreground/10 transition-all"
        >
          <Download className="w-4 h-4" /> Sem voz
        </a>
        <a
          href={vocalsUrl}
          download={`harmonic-voz.${downloadExt}`}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold bg-foreground/[0.06] text-foreground/90 hover:bg-foreground/10 transition-all"
        >
          <Download className="w-4 h-4" /> Só a voz
        </a>
      </div>
    </div>
  );
}

function RecordingPanel({
  seconds,
  onStop,
  onCancel,
}: {
  seconds: number;
  onStop: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="glass-card rounded-3xl border border-primary/30 bg-primary/5 p-10 text-center flex flex-col items-center">
      <div className="relative mb-5">
        <span className="absolute inset-0 rounded-full bg-rose-500/30 animate-ping" />
        <div className="relative w-16 h-16 rounded-full bg-rose-500/20 border border-rose-400/40 flex items-center justify-center text-rose-300">
          <Mic className="w-8 h-8" />
        </div>
      </div>
      <p className="font-display text-xl font-bold text-foreground mb-1">Gravando…</p>
      <p className="text-sm text-muted-foreground mb-1">
        Cante o trecho da música com clareza.
      </p>
      <p className="font-mono text-2xl text-foreground tabular-nums mb-6">
        {formatClock(seconds)}{" "}
        <span className="text-sm text-muted-foreground/60">/ {formatClock(MAX_RECORD_SECONDS)}</span>
      </p>
      <div className="flex flex-wrap gap-3 justify-center">
        <button
          onClick={onStop}
          className="inline-flex items-center gap-2 px-6 py-3 rounded-2xl font-semibold btn-kordi"
        >
          <Square className="w-4 h-4" /> Parar e identificar
        </button>
        <button
          onClick={onCancel}
          className="inline-flex items-center gap-2 px-5 py-3 rounded-2xl font-medium text-foreground/70 border border-foreground/10 hover:bg-foreground/5 hover:text-foreground transition-all"
        >
          Cancelar
        </button>
      </div>
    </div>
  );
}

function SummaryCard({
  icon: Icon,
  label,
  value,
  hint,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  value: string;
  hint?: string;
}) {
  return (
    <div className="bg-foreground/[0.03] border border-foreground/10 rounded-2xl p-4">
      <div className="flex items-center gap-1.5 text-muted-foreground mb-1.5">
        <Icon className="w-3.5 h-3.5" />
        <span className="text-xs font-medium uppercase tracking-wide">{label}</span>
      </div>
      <p className="text-xl font-bold text-foreground leading-none">{value}</p>
      {hint && <p className="text-[11px] text-muted-foreground/70 mt-1.5 truncate">{hint}</p>}
    </div>
  );
}
