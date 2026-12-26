// @vitest-environment happy-dom
import {
  CommandOutcomeUnknownError,
  HostEventDecodeError,
  HostProtocolDecodeError,
  HostRequestError,
} from "@ramulus/client";
import { catalogs, type MessageKey } from "@ramulus/i18n";
import { describe, expect, it } from "vitest";
import { classifyUserError, formatRelayRuntimeError, formatUserError } from "./errors.ts";

const zh = (key: MessageKey) => catalogs["zh-CN"][key];
const en = (key: MessageKey) => catalogs.en[key];

describe("formatUserError & classifyUserError", () => {
  it("shows local setup guidance when the directory has no usable routes", () => {
    const err = new HostRequestError(503, "no_routes", "This Host has not published any reachable routes yet");
    expect(formatUserError(err, zh)).toBe(zh("cloudAccount.setupOther"));
    expect(formatUserError(err, en)).toBe(en("cloudAccount.setupOther"));
    const legacy = new Error(
      "Error invoking remote method 'ramulus:pair': Error: This Host has not published any reachable routes yet",
    );
    expect(formatUserError(legacy, zh)).toBe(zh("cloudAccount.setupOther"));
  });

  it("identifies unreadable Studio imports without leaking probe details", () => {
    const err = new HostRequestError(400, "studio_invalid_media", "studio_invalid_media");
    expect(classifyUserError(err, en).kind).toBe("invalid_input");
    expect(formatUserError(err, zh)).toBe(zh("studio.invalidMedia"));
    expect(formatUserError(err, en)).toBe(en("studio.invalidMedia"));
  });

  it("maps local Host unavailable errors cleanly in zh-CN and en", () => {
    const err = new HostRequestError(503, "local_host_unavailable", "本机 Host 未运行");
    expect(classifyUserError(err, zh).kind).toBe("local_host_unavailable");
    expect(formatUserError(err, zh)).toBe(zh("err.localHostUnavailable"));
    expect(formatUserError(err, en)).toBe(en("err.localHostUnavailable"));
    expect(formatUserError(new Error("无法验证本机 Host 连接"), zh)).toBe(zh("err.localHostUnavailable"));
    expect(formatUserError("无法验证本机 Host 连接", en)).toBe(en("err.localHostUnavailable"));
  });

  it("strips Electron IPC error wrappers and translates host-service English errors", () => {
    const wrapped = new Error(
      "Error invoking remote method 'ramulus:local-host-review': Error: The requested action is unavailable for the observed instance",
    );
    expect(formatUserError(wrapped, zh)).toBe(zh("err.hostServiceActionUnavailable"));
    expect(formatUserError(wrapped, en)).toBe(en("err.hostServiceActionUnavailable"));

    const startFail = new Error(
      "Error invoking remote method 'ramulus:local-host-apply': Error: Host exited before readiness. See the managed Host log",
    );
    expect(formatUserError(startFail, zh)).toBe(zh("err.hostServiceStartFailed"));
  });

  it("hides internal command UUIDs on CommandOutcomeUnknownError", () => {
    const unknown = new CommandOutcomeUnknownError("c-12345678-aaaa-bbbb-cccc-1234567890ab", new Error("drop"));
    const formattedZh = formatUserError(unknown, zh);
    expect(formattedZh).toBe(zh("err.outcomeUnknown"));
    expect(formattedZh).not.toContain("c-12345678");
    expect(formatUserError(unknown, en)).toBe(en("err.outcomeUnknown"));
  });

  it("translates raw network, timeout, Relay, HTTP and Zod errors without leaking jargon", () => {
    expect(formatUserError(new TypeError("Failed to fetch"), zh)).toBe(zh("err.networkUnreachable"));
    expect(formatUserError(new TypeError("Load failed"), en)).toBe(en("err.networkUnreachable"));
    expect(formatUserError(new Error("Unable to reach any authorized route for this Host"), zh)).toBe(
      zh("err.networkUnreachable"),
    );
    expect(formatUserError("Disconnected from Host", en)).toBe(en("err.networkUnreachable"));
    expect(formatUserError(new DOMException("Host request timed out", "TimeoutError"), zh)).toBe(zh("err.timeout"));
    expect(formatUserError(new Error("Relay path unavailable"), zh)).toBe(zh("err.relayUnavailable"));
    expect(formatUserError(new HostRequestError(502, "http_error", "Host responded 502"), zh)).toBe(
      zh("err.serviceUnavailable"),
    );
    expect(
      formatUserError(
        new HostRequestError(400, "invalid_command", "Invalid input: expected string, received undefined"),
        zh,
      ),
    ).toBe(zh("err.invalidInput"));
    expect(formatUserError(new Error("Too small: expected string to have >=1 characters"), en)).toBe(
      en("err.invalidInput"),
    );
  });

  it("preserves clear domain-specific Host error messages verbatim", () => {
    const domain = new HostRequestError(400, "not_empty", "项目中还有工作区，先把它们移走或归档");
    expect(formatUserError(domain, zh)).toBe("项目中还有工作区，先把它们移走或归档");

    const companionNote = new HostRequestError(400, "invalid_path", "笔记名称无效，请避免路径分隔符或特殊字符");
    expect(formatUserError(companionNote, zh)).toBe("笔记名称无效，请避免路径分隔符或特殊字符");
  });

  it("detects missing managed runtimes from ENOENT and shell command-not-found messages", () => {
    const uvx = classifyUserError(new Error("spawn uvx ENOENT"), en);
    expect(uvx.kind).toBe("missing_runtime");
    expect(uvx.missingRuntime).toEqual({ command: "uvx", runtimeId: "uv" });
    expect(uvx.message).toContain("uvx");
    expect(uvx.message).toContain("uv");
    expect(uvx.hint).toContain("Settings › System");
    expect(uvx.retryable).toBe(false);

    const npx = classifyUserError(new Error("Failed to start MCP server: spawn npx ENOENT"), zh);
    expect(npx.kind).toBe("missing_runtime");
    expect(npx.missingRuntime).toEqual({ command: "npx", runtimeId: "bun" });
    expect(npx.message).toContain("npx");
    expect(npx.message).toContain("Bun");
    expect(npx.hint).toContain("设置 › 系统与环境");

    const git = classifyUserError(new HostRequestError(500, "git_exec", "spawn git ENOENT"), en);
    expect(git.kind).toBe("missing_runtime");
    expect(git.missingRuntime).toEqual({ command: "git", runtimeId: "git" });

    const rg = classifyUserError("/bin/sh: 1: rg: not found", en);
    expect(rg.kind).toBe("missing_runtime");
    expect(rg.missingRuntime).toEqual({ command: "rg", runtimeId: "rg" });

    const ffmpeg = classifyUserError("zsh: command not found: ffmpeg", en);
    expect(ffmpeg.kind).toBe("missing_runtime");
    expect(ffmpeg.missingRuntime).toEqual({ command: "ffmpeg", runtimeId: "ffmpeg" });

    const winCmd = classifyUserError("'uvx' is not recognized as an internal or external command", en);
    expect(winCmd.kind).toBe("missing_runtime");
    expect(winCmd.missingRuntime).toEqual({ command: "uvx", runtimeId: "uv" });

    // Non-runtime ENOENT or unknown binary stays a plain domain error
    const fileMissing = classifyUserError(new Error("ENOENT: no such file or directory, open '/tmp/foo.txt'"), en);
    expect(fileMissing.kind).toBe("domain");
    expect(fileMissing.missingRuntime).toBeUndefined();

    const unknownBin = classifyUserError(new Error("spawn mystery-tool ENOENT"), en);
    expect(unknownBin.kind).toBe("domain");
    expect(unknownBin.missingRuntime).toBeUndefined();
  });

  it("localizes pairing route, Relay validation, and Relay runtime diagnostic errors in zh-CN and en", () => {
    expect(formatUserError(new HostRequestError(503, "no_reachable_routes", "No reachable remote routes"), zh)).toBe(
      zh("err.noReachableRoutes"),
    );
    expect(formatUserError(new HostRequestError(503, "invitation_unavailable", "No reachable routes"), en)).toBe(
      en("err.noReachableRoutes"),
    );
    expect(formatUserError(new HostRequestError(503, "too_many_invitations", "Too many"), zh)).toBe(
      zh("err.tooManyInvitations"),
    );
    expect(formatUserError(new HostRequestError(400, "invalid_relay_url", "bad url"), zh)).toBe(
      zh("err.invalidRelayUrl"),
    );
    expect(formatUserError(new HostRequestError(400, "invalid_relay_tokens", "bad tokens"), en)).toBe(
      en("err.invalidRelayTokens"),
    );
    expect(formatUserError(new HostRequestError(400, "invalid_origin", "bad origin"), zh)).toBe(
      zh("err.invalidRemoteOrigin"),
    );
    expect(formatRelayRuntimeError("Relay authentication failed (4003)", zh)).toBe(zh("err.relayAuthFailed"));
    expect(formatRelayRuntimeError("Relay hostname could not be resolved", en)).toBe(en("err.relayDnsFailed"));
    expect(formatRelayRuntimeError("Relay server refused the connection", zh)).toBe(zh("err.relayRefused"));
    expect(formatRelayRuntimeError("Relay connection timed out", en)).toBe(en("err.relayTimeout"));
  });

  it("classifies HostProtocolDecodeError and HostEventDecodeError as protocol_mismatch rather than invalid_input", () => {
    const protoErr = new HostProtocolDecodeError("snapshot", [
      {
        scope: "snapshot",
        slice: "host",
        recordId: null,
        path: "id",
        code: "invalid_type",
        message: "id: expected string",
        action: "fatal_core",
        observedAt: 1000,
      },
    ]);
    const classifiedZh = classifyUserError(protoErr, zh);
    expect(classifiedZh.kind).toBe("protocol_mismatch");
    expect(classifiedZh.message).toBe(zh("err.protocolMismatch"));
    expect(classifiedZh.hint).toBe(zh("err.protocolMismatchHint"));

    const eventErr = new HostEventDecodeError(new Error("bad frame"));
    expect(classifyUserError(eventErr, en).kind).toBe("protocol_mismatch");

    const fromString = classifyUserError("Host protocol decode failed (snapshot · host.id): expected string", en);
    expect(fromString.kind).toBe("protocol_mismatch");
    expect(fromString.message).toBe(en("err.protocolMismatch"));
  });

  it("classifies Relay request body limit and relay_large_media errors into localized payload_too_large guidance", () => {
    const relayLimit = classifyUserError(new Error("Relay HTTP request exceeds its body limit"), zh);
    expect(relayLimit.kind).toBe("payload_too_large");
    expect(relayLimit.message).toBe(zh("err.payloadTooLarge"));

    const relayGate = classifyUserError(
      new HostRequestError(413, "relay_large_media", "Large media requires confirmation over Free Relay"),
      en,
    );
    expect(relayGate.kind).toBe("payload_too_large");
    expect(relayGate.message).toBe(en("preview.relayLargeMediaBody"));

    const backdropLimit = classifyUserError(new Error("Companion backdrop image exceeds the memory budget"), zh);
    expect(backdropLimit.kind).toBe("payload_too_large");
    expect(backdropLimit.message).toBe(zh("err.payloadTooLarge"));
  });
});
