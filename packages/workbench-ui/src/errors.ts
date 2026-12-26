// Centralized human-friendly error classification & localization for Workbench UI.
// Strips raw transport/IPC/Zod/UUID jargon while preserving clear domain messages from Host.
import {
  CommandOutcomeUnknownError,
  HostEventDecodeError,
  HostProtocolDecodeError,
  HostRequestError,
} from "@ramulus/client";
import { inferManagedRuntimeForCommand, type MissingRuntimeHint } from "@ramulus/core";
import { type MessageKey, type MessageValues, resolveLocalePreference, translateLoaded } from "@ramulus/i18n/runtime";
import type { T } from "./i18n.tsx";

type UserErrorKind =
  | "local_host_unavailable"
  | "host_disconnected"
  | "network"
  | "timeout"
  | "outcome_unknown"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "host_resource_missing"
  | "conflict"
  | "payload_too_large"
  | "rate_limited"
  | "relay_unavailable"
  | "relay_identity"
  | "invalid_input"
  | "protocol_mismatch"
  | "missing_runtime"
  | "host_service"
  | "server"
  | "domain";

export interface FormattedUserError {
  kind: UserErrorKind;
  message: string;
  retryable: boolean;
  missingRuntime?: MissingRuntimeHint;
  hint?: string;
}

function interpolateTemplate(template: string, values?: MessageValues): string {
  if (!values) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => {
    const val = values[name];
    return val === undefined || val === null ? match : String(val);
  });
}

function formatMessage(t: T, key: MessageKey, values?: MessageValues): string {
  const rendered = t(key, values);
  return values ? interpolateTemplate(rendered, values) : rendered;
}

function fallbackTranslator(): T {
  const locale = resolveLocalePreference(typeof document !== "undefined" ? document.documentElement.lang : undefined);
  return (key: MessageKey, values?: MessageValues) => translateLoaded(locale, key, values);
}

/** Strips Electron IPC wrappers and repeated `Error:` prefixes so downstream matchers see the real message. */
function cleanRawMessage(raw: string): string {
  let text = raw.trim();
  // Electron ipcRenderer.invoke wraps main-process throws as:
  // "Error invoking remote method 'ramulus:xxx': Error: <message>"
  text = text.replace(/^Error invoking remote method '[^']+':\s*/i, "");
  text = text.replace(/^(?:TypeError|RangeError|SyntaxError|DOMException|Error):\s*/i, "");
  return text.trim();
}

function rawErrorMessage(err: unknown): string {
  if (typeof err === "string") return cleanRawMessage(err);
  if (err instanceof Error) return cleanRawMessage(err.message);
  if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
    return cleanRawMessage(err.message);
  }
  return "";
}

function isProtocolDecodeMessage(msg: string): boolean {
  return /^Host protocol decode failed\b/i.test(msg) || /^Unable to decode Host event\b/i.test(msg);
}

function isRawZodMessage(msg: string): boolean {
  return (
    /^Invalid input(?::|\b)/i.test(msg) ||
    /^Too (?:small|big):/i.test(msg) ||
    /^Invalid (?:string|number|boolean|enum|option|format|type|union|discriminator)/i.test(msg) ||
    /^Expected\s+\w+,\s+received\s+\w+/i.test(msg) ||
    /^Required$/i.test(msg) ||
    /^Unrecognized key/i.test(msg) ||
    (msg.startsWith("[") && msg.includes('"code"') && msg.includes('"path"'))
  );
}

function isNetworkFailureMessage(msg: string): boolean {
  return (
    /^Failed to fetch$/i.test(msg) ||
    /^Load failed$/i.test(msg) ||
    /^fetch failed$/i.test(msg) ||
    /^NetworkError\b/i.test(msg) ||
    /^Network request failed$/i.test(msg) ||
    /^Unable to reach any authorized route for this Host$/i.test(msg) ||
    /^Unable to reach any route\b/i.test(msg) ||
    /^Host disconnected$/i.test(msg) ||
    /^Disconnected from Host$/i.test(msg) ||
    /\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ERR_CONNECTION_REFUSED|ERR_NETWORK|ERR_INTERNET_DISCONNECTED)\b/i.test(
      msg,
    )
  );
}

function isTimeoutMessage(msg: string): boolean {
  return (
    /\b(?:timed out|timeout)\b/i.test(msg) ||
    /^The operation was aborted\.?$/i.test(msg) ||
    /^signal is aborted without reason$/i.test(msg) ||
    /^Host request timed out$/i.test(msg)
  );
}

function isRelayUnavailableMessage(msg: string): boolean {
  return (
    /^Relay path unavailable$/i.test(msg) ||
    /^Relay channel (?:closed|disconnected|cancelled)$/i.test(msg) ||
    /^Relay HTTP channel (?:timed out|closed)/i.test(msg) ||
    /^Relay (?:output|input) buffer full$/i.test(msg) ||
    /^Relay device disconnected$/i.test(msg) ||
    /^Direct WebSocket unavailable over Relay route$/i.test(msg)
  );
}

function matchHostBindingMessage(msg: string): MessageKey | null {
  if (
    /^System keychain is unavailable to store Host credentials$/i.test(msg) ||
    /^\u6b64\u8bbe\u5907\u65e0\u6cd5\u5b89\u5168\u4fdd\u5b58 Host \u51ed\u636e/.test(msg)
  ) {
    return "err.hostBindingsKeychainUnavailable";
  }
  if (/^Host credentials data is corrupted$/i.test(msg) || msg === "Host \u51ed\u636e\u6570\u636e\u5df2\u635f\u574f") {
    return "err.hostBindingsCorrupted";
  }
  if (
    /^Host credentials (?:data|file|format) is invalid$/i.test(msg) ||
    msg === "Host \u51ed\u636e\u6570\u636e\u65e0\u6548" ||
    msg === "Host \u51ed\u636e\u6587\u4ef6\u65e0\u6548" ||
    msg === "Host \u51ed\u636e\u6570\u636e\u683c\u5f0f\u65e0\u6548"
  ) {
    return "err.hostBindingsInvalid";
  }
  if (/^Host pairing is already in progress$/i.test(msg) || msg === "\u6b63\u5728\u5904\u7406 Host \u6ce8\u518c") {
    return "err.hostPairingInProgress";
  }
  if (
    /^No pending Host registration to resume$/i.test(msg) ||
    msg === "\u6ca1\u6709\u53ef\u6062\u590d\u7684 Host \u6ce8\u518c"
  ) {
    return "err.hostPairingNonePending";
  }
  if (
    /^Resolve the previous Host registration first$/i.test(msg) ||
    msg === "\u8bf7\u5148\u67e5\u8be2\u4e0a\u4e00\u6b21 Host \u6ce8\u518c\u7684\u7ed3\u679c"
  ) {
    return "err.hostPairingPendingFirst";
  }
  if (
    /^This Host is already connected locally$/i.test(msg) ||
    msg === "\u6b64 Host \u5df2\u901a\u8fc7\u672c\u673a\u8fde\u63a5\u63a5\u5165"
  ) {
    return "err.hostAlreadyLocal";
  }
  if (/^Host not found$/i.test(msg) || msg === "\u627e\u4e0d\u5230\u8fd9\u4e2a Host") {
    return "err.hostNotFound";
  }
  if (
    /^Resume the pending credential rotation for the previous Host first$/i.test(msg) ||
    msg === "\u8bf7\u5148\u6062\u590d\u4e0a\u4e00\u53f0 Host \u7684\u51ed\u636e\u8f6e\u6362"
  ) {
    return "err.hostRotationPendingOther";
  }
  return null;
}

function matchHostServiceMessage(msg: string): MessageKey | null {
  if (/Local Host runtime entry was not found/i.test(msg)) return "err.localHostRuntimeMissing";
  if (/Local Host supervisor did not start/i.test(msg)) return "err.hostServiceStartFailed";
  if (/Host exited before readiness/i.test(msg)) return "err.hostServiceStartFailed";
  if (/The replacement Host exited before it was confirmed ready/i.test(msg)) return "err.hostServiceStartFailed";
  if (/The requested action is unavailable for the observed instance/i.test(msg)) {
    return "err.hostServiceActionUnavailable";
  }
  if (/Review expired|The target or its observed activity changed/i.test(msg)) return "err.hostServiceReviewExpired";
  if (/Another local Host operation is in progress/i.test(msg)) return "err.hostServiceBusy";
  if (/The reviewed listen address is no longer free/i.test(msg)) return "err.hostServicePortBusy";
  if (/could not be authenticated with this product home|did not establish its instance identity/i.test(msg)) {
    return "err.hostServiceAuth";
  }
  if (/The local Host could not be observed/i.test(msg)) return "err.localHostUnavailable";
  return null;
}

const MISSING_RUNTIME_PATTERNS: readonly RegExp[] = [
  // Node / Electron child_process: `spawn uvx ENOENT`, `spawnSync "git.exe" ENOENT`
  /\bspawn(?:Sync)?\s+(?:"([^"]+)"|'([^']+)'|([^\s:,;]+))\s+ENOENT\b/i,
  // Reversed ENOENT wording: `ENOENT: no such file or directory, spawn 'rg'`
  /\bENOENT\b[^\n]*?\bspawn(?:Sync)?\s+(?:"([^"]+)"|'([^']+)'|([^\s:,;]+))/i,
  // zsh: `command not found: ffmpeg`
  /\bcommand not found:\s*(?:"([^"]+)"|'([^']+)'|([^\s:,;]+))/i,
  // bash / sh: `sh: uvx: command not found`, `/bin/sh: 1: npx: not found`
  /(?:^|[:\s])(?:"([^"]+)"|'([^']+)'|([^\s:,;]+)):\s*(?:command )?not found\b/i,
  // env: `env: python3: No such file or directory`
  /\benv:\s*(?:"([^"]+)"|'([^']+)'|([^\s:,;]+)):\s*No such file or directory\b/i,
  // exec: `exec: "rg": executable file not found`
  /\bexec:\s*(?:"([^"]+)"|'([^']+)'|([^\s:,;]+)):\s*executable file not found\b/i,
  // Windows cmd: `'uvx' is not recognized as an internal or external command`
  /(?:^|\s)(?:"([^"]+)"|'([^']+)'|([^\s:,;]+))\s+is not recognized as an internal or external command\b/i,
];

/** Extracts a missing managed runtime hint from ENOENT / command-not-found error messages. */
function extractMissingRuntime(msg: string): MissingRuntimeHint | null {
  for (const re of MISSING_RUNTIME_PATTERNS) {
    const m = re.exec(msg);
    const raw = m?.[1] ?? m?.[2] ?? m?.[3];
    if (!raw) continue;
    const runtimeId = inferManagedRuntimeForCommand(raw);
    if (runtimeId) {
      return { command: raw.trim().replace(/^["']|["']$/g, ""), runtimeId };
    }
  }
  return null;
}

function formatMissingRuntimeError(missing: MissingRuntimeHint, t: T): FormattedUserError {
  const runtimeLabel = t(`sys.runtime.${missing.runtimeId}.name`);
  return {
    kind: "missing_runtime",
    message: formatMessage(t, "err.missingRuntime", { command: missing.command, runtime: runtimeLabel }),
    hint: formatMessage(t, "err.missingRuntimeHint", { runtime: runtimeLabel }),
    missingRuntime: missing,
    retryable: false,
  };
}

/**
 * Classifies any thrown error, HostRequestError, Receipt error, or raw error string into
 * a calm, localized, user-facing error description.
 */
export function classifyUserError(err: unknown, translator?: T): FormattedUserError {
  const t = translator ?? fallbackTranslator();
  const msg = rawErrorMessage(err);

  if (
    err instanceof CommandOutcomeUnknownError ||
    /^\u65e0\u6cd5\u786e\u8ba4\u547d\u4ee4\s+\S+\s+\u7684\u7ed3\u679c$/.test(msg)
  ) {
    return { kind: "outcome_unknown", message: t("err.outcomeUnknown"), retryable: false };
  }

  if (err instanceof Error && err.name === "RelayIdentityError") {
    return { kind: "relay_identity", message: t("err.relayIdentity"), retryable: false };
  }

  if (err instanceof HostProtocolDecodeError || err instanceof HostEventDecodeError) {
    return {
      kind: "protocol_mismatch",
      message: t("err.protocolMismatch"),
      hint: t("err.protocolMismatchHint"),
      retryable: true,
    };
  }

  if (err instanceof HostRequestError) {
    switch (err.code) {
      case "studio_invalid_media":
        return { kind: "invalid_input", message: t("studio.invalidMedia"), retryable: false };
      case "ai_sharing_disabled":
        return { kind: "domain", message: t("mobile.aiConsent.disabled"), retryable: false };
      case "stt_model_not_installed":
      case "tts_model_not_installed":
        return { kind: "domain", message: t("voice.downloadModelFirst"), retryable: false };
      case "local_host_unavailable":
        return { kind: "local_host_unavailable", message: t("err.localHostUnavailable"), retryable: true };
      case "host_disconnected":
        return { kind: "host_disconnected", message: t("err.hostDisconnected"), retryable: true };
      case "host_resource_missing":
        return { kind: "host_resource_missing", message: t("err.hostResourceMissing"), retryable: false };
      case "outcome_unknown":
        return { kind: "outcome_unknown", message: t("err.outcomeUnknown"), retryable: false };
      case "body_too_large":
        return { kind: "payload_too_large", message: t("err.payloadTooLarge"), retryable: false };
      case "relay_large_media":
        return { kind: "payload_too_large", message: t("preview.relayLargeMediaBody"), retryable: false };
      case "no_routes":
        return { kind: "domain", message: t("cloudAccount.setupOther"), retryable: false };
      case "no_reachable_routes":
      case "invitation_unavailable":
        return { kind: "domain", message: t("err.noReachableRoutes"), retryable: false };
      case "too_many_invitations":
        return { kind: "rate_limited", message: t("err.tooManyInvitations"), retryable: true };
      case "rate_limited":
        return { kind: "rate_limited", message: t("err.shortCodeRateLimited"), retryable: true };
      case "invalid_short_code":
        return { kind: "invalid_input", message: t("err.invalidShortCode"), retryable: false };
      case "invalid_host_address":
        return { kind: "invalid_input", message: t("err.invalidHostAddress"), retryable: false };
      case "mixed_content_blocked":
        return { kind: "network", message: t("err.mixedContentBlocked"), retryable: false };
      case "host_unreachable":
        return { kind: "network", message: t("err.hostAddressUnreachable"), retryable: true };
      case "invite_invalid":
        return { kind: "unauthorized", message: t("err.inviteInvalid"), retryable: false };
      case "invalid_relay_url":
        return { kind: "invalid_input", message: t("err.invalidRelayUrl"), retryable: false };
      case "invalid_relay_tokens":
        return { kind: "invalid_input", message: t("err.invalidRelayTokens"), retryable: false };
      case "host_connections_changed":
        return { kind: "conflict", message: t("err.hostConnectionsChanged"), retryable: true };
      case "web_remote_no_local_host":
      case "mobile_no_local_host":
        return { kind: "local_host_unavailable", message: t("err.remoteOnlyNoLocalHost"), retryable: false };
      case "invalid_origin":
        return { kind: "invalid_input", message: t("err.invalidRemoteOrigin"), retryable: false };
      case "invalid_command":
        return {
          kind: "invalid_input",
          message: !msg || isRawZodMessage(msg) ? t("err.invalidInput") : msg,
          retryable: false,
        };
      case "git_clone_cancelled":
        return { kind: "domain", message: msg || t("clone.cancelledNotice"), retryable: true };
      case "git_clone_timeout":
        return { kind: "timeout", message: msg || t("err.timeout"), retryable: true };
      case "git_clone_network_failed":
        return { kind: "network", message: msg || t("err.networkUnreachable"), retryable: true };
      case "git_clone_auth_failed":
        return { kind: "unauthorized", message: msg || t("err.unauthorized"), retryable: false };
      case "git_clone_branch_not_found":
      case "git_clone_repo_not_found":
        return { kind: "not_found", message: msg || t("err.notFound"), retryable: false };
      case "git_clone_failed":
        return { kind: "domain", message: msg || t("clone.phase.failed"), retryable: true };
      case "internal":
        return { kind: "server", message: t("err.serverInternal"), retryable: true };
      case "http_error": {
        if (err.status === 401) return { kind: "unauthorized", message: t("err.unauthorized"), retryable: false };
        if (err.status === 403) return { kind: "forbidden", message: t("err.forbidden"), retryable: false };
        if (err.status === 404) return { kind: "not_found", message: t("err.notFound"), retryable: false };
        if (err.status === 409) return { kind: "conflict", message: t("err.conflict"), retryable: true };
        if (err.status === 413)
          return { kind: "payload_too_large", message: t("err.payloadTooLarge"), retryable: false };
        if (err.status === 429) return { kind: "rate_limited", message: t("err.rateLimited"), retryable: true };
        if (err.status >= 502 && err.status <= 504) {
          return { kind: "server", message: t("err.serviceUnavailable"), retryable: true };
        }
        if (err.status >= 500) return { kind: "server", message: t("err.serverInternal"), retryable: true };
        return { kind: "invalid_input", message: t("err.invalidInput"), retryable: false };
      }
      default: {
        const missing = extractMissingRuntime(msg);
        if (missing) return formatMissingRuntimeError(missing, t);
        if (msg && !isRawZodMessage(msg) && !/^Host responded \d+$/i.test(msg)) {
          return {
            kind: err.status === 401 ? "unauthorized" : err.status === 403 ? "forbidden" : "domain",
            message: msg,
            retryable: err.status >= 500 || err.status === 408 || err.status === 429,
          };
        }
        if (err.status === 401) return { kind: "unauthorized", message: t("err.unauthorized"), retryable: false };
        if (err.status === 403) return { kind: "forbidden", message: t("err.forbidden"), retryable: false };
        if (err.status === 404) return { kind: "not_found", message: t("err.notFound"), retryable: false };
        if (err.status >= 500) return { kind: "server", message: t("err.serverInternal"), retryable: true };
        return { kind: "domain", message: t("err.generic"), retryable: true };
      }
    }
  }

  // Handle plain receipt error objects `{ code, message }`
  if (err && typeof err === "object" && "code" in err && typeof err.code === "string") {
    const code = err.code;
    if (code === "outcome_unknown") {
      return { kind: "outcome_unknown", message: t("err.outcomeUnknown"), retryable: false };
    }
    if (code === "local_host_unavailable") {
      return { kind: "local_host_unavailable", message: t("err.localHostUnavailable"), retryable: true };
    }
    if (code === "host_disconnected") {
      return { kind: "host_disconnected", message: t("err.hostDisconnected"), retryable: true };
    }
    if (code === "git_clone_cancelled") {
      return { kind: "domain", message: msg || t("clone.cancelledNotice"), retryable: true };
    }
    if (code === "git_clone_timeout") {
      return { kind: "timeout", message: msg || t("err.timeout"), retryable: true };
    }
    if (code === "git_clone_network_failed") {
      return { kind: "network", message: msg || t("err.networkUnreachable"), retryable: true };
    }
    if (code === "git_clone_auth_failed") {
      return { kind: "unauthorized", message: msg || t("err.unauthorized"), retryable: false };
    }
    if (code === "git_clone_branch_not_found" || code === "git_clone_repo_not_found") {
      return { kind: "not_found", message: msg || t("err.notFound"), retryable: false };
    }
    if (code === "git_clone_failed") {
      return { kind: "domain", message: msg || t("clone.phase.failed"), retryable: true };
    }
    if (code === "internal") {
      return { kind: "server", message: t("err.serverInternal"), retryable: true };
    }
    if (code === "invalid_command" && (!msg || isRawZodMessage(msg))) {
      return { kind: "invalid_input", message: t("err.invalidInput"), retryable: false };
    }
  }

  if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
    return { kind: "timeout", message: t("err.timeout"), retryable: true };
  }

  if (!msg) {
    return { kind: "domain", message: t("err.generic"), retryable: true };
  }

  if (
    msg === "\u65e0\u6cd5\u9a8c\u8bc1\u672c\u673a Host \u8fde\u63a5" ||
    msg === "\u672c\u673a Host \u672a\u8fd0\u884c\uff0c\u8bf7\u5148\u542f\u52a8\u672c\u673a Host"
  ) {
    return { kind: "local_host_unavailable", message: t("err.localHostUnavailable"), retryable: true };
  }

  if (msg === "\u4e0e Host \u7684\u8fde\u63a5\u5df2\u65ad\u5f00" || msg === "\u6b64 Host \u5df2\u65ad\u5f00") {
    return { kind: "host_disconnected", message: t("err.hostDisconnected"), retryable: true };
  }

  // A desktop bridge can forward just the message from claimCloudHost.
  if (msg === "This Host has not published any reachable routes yet") {
    return { kind: "domain", message: t("cloudAccount.setupOther"), retryable: false };
  }

  const hostBindingKey = matchHostBindingMessage(msg);
  if (hostBindingKey) {
    return { kind: "domain", message: t(hostBindingKey), retryable: false };
  }

  const hostServiceKey = matchHostServiceMessage(msg);
  if (hostServiceKey) {
    return { kind: "host_service", message: t(hostServiceKey), retryable: true };
  }

  if (/^Backdrop image exceeds .*limit$/i.test(msg) || /^Companion backdrop image exceeds .*budget$/i.test(msg)) {
    return { kind: "payload_too_large", message: t("err.payloadTooLarge"), retryable: false };
  }
  if (/^(?:Invalid backdrop image type|Failed to decode backdrop image)$/i.test(msg)) {
    return { kind: "invalid_input", message: t("err.invalidInput"), retryable: false };
  }

  if (msg === "Relay HTTP request exceeds its body limit") {
    return { kind: "payload_too_large", message: t("err.payloadTooLarge"), retryable: false };
  }

  if (isRelayUnavailableMessage(msg)) {
    return { kind: "relay_unavailable", message: t("err.relayUnavailable"), retryable: true };
  }

  if (isTimeoutMessage(msg)) {
    return { kind: "timeout", message: t("err.timeout"), retryable: true };
  }

  if (isNetworkFailureMessage(msg) || (err instanceof TypeError && /fetch|network|load/i.test(msg))) {
    return { kind: "network", message: t("err.networkUnreachable"), retryable: true };
  }

  const missingRuntime = extractMissingRuntime(msg);
  if (missingRuntime) {
    return formatMissingRuntimeError(missingRuntime, t);
  }

  if (/^Host responded (\d{3})$/i.test(msg)) {
    const code = Number(msg.match(/(\d{3})/)?.[1] ?? 500);
    if (code === 401) return { kind: "unauthorized", message: t("err.unauthorized"), retryable: false };
    if (code === 403) return { kind: "forbidden", message: t("err.forbidden"), retryable: false };
    if (code === 404) return { kind: "not_found", message: t("err.notFound"), retryable: false };
    if (code === 413) return { kind: "payload_too_large", message: t("err.payloadTooLarge"), retryable: false };
    if (code === 429) return { kind: "rate_limited", message: t("err.rateLimited"), retryable: true };
    if (code >= 502 && code <= 504) return { kind: "server", message: t("err.serviceUnavailable"), retryable: true };
    if (code >= 500) return { kind: "server", message: t("err.serverInternal"), retryable: true };
    return { kind: "invalid_input", message: t("err.invalidInput"), retryable: false };
  }

  if (isProtocolDecodeMessage(msg)) {
    return {
      kind: "protocol_mismatch",
      message: t("err.protocolMismatch"),
      hint: t("err.protocolMismatchHint"),
      retryable: true,
    };
  }

  if (isRawZodMessage(msg)) {
    return { kind: "invalid_input", message: t("err.invalidInput"), retryable: false };
  }

  return { kind: "domain", message: msg, retryable: false };
}

/** Localizes diagnostic Relay host connection error strings produced by `@ramulus/relay-transport`. */
export function formatRelayRuntimeError(raw: string | null | undefined, translator?: T): string {
  const t = translator ?? fallbackTranslator();
  const msg = (raw ?? "").trim();
  if (!msg) return t("err.relayUnreachable");
  if (/authentication failed|4003|401|403/i.test(msg)) return t("err.relayAuthFailed");
  if (/superseded|4001/i.test(msg)) return t("err.relaySuperseded");
  if (/hostname could not be resolved|ENOTFOUND|getaddrinfo/i.test(msg)) return t("err.relayDnsFailed");
  if (/refused|ECONNREFUSED/i.test(msg)) return t("err.relayRefused");
  if (/TLS|SSL|certificate/i.test(msg)) return t("err.relayTlsFailed");
  if (/timed out|timeout/i.test(msg)) return t("err.relayTimeout");
  if (/Relay requires a valid|distinct.*token|32–128/i.test(msg)) return t("err.invalidRelayTokens");
  return t("err.relayUnreachable");
}

/** Returns a single calm, human-friendly error string ready for toasts, banners, and dialogs. */
export function formatUserError(err: unknown, translator?: T): string {
  return classifyUserError(err, translator).message;
}
