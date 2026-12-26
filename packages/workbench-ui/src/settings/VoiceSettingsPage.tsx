// Settings › Voice: Multi-Host offline STT (Sherpa-ONNX) with live mic testing,
// Relay-safe background model downloads, Edge Neural TTS, Qwen3-TTS CustomVoice, and smart System TTS.

import { HostRequestError } from "@ramulus/client";
import {
  EDGE_TTS_VOICES,
  hasKokoroPair,
  isLocalTtsActive,
  KOKORO_EN_TTS_MODEL_ID,
  KOKORO_SPEAKER_PRESETS,
  KOKORO_TTS_MODEL_ID,
  LOCAL_STT_MODELS,
  type LocalSttModelId,
  type LocalSttModelStatus,
  type LocalTtsModelId,
  type LocalTtsModelStatus,
  type LocalVoiceStatus,
  QWEN_TTS_MODEL_ID,
  QWEN_TTS_SPEAKERS,
  usesKokoroDefaults,
  VoiceConfig,
  type VoiceConfigUpdate,
  type VoiceDownloadMirror,
  type VoiceSttProvider,
  type VoiceTranscribeResult,
  type VoiceTtsProvider,
} from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { RangeSlider } from "../ui/RangeSlider.tsx";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { writeClipboardText } from "../workbench/actions.tsx";
import { useVoiceDictation } from "../workbench/use-voice-dictation.ts";
import { VoiceDictationBar } from "../workbench/VoiceDictationBar.tsx";
import {
  isNoveltySystemVoice,
  notifyVoiceConfigUpdated,
  speakEntryMarkdown,
  stopSpeechIfActive,
  useActiveSpeechState,
} from "../workbench/voice-player.ts";
import { notifyVoiceStatusUpdated } from "../workbench/voice-stt-router.ts";
import { HostPicker, hostSourceLabel, PageHead, Row, Seg, SetSection } from "./controls.tsx";
import type { SettingPageId } from "./registry.ts";
import { VoiceVocabulary } from "./VoiceVocabulary.tsx";

const LANGUAGE_OPTIONS = ["auto", "zh", "en", "ja", "ko", "es", "fr", "de"] as const;
const VOICE_PREVIEW_ID = "settings:voice-preview";

function formatLangSummary(languages: readonly string[]): string {
  if (languages.length <= 3) return languages.join(" · ");
  return `${languages.slice(0, 3).join(" · ")} +${languages.length - 3}`;
}

function formatMbProgress(downloadedBytes: number, totalBytes: number | null, fallbackMb: number): string {
  const totalMb = totalBytes && totalBytes > 0 ? totalBytes / (1024 * 1024) : fallbackMb;
  const doneMb = Math.min(totalMb, Math.max(0, downloadedBytes / (1024 * 1024)));
  return `${doneMb >= 100 ? Math.round(doneMb) : doneMb.toFixed(1)} / ${totalMb >= 100 ? Math.round(totalMb) : totalMb.toFixed(1)} MB`;
}

function formatModelSize(sizeMb: number, isQwen = false): string {
  if (isQwen) return "2.31 GB";
  return `${sizeMb} MB`;
}

function formatLatency(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

function isForbidden(err: unknown): boolean {
  return err instanceof HostRequestError && err.status === 403;
}

interface SystemVoiceOption {
  name: string;
  lang: string;
}

function readSpeechVoices(currentSelected?: string | null): SystemVoiceOption[] {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return [];
  try {
    const raw = window.speechSynthesis
      .getVoices()
      .filter((v) => Boolean(v?.name))
      .filter((v) => v.name === currentSelected || !isNoveltySystemVoice(v.name))
      .map((v) => ({ name: v.name, lang: v.lang || "" }));
    raw.sort((a, b) => {
      const aZhEn = /^(zh|en)/i.test(a.lang) ? 0 : 1;
      const bZhEn = /^(zh|en)/i.test(b.lang) ? 0 : 1;
      if (aZhEn !== bZhEn) return aZhEn - bZhEn;
      return a.lang.localeCompare(b.lang) || a.name.localeCompare(b.name);
    });
    return raw;
  } catch {
    return [];
  }
}

type VoiceModel = LocalSttModelStatus | LocalTtsModelStatus;

function withUpdatedModel<M extends VoiceModel>(models: M[], updated: M): M[] {
  return models.some((m) => m.id === updated.id)
    ? models.map((m) => (m.id === updated.id ? updated : m))
    : [...models, updated];
}

interface SttTestResult {
  text: string;
  language: string | null;
  durationMs: number | null;
  engine: string;
  modelId: string | null;
}

export function VoiceSettingsPage({
  hostKey: controlledHostKey,
  setHostKey: setControlledHostKey,
  onNavigate,
}: {
  hostKey?: string;
  setHostKey?: (key: string) => void;
  onNavigate?: (id: SettingPageId, key?: string) => void;
} = {}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const sources = useHostTree((s) => s.hostSources);
  const [localHostKey, setLocalHostKey] = useState(
    () => sources?.find((s) => s.local)?.key ?? sources?.[0]?.key ?? "local",
  );
  const hostKey = controlledHostKey ?? localHostKey;
  const setHostKey = setControlledHostKey ?? setLocalHostKey;
  const activeSource = sources?.find((s) => s.key === hostKey) ?? sources?.[0];
  const effectiveKey = activeSource?.key ?? "local";
  const targetClient = api.host.directory?.clientForHost?.(effectiveKey) ?? api.host.client;
  const available = typeof targetClient.getVoiceStatus === "function";

  const activeClient = useRef(targetClient);
  activeClient.current = targetClient;
  const isLocalHost = !activeSource || activeSource.local;
  const grantReadOnly = Boolean(
    activeSource &&
      !activeSource.local &&
      activeSource.capabilities &&
      !activeSource.capabilities.includes("operate") &&
      !activeSource.capabilities.includes("admin"),
  );
  const isInsecureOrigin = typeof window !== "undefined" && window.isSecureContext === false;

  const voiceCacheKey = `voiceStatus:${effectiveKey}`;
  const cachedVoice = api.host.resources?.peek<LocalVoiceStatus>(voiceCacheKey)?.data ?? null;

  const [status, setStatus] = useState<LocalVoiceStatus | null>(() => cachedVoice);
  const [loading, setLoading] = useState(() => cachedVoice === null);
  const [error, setError] = useState<unknown>(null);
  const [readOnly, setReadOnly] = useState(false);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [installingRuntime, setInstallingRuntime] = useState(false);
  // Pending requests and transport errors are local. Once accepted, the Host owns progress and completion.
  const [requests, setRequests] = useState<Map<VoiceModel["id"], "pending" | { error: string }>>(() => new Map());
  const isDownloading = (model: VoiceModel) => model.downloading || requests.get(model.id) === "pending";
  const downloadError = (model: VoiceModel) => {
    const request = requests.get(model.id);
    if (model.installed || model.downloading || request === "pending") return null;
    return request?.error ?? model.error;
  };
  const [deletingId, setDeletingId] = useState<LocalSttModelId | null>(null);
  const [deletingTtsId, setDeletingTtsId] = useState<LocalTtsModelId | null>(null);
  const [voices, setVoices] = useState<SystemVoiceOption[]>(() => readSpeechVoices());
  const [qwenStyleDraft, setQwenStyleDraft] = useState<string>(() => status?.config.ttsQwenStyle ?? "");
  const [sttTestResult, setSttTestResult] = useState<SttTestResult | null>(null);

  const sttAudioFileRef = useRef<HTMLInputElement>(null);
  const qwenStyleFocusedRef = useRef(false);
  const qwenStyleHostRef = useRef(effectiveKey);
  const trackedTasksRef = useRef<Map<string, { kind: "stt" | "tts" | "runtime"; label: string }>>(new Map());
  const serverQwenStyle = status?.config.ttsQwenStyle ?? "";

  useEffect(() => {
    if (qwenStyleHostRef.current !== effectiveKey) {
      qwenStyleHostRef.current = effectiveKey;
      qwenStyleFocusedRef.current = false;
      trackedTasksRef.current = new Map();
      setRequests(new Map());
      setSttTestResult(null);
    }
    if (!qwenStyleFocusedRef.current) setQwenStyleDraft(serverQwenStyle);
  }, [effectiveKey, serverQwenStyle]);

  const activeSpeech = useActiveSpeechState();
  const previewSpeaking = activeSpeech.id === VOICE_PREVIEW_ID;
  const previewLoading = previewSpeaking && activeSpeech.loading;

  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);
  const statusRef = useRef(status);
  statusRef.current = status;

  const sttTest = useVoiceDictation({
    targetKey: `voice-settings-test:${effectiveKey}`,
    hostKey: sources && sources.length > 0 ? effectiveKey : undefined,
    disabled: !available || readOnly,
    prewarm: false,
    onCommitText: (text, meta) => {
      const full = meta && "durationMs" in meta ? (meta as VoiceTranscribeResult) : null;
      setSttTestResult({
        text,
        language: full?.language ?? null,
        durationMs: full?.durationMs ?? null,
        engine: full?.engine ?? "os_dictation",
        modelId: full?.modelId ?? null,
      });
    },
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      stopSpeechIfActive(VOICE_PREVIEW_ID);
    };
  }, []);

  const currentSystemVoice = status?.config.ttsVoice ?? null;
  useEffect(() => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const refresh = () => setVoices(readSpeechVoices(currentSystemVoice));
    refresh();
    window.speechSynthesis.addEventListener?.("voiceschanged", refresh);
    return () => {
      window.speechSynthesis.removeEventListener?.("voiceschanged", refresh);
    };
  }, [currentSystemVoice]);

  const reconcileTrackedBackgroundTasks = useCallback(
    (next: LocalVoiceStatus) => {
      const tracked = trackedTasksRef.current;
      if (tracked.size === 0) return;

      for (const [key, task] of [...tracked.entries()]) {
        if (task.kind === "runtime") {
          if (!next.sherpaRuntime.installing) {
            tracked.delete(key);
            setInstallingRuntime(false);
            if (next.sherpaRuntime.installed || next.sherpaAvailable) {
              api.overlays.toast(t("voice.runtimeInstallDone"), { kind: "ok" });
            } else if (next.sherpaRuntime.error) {
              api.overlays.toast(t("voice.runtimeInstallFailed", { message: next.sherpaRuntime.error }), {
                kind: "err",
              });
            }
          }
          continue;
        }

        if (task.kind === "stt") {
          const modelId = key.slice(4);
          const model = next.models.find((m) => m.id === modelId);
          if (model && !model.downloading) {
            tracked.delete(key);
            if (model.installed) {
              api.overlays.toast(t("voice.downloadDone", { name: task.label }), { kind: "ok" });
            } else if (model.error) {
              api.overlays.toast(t("voice.downloadFailed", { name: task.label, message: model.error }), {
                kind: "err",
              });
            }
          }
          continue;
        }

        if (task.kind === "tts") {
          const modelId = key.slice(4);
          const model = next.ttsModels.find((m) => m.id === modelId);
          if (model && !model.downloading) {
            tracked.delete(key);
            if (model.installed) {
              api.overlays.toast(t("voice.downloadDone", { name: task.label }), { kind: "ok" });
            } else if (model.error) {
              api.overlays.toast(t("voice.downloadFailed", { name: task.label, message: model.error }), {
                kind: "err",
              });
            }
          }
        }
      }
    },
    [api.overlays, t],
  );

  const loadStatus = useCallback(
    async (silent = false) => {
      if (!targetClient.getVoiceStatus) {
        setLoading(false);
        return;
      }
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      if (!silent) {
        setLoading(true);
        setError(null);
        setReadOnly(false);
      }
      try {
        const next = await targetClient.getVoiceStatus(ctrl.signal);
        if (!mountedRef.current || ctrl.signal.aborted) return;
        api.host.resources?.prime(voiceCacheKey, next, { staleTimeMs: 15_000 });
        setStatus(next);
        notifyVoiceConfigUpdated(targetClient, next.config);
        notifyVoiceStatusUpdated(targetClient, next);
        reconcileTrackedBackgroundTasks(next);
        setError(null);
        setReadOnly(false);
      } catch (err) {
        if (!mountedRef.current || ctrl.signal.aborted) return;
        if (isForbidden(err)) {
          setReadOnly(true);
          setError(null);
        } else if (!silent || !statusRef.current) {
          setError(err);
        }
      } finally {
        if (abortRef.current === ctrl) {
          abortRef.current = null;
          if (mountedRef.current) setLoading(false);
        }
      }
    },
    [api.host.resources, reconcileTrackedBackgroundTasks, targetClient, voiceCacheKey],
  );

  useEffect(() => {
    const cached = api.host.resources?.peek<LocalVoiceStatus>(voiceCacheKey)?.data ?? null;
    setStatus(cached);
    setError(null);
    setReadOnly(false);
    void loadStatus(cached !== null);
  }, [api.host.resources, loadStatus, voiceCacheKey]);

  const anyBusy = Boolean(
    installingRuntime ||
      [...requests.values()].includes("pending") ||
      status?.sherpaRuntime.installing ||
      status?.models.some((m) => m.downloading) ||
      status?.ttsModels.some((m) => m.downloading),
  );
  useEffect(() => {
    if (!anyBusy || !targetClient.getVoiceStatus) return;
    const timer = window.setInterval(() => {
      if (!abortRef.current) void loadStatus(true);
    }, 1200);
    return () => window.clearInterval(timer);
  }, [anyBusy, loadStatus, targetClient]);

  const models = useMemo<LocalSttModelStatus[]>(() => {
    if (status?.models) return status.models;
    return LOCAL_STT_MODELS.map((spec) => {
      return {
        ...spec,
        installed: false,
        active: false,
        downloading: false,
        progressPercent: 0,
        downloadedBytes: 0,
        totalBytes: Math.round(spec.sizeMb * 1024 * 1024),
        localPath: null,
        error: null,
      };
    });
  }, [status?.models]);

  const ttsModels = useMemo(
    () => [...(status?.ttsModels ?? [])].sort((a, b) => Number(b.recommended) - Number(a.recommended)),
    [status?.ttsModels],
  );
  const recommendQwen = ttsModels.find((model) => model.recommended)?.id === QWEN_TTS_MODEL_ID;

  const config = status?.config ?? VoiceConfig.parse({});

  const canEdit = !readOnly && !grantReadOnly;

  const patchConfig = async (patch: VoiceConfigUpdate, key: string, activeModelName?: string) => {
    if (!targetClient.updateVoiceConfig || !canEdit) return false;
    setSavingKey(key);
    try {
      const updated = await targetClient.updateVoiceConfig(patch);
      if (targetClient !== activeClient.current || !mountedRef.current) return false;
      abortRef.current?.abort();
      notifyVoiceConfigUpdated(targetClient, updated);
      setStatus((prev) => {
        if (!prev) return prev;
        const next: LocalVoiceStatus = {
          ...prev,
          config: updated,
          models: prev.models.map((m) => ({
            ...m,
            active: m.installed && updated.activeModelId === m.id,
          })),
          ttsModels: prev.ttsModels.map((m) => ({
            ...m,
            active: m.installed && isLocalTtsActive(updated, m.id),
          })),
        };
        notifyVoiceStatusUpdated(targetClient, next);
        return next;
      });
      triggerHaptic(api.platform, api.ui, "selection");
      if (activeModelName) api.overlays.toast(t("voice.activeToast", { name: activeModelName }), { kind: "ok" });
      return true;
    } catch (err) {
      if (!mountedRef.current) return false;
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
      if (activeModelName) void loadStatus(true);
      return false;
    } finally {
      if (mountedRef.current) setSavingKey(null);
    }
  };

  const handleInstallRuntime = async () => {
    if (!targetClient.installVoiceRuntime || installingRuntime || !canEdit) return;
    setInstallingRuntime(true);
    try {
      const runtimeRes = await targetClient.installVoiceRuntime(config.mirror, undefined, { background: true });
      if (!mountedRef.current) return;
      if (runtimeRes.installing && !runtimeRes.installed) {
        trackedTasksRef.current.set("runtime", { kind: "runtime", label: "Sherpa-ONNX" });
        setStatus((prev) => (prev ? { ...prev, sherpaRuntime: runtimeRes } : prev));
        api.overlays.toast(t("voice.runtimeInstallStarted"), { kind: "info" });
        void loadStatus(true);
        return;
      }
      api.overlays.toast(t("voice.runtimeInstallDone"), { kind: "ok" });
      await loadStatus(true);
      if (mountedRef.current) setInstallingRuntime(false);
    } catch (err) {
      if (!mountedRef.current) return;
      api.overlays.toast(t("voice.runtimeInstallFailed", { message: formatUserError(err, t) }), { kind: "err" });
      setInstallingRuntime(false);
      void loadStatus(true);
    }
  };

  const handleDownload = async (model: VoiceModel) => {
    if (!canEdit || isDownloading(model) || model.installed) return;
    const stt = "engine" in model;
    const kind = stt ? "stt" : "tts";
    const label = stt ? t(`voice.model.${model.id}.name`) : t(`voice.ttsModel.${model.id}.name`);
    const tracked = trackedTasksRef.current;
    const isCurrent = () =>
      mountedRef.current && targetClient === activeClient.current && tracked === trackedTasksRef.current;
    try {
      const request = stt
        ? targetClient.downloadVoiceModel?.(model.id, config.mirror, undefined, { background: true })
        : targetClient.downloadTtsModel?.(model.id, config.mirror, undefined, { background: true });
      if (!request) return;
      setRequests((prev) => new Map(prev).set(model.id, "pending"));
      const updated = await request;
      if (!isCurrent()) return;
      setStatus((prev) => {
        if (!prev) return prev;
        const next =
          "engine" in updated
            ? { ...prev, models: withUpdatedModel(prev.models, updated) }
            : { ...prev, ttsModels: withUpdatedModel(prev.ttsModels, updated) };
        notifyVoiceStatusUpdated(targetClient, next);
        return next;
      });
      setRequests((prev) => {
        const next = new Map(prev);
        next.delete(model.id);
        return next;
      });
      if (updated.downloading && !updated.installed) {
        tracked.set(`${kind}:${model.id}`, { kind, label });
        api.overlays.toast(t("voice.downloadStarted", { name: label }), { kind: "info" });
      } else if (updated.installed) {
        api.overlays.toast(t("voice.downloadDone", { name: label }), { kind: "ok" });
      } else if (updated.error) {
        api.overlays.toast(t("voice.downloadFailed", { name: label, message: updated.error }), { kind: "err" });
      }
    } catch (err) {
      if (!isCurrent()) return;
      const reason = formatUserError(err, t);
      setRequests((prev) => new Map(prev).set(model.id, { error: reason }));
      api.overlays.toast(t("voice.downloadFailed", { name: label, message: reason }), { kind: "err" });
    }
    void loadStatus(true);
  };

  const handleSetActive = async (model: LocalSttModelStatus) => {
    const label = t(`voice.model.${model.id}.name`);
    await patchConfig({ activeModelId: model.id }, `active:${model.id}`, label);
  };

  const handleDelete = async (model: LocalSttModelStatus) => {
    if (!targetClient.deleteVoiceModel || deletingId || !canEdit) return;
    const label = t(`voice.model.${model.id}.name`);
    const ok = await api.overlays.confirm({
      title: t("voice.deleteTitle", { name: label }),
      body: t("voice.deleteBody", { size: model.sizeMb }),
      ok: t("voice.deleteBtn"),
      danger: true,
    });
    if (!ok) return;
    setDeletingId(model.id);
    try {
      await targetClient.deleteVoiceModel(model.id);
      if (!mountedRef.current) return;
      api.overlays.toast(t("voice.deletedToast", { name: label }), { kind: "ok" });
      await loadStatus(true);
    } catch (err) {
      if (!mountedRef.current) return;
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      if (mountedRef.current) setDeletingId(null);
    }
  };

  const handleSetActiveTts = async (model: LocalTtsModelStatus) => {
    const label = t(`voice.ttsModel.${model.id}.name`);
    await patchConfig(
      { ttsLocalModelId: model.id, ttsLocalSpeakerId: model.defaultSpeakerId },
      `activeTts:${model.id}`,
      label,
    );
  };

  const handleDeleteTts = async (model: LocalTtsModelStatus) => {
    if (!targetClient.deleteTtsModel || deletingTtsId || !canEdit) return;
    const label = t(`voice.ttsModel.${model.id}.name`);
    const ok = await api.overlays.confirm({
      title: t("voice.deleteTitle", { name: label }),
      body: t("voice.deleteBody", { size: model.sizeMb }),
      ok: t("voice.deleteBtn"),
      danger: true,
    });
    if (!ok) return;
    setDeletingTtsId(model.id);
    try {
      await targetClient.deleteTtsModel(model.id);
      if (!mountedRef.current) return;
      api.overlays.toast(t("voice.deletedToast", { name: label }), { kind: "ok" });
      await loadStatus(true);
    } catch (err) {
      if (!mountedRef.current) return;
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      if (mountedRef.current) setDeletingTtsId(null);
    }
  };

  const handleTestVoice = () => {
    void speakEntryMarkdown({
      entryId: VOICE_PREVIEW_ID,
      markdown: t("voice.ttsSample"),
      client: targetClient,
      configOverride: config,
      onUnsupported: () => {
        api.overlays.toast(t("voice.ttsUnsupported"), { kind: "info" });
      },
      onError: (err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }),
      onFallback: () => {
        api.overlays.toast(t("voice.ttsFallbackNotice"), { kind: "info" });
      },
    });
  };

  const sttModes: readonly {
    id: VoiceSttProvider;
    icon: "sparkles" | "mic" | "monitor";
    title: "voice.mode.auto" | "voice.mode.local_model" | "voice.mode.os_dictation";
    desc: "voice.mode.autoDesc" | "voice.mode.local_modelDesc" | "voice.mode.os_dictationDesc";
    recommended?: boolean;
  }[] = [
    { id: "auto", icon: "sparkles", title: "voice.mode.auto", desc: "voice.mode.autoDesc", recommended: true },
    { id: "local_model", icon: "mic", title: "voice.mode.local_model", desc: "voice.mode.local_modelDesc" },
    { id: "os_dictation", icon: "monitor", title: "voice.mode.os_dictation", desc: "voice.mode.os_dictationDesc" },
  ];

  const ttsProviders: readonly {
    id: VoiceTtsProvider;
    icon: "sparkles" | "volume" | "monitor";
    title: "voice.ttsProvider.edge_neural" | "voice.ttsProvider.local_neural" | "voice.ttsProvider.system";
    desc:
      | "voice.ttsProvider.edge_neuralDesc"
      | "voice.ttsProvider.local_neuralDesc"
      | "voice.ttsProvider.qwenDesc"
      | "voice.ttsProvider.systemDesc";
    recommended?: boolean;
  }[] = [
    {
      id: "edge_neural",
      icon: "sparkles",
      title: "voice.ttsProvider.edge_neural",
      desc: "voice.ttsProvider.edge_neuralDesc",
    },
    {
      id: "local_neural",
      icon: "volume",
      title: "voice.ttsProvider.local_neural",
      desc: recommendQwen ? "voice.ttsProvider.qwenDesc" : "voice.ttsProvider.local_neuralDesc",
      recommended: ttsModels.length > 0,
    },
    {
      id: "system",
      icon: "monitor",
      title: "voice.ttsProvider.system",
      desc: "voice.ttsProvider.systemDesc",
    },
  ];

  const visibleSttModes = sttModes.filter(
    (mode) => mode.id !== "os_dictation" || api.platform.kind !== "desktop" || config.sttProvider === "os_dictation",
  );
  const activeSttMode = visibleSttModes.find((m) => m.id === config.sttProvider) ?? visibleSttModes[0];

  const installedSttModels = models.filter((m) => m.installed);
  const installedSttCount = installedSttModels.length;
  const activeSttModel = installedSttModels.find((m) => m.id === config.activeModelId) ?? installedSttModels[0] ?? null;
  const recommendedSttModel = models.find((m) => m.recommended) ?? models[0] ?? null;
  const anySttDownloading = models.some(isDownloading);
  const recommendedSttDownloading = recommendedSttModel ? isDownloading(recommendedSttModel) : false;

  const installedTtsModels = ttsModels.filter((m) => m.installed);
  const installedTtsCount = installedTtsModels.length;
  const activeTtsModel =
    installedTtsModels.find((m) => m.id === config.ttsLocalModelId) ?? installedTtsModels[0] ?? null;
  const chinesePack = ttsModels.find((m) => m.id === KOKORO_TTS_MODEL_ID);
  const englishPack = ttsModels.find((m) => m.id === KOKORO_EN_TTS_MODEL_ID);
  const pairReady = hasKokoroPair(installedTtsModels);
  const autoPair = pairReady && usesKokoroDefaults(config);
  const recommendedTtsModel =
    (locale === "en" && englishPack?.recommended ? englishPack : undefined) ??
    ttsModels.find((m) => m.recommended) ??
    ttsModels[0] ??
    null;
  const anyTtsDownloading = ttsModels.some(isDownloading);
  const recommendedTtsDownloading = recommendedTtsModel ? isDownloading(recommendedTtsModel) : false;

  const effectiveLocalTtsModelId = activeTtsModel?.id ?? config.ttsLocalModelId;
  const hasLocalSpeakers =
    effectiveLocalTtsModelId === KOKORO_TTS_MODEL_ID || effectiveLocalTtsModelId === QWEN_TTS_MODEL_ID;
  const isQwenActive = config.ttsProvider === "local_neural" && effectiveLocalTtsModelId === QWEN_TTS_MODEL_ID;

  const sherpaRuntime = status?.sherpaRuntime;
  const runtimeInstalling = installingRuntime || Boolean(sherpaRuntime?.installing);
  const runtimeReady = Boolean(sherpaRuntime?.installed || status?.sherpaAvailable);
  const runtimePct = Math.max(0, Math.min(100, Math.round(sherpaRuntime?.progressPercent ?? 0)));
  const sttEngineReady = Boolean(
    activeSttModel && (activeSttModel.engine === "sherpa_onnx" ? runtimeReady : Boolean(status?.whisperCliAvailable)),
  );
  const sttReady = Boolean(activeSttModel && sttEngineReady);
  const hostDisplay = isLocalHost ? t("voice.hostLocalLabel") : hostSourceLabel(activeSource, "Host");

  const sttLive = sttTest.phase === "listening" || sttTest.phase === "transcribing" || sttTest.phase === "starting";
  const sttHeroTone = sttLive ? "live" : sttReady ? "ready" : anySttDownloading || runtimeInstalling ? "busy" : "setup";
  const sttHeroTitle = sttReady
    ? t("voice.sttReadyTitle")
    : installedSttCount === 0
      ? t("voice.sttNeedsModelTitle")
      : t("voice.sttNeedsEngineTitle");
  const sttHeroSub =
    sttReady && activeSttModel
      ? t("voice.sttReadySub", {
          model: t(`voice.model.${activeSttModel.id}.name`),
          host: hostDisplay,
        })
      : installedSttCount === 0
        ? t("voice.sttNeedsModelSub")
        : t("voice.sttNeedsEngineSub");

  // Resolve current TTS labels cleanly for both the Hero summary and Ramulus menu pickers
  const clampedRate = Number(Math.min(1.75, Math.max(0.75, config.ttsRate)).toFixed(2));
  const rateLabel = `${clampedRate.toFixed(2)}×`;

  const activeEdgeVoicePreset = EDGE_TTS_VOICES.find((v) => v.id === config.ttsEdgeVoice) ?? EDGE_TTS_VOICES[0];
  const activeEdgeVoiceLabel = activeEdgeVoicePreset
    ? t(`voice.edgeVoice.${activeEdgeVoicePreset.id}` as Parameters<typeof t>[0])
    : config.ttsEdgeVoice;

  const activeLocalSpeakerLabel = (() => {
    if (autoPair) return t("voice.kokoroLanguages");
    if (effectiveLocalTtsModelId === KOKORO_EN_TTS_MODEL_ID)
      return config.ttsLocalSpeakerId === englishPack?.defaultSpeakerId ? "af_heart" : `#${config.ttsLocalSpeakerId}`;
    if (effectiveLocalTtsModelId === QWEN_TTS_MODEL_ID) {
      const sp = QWEN_TTS_SPEAKERS[config.ttsLocalSpeakerId] ?? QWEN_TTS_SPEAKERS[0];
      return sp ? sp.replaceAll("_", " ") : "";
    }
    if (effectiveLocalTtsModelId === KOKORO_TTS_MODEL_ID) {
      const preset = KOKORO_SPEAKER_PRESETS.find((p) => p.sid === config.ttsLocalSpeakerId);
      return preset
        ? t(`voice.kokoroSpeaker.${preset.code}` as Parameters<typeof t>[0])
        : `#${config.ttsLocalSpeakerId}`;
    }
    return null;
  })();

  const activeSystemVoiceObj = config.ttsVoice ? voices.find((v) => v.name === config.ttsVoice) : null;
  const activeSystemVoiceLabel = activeSystemVoiceObj
    ? activeSystemVoiceObj.lang
      ? `${activeSystemVoiceObj.name} (${activeSystemVoiceObj.lang})`
      : activeSystemVoiceObj.name
    : config.ttsVoice || t("voice.ttsVoiceDefault");

  const activeTtsModelName = autoPair
    ? t("voice.kokoroAuto")
    : activeTtsModel
      ? t(`voice.ttsModel.${activeTtsModel.id}.name`)
      : null;
  const ttsLocalReady = Boolean(activeTtsModel);
  const ttsReady = config.ttsEnabled && (config.ttsProvider !== "local_neural" || ttsLocalReady);

  const ttsHeroTone = !config.ttsEnabled
    ? "muted"
    : previewSpeaking || previewLoading
      ? "live"
      : config.ttsProvider === "local_neural" && anyTtsDownloading
        ? "busy"
        : config.ttsProvider === "local_neural" && !ttsLocalReady
          ? "setup"
          : "ready";

  const ttsHeroTitle = !config.ttsEnabled
    ? t("voice.ttsDisabledTitle")
    : config.ttsProvider === "local_neural"
      ? (activeTtsModelName ?? t("voice.ttsNeedsModelTitle"))
      : config.ttsProvider === "edge_neural"
        ? t("voice.ttsProvider.edge_neural")
        : t("voice.ttsProvider.system");

  const ttsHeroSub = !config.ttsEnabled
    ? t("voice.ttsEnableSub")
    : config.ttsProvider === "local_neural" && !ttsLocalReady
      ? recommendedTtsModel
        ? `${t(`voice.ttsModel.${recommendedTtsModel.id}.name`)} · ${formatModelSize(recommendedTtsModel.sizeMb, recommendedTtsModel.kind === "qwen_mlx")}`
        : t("voice.ttsProvider.local_neuralDesc")
      : config.ttsProvider === "edge_neural"
        ? `${activeEdgeVoiceLabel} · ${rateLabel}`
        : config.ttsProvider === "local_neural"
          ? activeLocalSpeakerLabel
            ? `${activeLocalSpeakerLabel} · ${rateLabel}`
            : `${hostDisplay} · ${rateLabel}`
          : `${activeSystemVoiceLabel} · ${rateLabel}`;

  const openSttModelMenu = (anchor: HTMLElement) => {
    const items: MenuItem[] = installedSttModels.map((model) => ({
      label: t(`voice.model.${model.id}.name`),
      r: formatModelSize(model.sizeMb),
      icon: "mic",
      checked: model.id === activeSttModel?.id,
      run: () => void handleSetActive(model),
    }));
    api.overlays.menu(anchor, items, { align: "end", cls: "wide voice-picker-menu", toggle: true });
  };

  const openTtsModelMenu = (anchor: HTMLElement) => {
    const items: MenuItem[] = installedTtsModels.map((model) => ({
      label: t(`voice.ttsModel.${model.id}.name`),
      r: formatModelSize(model.sizeMb, model.kind === "qwen_mlx"),
      icon: "volume",
      checked: !autoPair && model.id === activeTtsModel?.id,
      run: () => void handleSetActiveTts(model),
    }));
    if (pairReady && chinesePack) {
      items.unshift(
        {
          label: t("voice.kokoroAuto"),
          icon: "sparkles",
          checked: autoPair,
          run: () =>
            void patchConfig(
              {
                ttsLocalModelId: chinesePack.id,
                ttsLocalSpeakerId: chinesePack.defaultSpeakerId,
                ttsKokoroAuto: true,
              },
              "activeTts:auto",
            ),
        },
        { sep: true },
      );
    }
    api.overlays.menu(anchor, items, { align: "end", cls: "wide voice-picker-menu", toggle: true });
  };

  const openEdgeVoiceMenu = (anchor: HTMLElement) => {
    const items: MenuItem[] = [];
    for (const v of EDGE_TTS_VOICES) {
      if (v.id !== "auto" && items.length === 1) items.push({ sep: true });
      items.push({
        label: t(`voice.edgeVoice.${v.id}` as Parameters<typeof t>[0]),
        ...(v.lang !== "auto" ? { r: v.lang } : {}),
        ...(v.id === "auto" ? { icon: "sparkles" as const } : {}),
        checked: config.ttsEdgeVoice === v.id,
        run: () => void patchConfig({ ttsEdgeVoice: v.id }, "ttsEdgeVoice"),
      });
    }
    api.overlays.menu(anchor, items, { align: "end", cls: "wide voice-picker-menu", toggle: true });
  };

  const openLocalSpeakerMenu = (anchor: HTMLElement) => {
    const items: MenuItem[] =
      effectiveLocalTtsModelId === QWEN_TTS_MODEL_ID
        ? QWEN_TTS_SPEAKERS.map((speaker, sid) => ({
            label: speaker.replaceAll("_", " "),
            checked: config.ttsLocalSpeakerId === sid,
            run: () => void patchConfig({ ttsLocalSpeakerId: sid }, "ttsLocalSpeakerId"),
          }))
        : KOKORO_SPEAKER_PRESETS.map((sp) => ({
            label: t(`voice.kokoroSpeaker.${sp.code}` as Parameters<typeof t>[0]),
            r: sp.lang,
            checked: config.ttsLocalSpeakerId === sp.sid,
            run: () => void patchConfig({ ttsLocalSpeakerId: sp.sid }, "ttsLocalSpeakerId"),
          }));
    api.overlays.menu(anchor, items, { align: "end", cls: "wide voice-picker-menu", toggle: true });
  };

  const openSystemVoiceMenu = (anchor: HTMLElement) => {
    const items: MenuItem[] = [
      {
        label: t("voice.ttsVoiceDefault"),
        icon: "sparkles",
        checked: !config.ttsVoice,
        run: () => void patchConfig({ ttsVoice: null }, "ttsVoice"),
      },
    ];
    if (voices.length > 0) {
      items.push({ sep: true });
      for (const v of voices) {
        items.push({
          label: v.name,
          ...(v.lang ? { r: v.lang } : {}),
          checked: config.ttsVoice === v.name,
          run: () => void patchConfig({ ttsVoice: v.name }, "ttsVoice"),
        });
      }
    }
    api.overlays.menu(anchor, items, { align: "end", cls: "wide voice-picker-menu", toggle: true });
  };

  return (
    <div className="voice-page">
      <PageHead
        title={t("voice.title")}
        lead={t("voice.lead")}
        actions={<HostPicker sources={sources} value={effectiveKey} onChange={setHostKey} />}
      />

      {!available ? (
        <div className="set-note">{t("voice.unavailable")}</div>
      ) : readOnly ? (
        <div className="set-note">{t("voice.readOnly")}</div>
      ) : loading && !status ? (
        <SurfacePending variant="lines" labelKey="voice.loading" />
      ) : error && !status ? (
        <div className="set-note err voice-error-row">
          <span>{t("voice.loadFailed", { message: formatUserError(error, t) })}</span>
          <button type="button" className="btn sm" onClick={() => void loadStatus(false)}>
            {t("common.retry")}
          </button>
        </div>
      ) : (
        <>
          {grantReadOnly ? <div className="set-note voice-scope-note">{t("voice.sttRemoteReadOnlyNote")}</div> : null}

          {/* ── 1. Speech-to-text (Input) ─────────────────────────────────────────── */}
          <SetSection
            setting="voice.sttSection"
            title={t("voice.sttSection")}
            actions={
              api.platform.systemPermissions && onNavigate ? (
                <button
                  type="button"
                  className="btn xs ghost voice-sec-link"
                  onClick={() => onNavigate("systemPermissions", "sysPerm.microphone")}
                >
                  <Icon name="lock" cls="xs" />
                  <span>{t("voice.micPermissionLink")}</span>
                </button>
              ) : undefined
            }
          >
            <div className={`voice-hero is-${sttHeroTone}`}>
              <input
                ref={sttAudioFileRef}
                type="file"
                accept="audio/*"
                hidden
                style={{ display: "none" }}
                tabIndex={-1}
                aria-hidden="true"
                onChange={(ev) => {
                  const file = ev.currentTarget.files?.[0];
                  ev.currentTarget.value = "";
                  if (file) sttTest.transcribeFile(file);
                }}
              />
              <div className="voice-hero-top">
                <div className={`voice-hero-icon is-${sttHeroTone}`} aria-hidden="true">
                  {sttHeroTone === "busy" ? <span className="spin" /> : <Icon name={sttReady ? "mic" : "download"} />}
                </div>
                <div className="voice-hero-copy">
                  <div className="voice-hero-title-row">
                    <strong>{sttHeroTitle}</strong>
                    {sttReady && sherpaRuntime?.version ? (
                      <span className="voice-meta-pill">
                        <span>Sherpa</span>
                        <span className="num">{`v${sherpaRuntime.version}`}</span>
                      </span>
                    ) : null}
                  </div>
                  <p className="voice-hero-sub">{sttHeroSub}</p>
                </div>
                <div className="voice-hero-acts">
                  {sttReady ? (
                    isInsecureOrigin ? (
                      <button
                        type="button"
                        className="btn sm primary"
                        disabled={sttTest.phase === "transcribing"}
                        onClick={() => sttAudioFileRef.current?.click()}
                      >
                        <Icon name="clip" cls="xs" />
                        <span>{t("chat.dictateUploadAudio")}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={`btn sm${sttTest.phase === "listening" ? " danger" : " primary"}`}
                        disabled={sttTest.phase === "transcribing"}
                        aria-pressed={sttTest.phase === "listening"}
                        onClick={sttTest.toggle}
                      >
                        {sttTest.phase === "transcribing" || sttTest.phase === "starting" ? (
                          <span className="spin" />
                        ) : (
                          <Icon name={sttTest.phase === "listening" ? "stop" : "mic"} cls="xs" />
                        )}
                        <span>
                          {sttTest.phase === "listening"
                            ? t("voice.sttTestStopBtn")
                            : sttTest.phase === "transcribing"
                              ? t("chat.dictateTranscribing")
                              : t("voice.sttTestBtn")}
                        </span>
                      </button>
                    )
                  ) : installedSttCount === 0 && recommendedSttModel && canEdit ? (
                    <button
                      type="button"
                      className="btn sm primary"
                      disabled={recommendedSttDownloading || runtimeInstalling}
                      onClick={() => void handleDownload(recommendedSttModel)}
                    >
                      {recommendedSttDownloading ? <span className="spin" /> : <Icon name="download" cls="xs" />}
                      <span>{recommendedSttDownloading ? t("voice.downloadingBtn") : t("voice.sttQuickDownload")}</span>
                    </button>
                  ) : !runtimeReady && canEdit && targetClient.installVoiceRuntime ? (
                    <button
                      type="button"
                      className="btn sm primary"
                      disabled={runtimeInstalling}
                      onClick={() => void handleInstallRuntime()}
                    >
                      {runtimeInstalling ? <span className="spin" /> : <Icon name="download" cls="xs" />}
                      <span>{t("voice.runtimeInstallBtn")}</span>
                    </button>
                  ) : null}
                </div>
              </div>

              {isInsecureOrigin ? <div className="voice-stt-inline-note">{t("voice.sttInsecureNote")}</div> : null}

              <VoiceDictationBar voice={sttTest} hideSettingsAction />

              {sttTestResult ? (
                <section className="voice-stt-preview" aria-label={t("voice.sttTestResultLabel")}>
                  <div className="voice-stt-preview-head">
                    <span className="voice-stt-preview-label">{t("voice.sttTestResultLabel")}</span>
                    <div className="voice-stt-preview-tags">
                      {sttTestResult.language ? <span className="tag mono">{sttTestResult.language}</span> : null}
                      {sttTestResult.durationMs !== null ? (
                        <span className="tag num">{formatLatency(sttTestResult.durationMs)}</span>
                      ) : null}
                      <button type="button" className="btn xs ghost" onClick={() => setSttTestResult(null)}>
                        {t("voice.sttTestClear")}
                      </button>
                    </div>
                  </div>
                  <p className="voice-stt-preview-text">{sttTestResult.text}</p>
                </section>
              ) : null}
            </div>

            <Row title={t("voice.sttMode")} sub={activeSttMode ? t(activeSttMode.desc) : undefined}>
              <Seg<VoiceSttProvider>
                label={t("voice.sttMode")}
                value={config.sttProvider}
                disabled={!canEdit || savingKey === "sttProvider"}
                options={visibleSttModes.map((mode) => [mode.id, t(mode.title)] as const)}
                onChange={(id) => void patchConfig({ sttProvider: id }, "sttProvider")}
              />
            </Row>

            {installedSttModels.length >= 2 && activeSttModel ? (
              <Row title={t("voice.activeModel")} sub={formatLangSummary(activeSttModel.languages)}>
                <button
                  type="button"
                  className="voice-picker-btn"
                  aria-haspopup="menu"
                  aria-label={`${t("voice.activeModel")}: ${t(`voice.model.${activeSttModel.id}.name`)}`}
                  disabled={!canEdit || Boolean(savingKey?.startsWith("active:"))}
                  onClick={(e) => openSttModelMenu(e.currentTarget)}
                >
                  <Icon name="mic" cls="xs voice-picker-ic" />
                  <span className="voice-picker-label ell">{t(`voice.model.${activeSttModel.id}.name`)}</span>
                  <Icon name="down" cls="xs voice-picker-chev" />
                </button>
              </Row>
            ) : null}

            <div className="set-row voice-stack-row" data-setting="voice.language" tabIndex={-1}>
              <div className="voice-stack-head">
                <div className="rt">
                  <b>{t("voice.language")}</b>
                  <span className="set-sub">{t("voice.languageSub")}</span>
                </div>
              </div>
              <fieldset className="voice-lang-grid" aria-label={t("voice.language")}>
                {LANGUAGE_OPTIONS.map((lang) => {
                  const selected = config.language === lang;
                  const label = t(`voice.lang.${lang}`);
                  return (
                    <button
                      key={lang}
                      type="button"
                      className={`voice-lang-pill${selected ? " is-active" : ""}`}
                      aria-pressed={selected}
                      disabled={!canEdit || savingKey === "language"}
                      title={label}
                      onClick={() => void patchConfig({ language: lang }, "language")}
                    >
                      {selected ? <Icon name="check" cls="xs voice-lang-chk" /> : null}
                      <span className="ell">{label}</span>
                    </button>
                  );
                })}
              </fieldset>
            </div>

            {status?.livePreviewReady ? (
              <Row title={t("voice.livePreview")} sub={t("voice.livePreviewSub")}>
                <button
                  type="button"
                  className="switch"
                  role="switch"
                  aria-label={t("voice.livePreview")}
                  aria-checked={config.livePreview !== false}
                  disabled={!canEdit || !!savingKey}
                  onClick={() => void patchConfig({ livePreview: config.livePreview === false }, "livePreview")}
                />
              </Row>
            ) : null}
            {config.terms ? (
              <VoiceVocabulary
                key={effectiveKey}
                terms={config.terms}
                browserOnly={config.sttProvider === "os_dictation"}
                disabled={!canEdit || !!savingKey}
                extended={status?.extendedVocabulary === true}
                save={(terms) => patchConfig({ terms }, "terms")}
              />
            ) : null}
            <div className="voice-disc-anchor" data-setting="voice.modelsSection" tabIndex={-1}>
              <Disclosure
                variant="section"
                className="set-disc-in-group"
                open={
                  installedSttCount === 0 || !runtimeReady || anySttDownloading || runtimeInstalling ? true : undefined
                }
                summary={t("voice.modelsSection")}
                trailing={<span className="tag num">{`${installedSttCount}/${models.length}`}</span>}
              >
                <div className="voice-models-list">
                  {models.map((model) => {
                    const isBusyDownloading = isDownloading(model);
                    const modelError = downloadError(model);
                    const isDeleting = deletingId === model.id;
                    const pct = Math.max(0, Math.min(100, Math.round(model.progressPercent)));
                    return (
                      <article
                        key={model.id}
                        className={`voice-model-card${model.active ? " is-active" : ""}`}
                        data-voice-model={model.id}
                      >
                        <div className="voice-model-main">
                          <div className="voice-model-title-row">
                            <strong>{t(`voice.model.${model.id}.name`)}</strong>
                            {model.active ? (
                              <span className="tag ok">
                                <Icon name="check" cls="xs" />
                                {t("voice.status.active")}
                              </span>
                            ) : isBusyDownloading ? (
                              <span className="tag run num">{t("voice.status.downloading", { pct })}</span>
                            ) : null}
                            {model.recommended ? <span className="tag">{t("voice.recommended")}</span> : null}
                          </div>
                          <p className="voice-model-desc">{t(`voice.model.${model.id}.desc`)}</p>
                          <div className="voice-model-specs">
                            <span className="num">{formatModelSize(model.sizeMb)}</span>
                            <span className="voice-spec-sep" aria-hidden="true">
                              ·
                            </span>
                            {isBusyDownloading ? (
                              <span className="num">
                                {formatMbProgress(model.downloadedBytes, model.totalBytes, model.sizeMb)}
                              </span>
                            ) : (
                              <>
                                <span className="mono">{formatLangSummary(model.languages)}</span>
                                {!model.active ? (
                                  <>
                                    <span className="voice-spec-sep" aria-hidden="true">
                                      ·
                                    </span>
                                    <span>
                                      {model.installed ? t("voice.status.installed") : t("voice.status.notInstalled")}
                                    </span>
                                  </>
                                ) : null}
                              </>
                            )}
                          </div>
                          {isBusyDownloading ? (
                            <div
                              className="voice-progress"
                              role="progressbar"
                              aria-valuenow={pct}
                              aria-valuemin={0}
                              aria-valuemax={100}
                            >
                              <span className="voice-progress-fill" style={{ width: `${pct}%` }} />
                            </div>
                          ) : null}
                          {modelError ? <div className="set-note err voice-model-err">{modelError}</div> : null}
                        </div>

                        <div className="voice-model-acts">
                          {!model.installed ? (
                            <button
                              type="button"
                              className="btn sm"
                              disabled={!canEdit || isBusyDownloading}
                              onClick={() => void handleDownload(model)}
                            >
                              {isBusyDownloading ? <span className="spin" /> : <Icon name="download" cls="xs" />}
                              <span>{isBusyDownloading ? t("voice.downloadingBtn") : t("voice.downloadBtn")}</span>
                            </button>
                          ) : (
                            <>
                              {!model.active ? (
                                <button
                                  type="button"
                                  className="btn sm"
                                  disabled={!canEdit || savingKey === `active:${model.id}`}
                                  onClick={() => void handleSetActive(model)}
                                >
                                  <Icon name="check" cls="xs" />
                                  <span>{t("voice.setActiveBtn")}</span>
                                </button>
                              ) : null}
                              <button
                                type="button"
                                className="btn sm danger ghost"
                                disabled={!canEdit || isDeleting || anySttDownloading}
                                onClick={() => void handleDelete(model)}
                              >
                                <Icon name="trash" cls="xs" />
                                <span>{t("voice.deleteBtn")}</span>
                              </button>
                            </>
                          )}
                        </div>
                      </article>
                    );
                  })}
                </div>
              </Disclosure>
            </div>
          </SetSection>

          {/* ── 2. Read-aloud (Output / TTS) ──────────────────────────────────────── */}
          <SetSection
            setting="voice.ttsSection"
            title={t("voice.ttsSection")}
            actions={
              <div className="voice-sec-toggle" data-setting="voice.ttsEnable" tabIndex={-1}>
                <span className="voice-sec-toggle-label">{t("voice.ttsEnable")}</span>
                <button
                  type="button"
                  className="switch"
                  role="switch"
                  aria-checked={config.ttsEnabled}
                  aria-label={t("voice.ttsEnable")}
                  disabled={!canEdit || savingKey === "ttsEnabled"}
                  onClick={() => void patchConfig({ ttsEnabled: !config.ttsEnabled }, "ttsEnabled")}
                />
              </div>
            }
          >
            <div className={`voice-hero is-${ttsHeroTone}${!config.ttsEnabled ? " is-solo" : ""}`}>
              <div className="voice-hero-top">
                <div className={`voice-hero-icon is-${ttsHeroTone}`} aria-hidden="true">
                  {ttsHeroTone === "busy" ? (
                    <span className="spin" />
                  ) : (
                    <Icon name={!config.ttsEnabled ? "mute" : ttsReady ? "volume" : "download"} />
                  )}
                </div>
                <div className="voice-hero-copy">
                  <div className="voice-hero-title-row">
                    <strong>{ttsHeroTitle}</strong>
                    {config.ttsEnabled && config.ttsProvider === "local_neural" && activeTtsModel ? (
                      <span className="voice-meta-pill">{t("voice.ttsProvider.local_neural")}</span>
                    ) : null}
                  </div>
                  <p className="voice-hero-sub">{ttsHeroSub}</p>
                </div>
                {config.ttsEnabled ? (
                  <div className="voice-hero-acts">
                    {ttsReady ? (
                      <button
                        type="button"
                        className={`btn sm${previewSpeaking ? " danger" : " primary"}`}
                        aria-busy={previewLoading || undefined}
                        onClick={handleTestVoice}
                      >
                        {previewLoading ? (
                          <span className="spin" />
                        ) : (
                          <Icon name={previewSpeaking ? "stop" : "volume"} cls="xs" />
                        )}
                        <span>
                          {previewLoading
                            ? t("voice.ttsLoading")
                            : previewSpeaking
                              ? t("voice.ttsStopBtn")
                              : t("voice.ttsTestBtn")}
                        </span>
                      </button>
                    ) : recommendedTtsModel && canEdit ? (
                      <button
                        type="button"
                        className="btn sm primary"
                        disabled={recommendedTtsDownloading}
                        onClick={() => void handleDownload(recommendedTtsModel)}
                      >
                        {recommendedTtsDownloading ? <span className="spin" /> : <Icon name="download" cls="xs" />}
                        <span>
                          {recommendedTtsDownloading ? t("voice.downloadingBtn") : t("voice.ttsQuickDownload")}
                        </span>
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>

            {config.ttsEnabled ? (
              <>
                <div className="set-row voice-stack-row" data-setting="voice.ttsProvider" tabIndex={-1}>
                  <div className="voice-stack-head">
                    <div className="rt">
                      <b>{t("voice.ttsEngine")}</b>
                    </div>
                  </div>

                  <fieldset className="voice-engine-grid" aria-label={t("voice.ttsEngine")}>
                    {ttsProviders.map((prov) => {
                      const selected = config.ttsProvider === prov.id;
                      const isLocalCard = prov.id === "local_neural";
                      const cardDesc = isLocalCard && activeTtsModelName ? activeTtsModelName : t(prov.desc);
                      return (
                        <button
                          key={prov.id}
                          type="button"
                          className={`voice-engine-card${selected ? " is-active" : ""}`}
                          aria-pressed={selected}
                          disabled={!canEdit || savingKey === "ttsProvider"}
                          onClick={() => void patchConfig({ ttsProvider: prov.id }, "ttsProvider")}
                        >
                          <span className="voice-engine-card-top">
                            <span className="voice-engine-ic" aria-hidden="true">
                              <Icon name={prov.icon} cls="xs" />
                            </span>
                            {isLocalCard && ttsModels.length > 0 && installedTtsCount > 0 ? (
                              <span className="voice-engine-badge num">{`${installedTtsCount}/${ttsModels.length}`}</span>
                            ) : prov.recommended ? (
                              <span className="voice-engine-badge is-rec">{t("voice.recommended")}</span>
                            ) : null}
                            <span className="voice-engine-dot" aria-hidden="true">
                              {selected ? <Icon name="check" cls="xs" /> : null}
                            </span>
                          </span>
                          <span className="voice-engine-body">
                            <span className="voice-engine-title">{t(prov.title)}</span>
                            <span className="voice-engine-desc">{cardDesc}</span>
                          </span>
                        </button>
                      );
                    })}
                  </fieldset>
                </div>

                {config.ttsProvider === "local_neural" && installedTtsModels.length >= 2 && activeTtsModel ? (
                  <Row
                    title={t("voice.activeModel")}
                    sub={
                      autoPair
                        ? t("voice.kokoroLanguages")
                        : `${formatModelSize(activeTtsModel.sizeMb, activeTtsModel.kind === "qwen_mlx")} · ${formatLangSummary(activeTtsModel.languages)}`
                    }
                  >
                    <button
                      type="button"
                      className="voice-picker-btn"
                      aria-haspopup="menu"
                      aria-label={`${t("voice.activeModel")}: ${activeTtsModelName}`}
                      disabled={!canEdit || Boolean(savingKey?.startsWith("activeTts:"))}
                      onClick={(e) => openTtsModelMenu(e.currentTarget)}
                    >
                      <Icon name="sparkles" cls="xs voice-picker-ic" />
                      <span className="voice-picker-label ell">{activeTtsModelName}</span>
                      <Icon name="down" cls="xs voice-picker-chev" />
                    </button>
                  </Row>
                ) : null}

                {config.ttsProvider === "edge_neural" ? (
                  <Row setting="voice.ttsEdgeVoice" title={t("voice.ttsEdgeVoice")} sub={t("voice.ttsEdgeVoiceSub")}>
                    <button
                      type="button"
                      className="voice-picker-btn"
                      aria-haspopup="menu"
                      aria-label={`${t("voice.ttsEdgeVoice")}: ${activeEdgeVoiceLabel}`}
                      disabled={!canEdit}
                      onClick={(e) => openEdgeVoiceMenu(e.currentTarget)}
                    >
                      <Icon name="volume" cls="xs voice-picker-ic" />
                      <span className="voice-picker-label ell">{activeEdgeVoiceLabel}</span>
                      <Icon name="down" cls="xs voice-picker-chev" />
                    </button>
                  </Row>
                ) : null}

                {config.ttsProvider === "system" ? (
                  <Row setting="voice.ttsVoice" title={t("voice.ttsVoice")} sub={t("voice.ttsVoiceSub")}>
                    <button
                      type="button"
                      className="voice-picker-btn"
                      aria-haspopup="menu"
                      aria-label={`${t("voice.ttsVoice")}: ${activeSystemVoiceLabel}`}
                      disabled={!canEdit}
                      onClick={(e) => openSystemVoiceMenu(e.currentTarget)}
                    >
                      <Icon name="monitor" cls="xs voice-picker-ic" />
                      <span className="voice-picker-label ell">{activeSystemVoiceLabel}</span>
                      <Icon name="down" cls="xs voice-picker-chev" />
                    </button>
                  </Row>
                ) : null}

                {config.ttsProvider === "local_neural" &&
                ttsLocalReady &&
                !autoPair &&
                hasLocalSpeakers &&
                activeLocalSpeakerLabel ? (
                  <Row
                    setting="voice.ttsLocalSpeaker"
                    title={t("voice.ttsLocalSpeaker")}
                    sub={activeTtsModelName ?? t("voice.ttsLocalSpeakerSub")}
                  >
                    <button
                      type="button"
                      className="voice-picker-btn"
                      aria-haspopup="menu"
                      aria-label={`${t("voice.ttsLocalSpeaker")}: ${activeLocalSpeakerLabel}`}
                      disabled={!canEdit}
                      onClick={(e) => openLocalSpeakerMenu(e.currentTarget)}
                    >
                      <Icon name="volume" cls="xs voice-picker-ic" />
                      <span className="voice-picker-label ell">{activeLocalSpeakerLabel}</span>
                      <Icon name="down" cls="xs voice-picker-chev" />
                    </button>
                  </Row>
                ) : null}

                <Row setting="voice.ttsRate" title={t("voice.ttsRate")} sub={t("voice.ttsRateSub")}>
                  <div className="voice-rate-ctl">
                    <RangeSlider
                      label={t("voice.ttsRate")}
                      value={clampedRate}
                      min={0.75}
                      max={1.75}
                      step={0.05}
                      defaultValue={1.0}
                      disabled={!canEdit}
                      formatValue={(v) => `${v.toFixed(2)}×`}
                      onChange={(ttsRate) => void patchConfig({ ttsRate: Number(ttsRate.toFixed(2)) }, "ttsRate")}
                    />
                    {clampedRate !== 1.0 && canEdit ? (
                      <button
                        type="button"
                        className="ibtn xs voice-rate-reset"
                        aria-label={t("model.resetShort")}
                        data-tip={t("model.resetShort")}
                        onClick={() => void patchConfig({ ttsRate: 1.0 }, "ttsRate")}
                      >
                        <Icon name="reset" cls="xs" />
                      </button>
                    ) : null}
                  </div>
                </Row>

                {isQwenActive && ttsLocalReady ? (
                  <>
                    <div className="set-row voice-stack-row" data-setting="voice.qwenStyle" tabIndex={-1}>
                      <div className="voice-stack-head">
                        <div className="rt">
                          <b>{t("voice.qwenStyle")}</b>
                          <span className="set-sub">{t("voice.qwenStyleSub")}</span>
                        </div>
                      </div>
                      <input
                        key={effectiveKey}
                        className="input voice-style-input"
                        aria-label={t("voice.qwenStyle")}
                        maxLength={300}
                        disabled={!canEdit || savingKey === "ttsQwenStyle"}
                        value={qwenStyleDraft}
                        placeholder={t("voice.qwenStyleExample")}
                        onFocus={() => {
                          qwenStyleFocusedRef.current = true;
                        }}
                        onChange={(event) => setQwenStyleDraft(event.currentTarget.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur();
                        }}
                        onBlur={(event) => {
                          qwenStyleFocusedRef.current = false;
                          const style = event.currentTarget.value.trim();
                          setQwenStyleDraft(style);
                          if (style !== (config.ttsQwenStyle ?? ""))
                            void patchConfig({ ttsQwenStyle: style }, "ttsQwenStyle");
                        }}
                      />
                    </div>
                    <Row setting="voice.qwenKeepWarm" title={t("voice.qwenKeepWarm")} sub={t("voice.qwenKeepWarmSub")}>
                      <button
                        type="button"
                        className="switch"
                        role="switch"
                        aria-label={t("voice.qwenKeepWarm")}
                        aria-checked={config.ttsQwenKeepWarm === true}
                        disabled={!canEdit || savingKey === "ttsQwenKeepWarm"}
                        onClick={() =>
                          void patchConfig({ ttsQwenKeepWarm: !config.ttsQwenKeepWarm }, "ttsQwenKeepWarm")
                        }
                      />
                    </Row>
                  </>
                ) : null}

                {config.ttsProvider === "local_neural" ? (
                  <Disclosure
                    variant="section"
                    className="set-disc-in-group"
                    open={
                      installedTtsCount === 0 ||
                      anyTtsDownloading ||
                      (usesKokoroDefaults(config) && !pairReady && !!englishPack)
                        ? true
                        : undefined
                    }
                    summary={t("voice.ttsLocalModels")}
                    trailing={<span className="tag num">{`${installedTtsCount}/${ttsModels.length}`}</span>}
                  >
                    <div className="voice-models-list">
                      {ttsModels.map((model) => {
                        const isBusyDownloading = isDownloading(model);
                        const modelError = downloadError(model);
                        const isDeleting = deletingTtsId === model.id;
                        const pct = Math.max(0, Math.min(100, Math.round(model.progressPercent)));
                        return (
                          <article
                            key={model.id}
                            className={`voice-model-card${model.active ? " is-active" : ""}`}
                            data-voice-tts-model={model.id}
                          >
                            <div className="voice-model-main">
                              <div className="voice-model-title-row">
                                <strong>{t(`voice.ttsModel.${model.id}.name`)}</strong>
                                {model.active ? (
                                  <span className="tag ok">
                                    <Icon name="check" cls="xs" />
                                    {t("voice.status.active")}
                                  </span>
                                ) : isBusyDownloading ? (
                                  <span className="tag run num">
                                    {model.kind === "qwen_mlx" && pct === 0
                                      ? t("voice.qwenPreparing")
                                      : t("voice.status.downloading", { pct })}
                                  </span>
                                ) : null}
                                {model.recommended ? <span className="tag">{t("voice.recommended")}</span> : null}
                              </div>
                              <p className="voice-model-desc">{t(`voice.ttsModel.${model.id}.desc`)}</p>
                              <div className="voice-model-specs">
                                <span className="num">{formatModelSize(model.sizeMb, model.kind === "qwen_mlx")}</span>
                                <span className="voice-spec-sep" aria-hidden="true">
                                  ·
                                </span>
                                <span className="mono">{formatLangSummary(model.languages)}</span>
                                {!model.active && !isBusyDownloading ? (
                                  <>
                                    <span className="voice-spec-sep" aria-hidden="true">
                                      ·
                                    </span>
                                    <span>
                                      {model.installed ? t("voice.status.installed") : t("voice.status.notInstalled")}
                                    </span>
                                  </>
                                ) : null}
                              </div>
                              {isBusyDownloading ? (
                                <div
                                  className="voice-progress"
                                  role="progressbar"
                                  aria-valuenow={pct}
                                  aria-valuemin={0}
                                  aria-valuemax={100}
                                >
                                  <span className="voice-progress-fill" style={{ width: `${pct}%` }} />
                                </div>
                              ) : null}
                              {modelError ? <div className="set-note err voice-model-err">{modelError}</div> : null}
                            </div>

                            <div className="voice-model-acts">
                              {!model.installed ? (
                                <button
                                  type="button"
                                  className="btn sm"
                                  disabled={!canEdit || isBusyDownloading}
                                  onClick={() => void handleDownload(model)}
                                >
                                  {isBusyDownloading ? <span className="spin" /> : <Icon name="download" cls="xs" />}
                                  <span>{isBusyDownloading ? t("voice.downloadingBtn") : t("voice.downloadBtn")}</span>
                                </button>
                              ) : (
                                <>
                                  {!model.active ? (
                                    <button
                                      type="button"
                                      className="btn sm"
                                      disabled={!canEdit || savingKey === `activeTts:${model.id}`}
                                      onClick={() => void handleSetActiveTts(model)}
                                    >
                                      <Icon name="check" cls="xs" />
                                      <span>{t("voice.setActiveBtn")}</span>
                                    </button>
                                  ) : null}
                                  <button
                                    type="button"
                                    className="btn sm danger ghost"
                                    disabled={!canEdit || isDeleting || anyTtsDownloading}
                                    onClick={() => void handleDeleteTts(model)}
                                  >
                                    <Icon name="trash" cls="xs" />
                                    <span>{t("voice.deleteBtn")}</span>
                                  </button>
                                </>
                              )}
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  </Disclosure>
                ) : null}
              </>
            ) : null}
          </SetSection>

          {/* ── 3. Shared Host Engine & Downloads ─────────────────────────────────── */}
          <SetSection setting="voice.runtimeSection" title={t("voice.runtimeSection")}>
            <Row setting="voice.mirror" title={t("voice.mirror")} sub={t("voice.mirrorSub")}>
              <Seg<VoiceDownloadMirror>
                label={t("voice.mirror")}
                value={config.mirror}
                disabled={!canEdit || savingKey === "mirror"}
                options={[
                  ["official", t("voice.mirror.official")],
                  ["cn_mirror", t("voice.mirror.cn_mirror")],
                ]}
                onChange={(preset) => void patchConfig({ mirror: preset }, "mirror")}
              />
            </Row>

            <div className="voice-runtime-strip">
              <div className="voice-runtime-left">
                <span
                  className={`tag ${runtimeReady ? "ok" : runtimeInstalling ? "run" : "att"}`}
                  title={sherpaRuntime?.asrPath ?? undefined}
                >
                  {runtimeInstalling ? (
                    <span className="spin" />
                  ) : (
                    <Icon name={runtimeReady ? "check" : "info"} cls="xs" />
                  )}
                  {runtimeInstalling ? (
                    <span>{t("voice.runtimeInstalling", { pct: runtimePct })}</span>
                  ) : runtimeReady ? (
                    <>
                      <span>{t("voice.runtimeReady")}</span>
                      {sherpaRuntime?.version ? <span className="num">{`· v${sherpaRuntime.version}`}</span> : null}
                    </>
                  ) : (
                    <span>{t("voice.runtimeMissing")}</span>
                  )}
                </span>
                {!runtimeReady && targetClient.installVoiceRuntime ? (
                  <button
                    type="button"
                    className="btn xs"
                    disabled={runtimeInstalling || !canEdit}
                    onClick={() => void handleInstallRuntime()}
                  >
                    <Icon name="download" cls="xs" />
                    <span>{t("voice.runtimeInstallBtn")}</span>
                  </button>
                ) : null}
              </div>
              {status?.modelsDir ? (
                <button
                  type="button"
                  className="voice-dir-btn"
                  title={status.modelsDir}
                  onClick={() => {
                    void writeClipboardText(status.modelsDir).then((ok) => {
                      if (ok) api.overlays.toast(t("set.copied"), { kind: "ok" });
                    });
                  }}
                >
                  <span className="mono ell">{t("voice.modelsDir", { dir: status.modelsDir })}</span>
                  <Icon name="copy" cls="xs" />
                </button>
              ) : null}
            </div>
            {sherpaRuntime?.error ? (
              <div className="voice-runtime-err">
                <div className="set-note err">{sherpaRuntime.error}</div>
              </div>
            ) : null}
          </SetSection>
        </>
      )}
    </div>
  );
}
