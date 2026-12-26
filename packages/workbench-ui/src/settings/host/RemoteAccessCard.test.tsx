// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import type { RemoteAccessStatus, StepUpStatus } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import { type WorkbenchPlatform, webPlatform } from "../../platform.ts";
import { createShellApi, type ShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import { createUiStore, UiContext } from "../../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../../ui/overlays.tsx";
import { encodeQrMatrix } from "../../ui/QrCode.tsx";
import { decodeQrFromFile, decodeQrFromImageData } from "../../ui/qr-decode.ts";
import { createWorkbenchActions } from "../../workbench/actions.tsx";
import { workbenchDest } from "../../workbench/index.tsx";
import { RemoteAccessCard, StepUpUnlockCard, WebLanQrPairCard } from "./RemoteAccessCard.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const testI18n = createI18n("en");

function makeRemoteStatus(overrides?: Partial<RemoteAccessStatus>): RemoteAccessStatus {
  return {
    config: {
      lanEnabled: true,
      lanOrigin: null,
      tailscaleOrigin: null,
      relayMode: "off",
      relayUrl: null,
      relayConfigured: false,
      pushGatewayUrl: null,
      pushEnabled: false,
    },
    envLocked: { lanOrigin: false, tailscaleOrigin: false, relay: false },
    tailscale: {
      installed: true,
      running: true,
      dnsName: "studio.tail99.ts.net",
      suggestedOrigin: "https://studio.tail99.ts.net:4317",
      httpsServeActive: true,
    },
    lan: {
      listenHost: "0.0.0.0",
      port: 4317,
      lanIps: ["192.168.1.42"],
      suggestedHttpUrls: ["http://192.168.1.42:4317", "http://10.0.0.8:4317"],
    },
    ...overrides,
  };
}

function Harness({
  platform,
  clientPatch,
  children,
}: {
  platform?: WorkbenchPlatform;
  clientPatch?: Partial<ReturnType<typeof createFixtureClient>>;
  children: React.ReactNode;
}) {
  const rawClient = createFixtureClient({ latencyMs: 0, script: false });
  const client = clientPatch ? Object.assign(rawClient, clientPatch) : rawClient;
  const store = createHostStore(client, { reconnectDelayMs: 10 });
  const ui = createUiStore(null);

  useEffect(() => {
    store.start();
    return () => {
      store.stop();
      rawClient.dispose();
    };
  }, [rawClient, store]);

  function Inner() {
    const overlays = useOverlays();
    const api = createShellApi({
      ui,
      host: store,
      overlays,
      platform: platform ?? { ...webPlatform(), kind: "desktop" },
      dests: { workbench: workbenchDest() } as ShellApi["dests"],
      t: (k, values) => translate(testI18n, k, values),
      actions: createWorkbenchActions,
    });
    return (
      <ShellContext.Provider value={api}>
        <div className="set-stage">{children}</div>
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }

  return (
    <I18nProvider i18n={testI18n}>
      <HostProvider store={store}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Inner />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>
  );
}

describe("RemoteAccessCard, StepUpUnlockCard & WebLanQrPairCard", () => {
  it("saves the Host traversal policy independently of LAN and Relay registration", async () => {
    const status = makeRemoteStatus();
    status.config.allowNatTraversal = true;
    const update = vi.fn(async () => ({ ...status, config: { ...status.config, allowNatTraversal: false } }));
    render(
      <Harness clientPatch={{ getRemoteAccess: async () => status, updateRemoteAccess: update }}>
        <RemoteAccessCard />
      </Harness>,
    );
    const toggle = await screen.findByRole("switch", { name: "Allow direct connections through NAT" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText(/Cloudflare STUN/)).toBeTruthy();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    expect(update).toHaveBeenCalledWith({ allowNatTraversal: false });
  });

  it("loads remote access config, configures Tailscale HTTPS, LAN origin, and Self-Hosted Relay inside Advanced network, and omits retired controls", async () => {
    let currentStatus = makeRemoteStatus();
    const updateSpy = vi.fn(async (patch) => {
      currentStatus = {
        ...currentStatus,
        config: {
          ...currentStatus.config,
          ...patch,
          relayConfigured:
            (patch.relayMode ?? currentStatus.config.relayMode) !== "off"
              ? Boolean(patch.relayMode === "official" || patch.relayUrl || currentStatus.config.relayConfigured)
              : false,
        },
      };
      return currentStatus;
    });

    render(
      <Harness
        clientPatch={{
          getRemoteAccess: vi.fn(async () => currentStatus),
          updateRemoteAccess: updateSpy,
        }}
      >
        <RemoteAccessCard />
      </Harness>,
    );

    // Retired Quick Tunnel, LAN mDNS, duplicate Relay mode segmented control, and Mobile Push are absent
    expect(await screen.findByText("Access from anywhere")).toBeTruthy();
    expect(screen.queryByRole("switch", { name: "Zero-server Quick Tunnel" })).toBeNull();
    expect(screen.queryByRole("switch", { name: "LAN mDNS auto-discovery" })).toBeNull();
    expect(screen.queryByRole("switch", { name: "Mobile background push notifications" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Official Managed" })).toBeNull();
    expect(screen.queryByText("Zero-install mobile browser QR ready")).toBeNull();

    // Expand Advanced network disclosure to inspect Tailscale, Self-Hosted Relay, and Custom LAN origin
    fireEvent.click(screen.getByText("Advanced network"));

    // Tailscale auto-detection + 1-click Use Tailscale HTTPS
    expect(await screen.findByText(/Detected studio\.tail99\.ts\.net/)).toBeTruthy();

    // Detected LAN addresses are interactive pills that save lanOrigin in 1 click, with an Auto reset pill
    const detectedPill = screen.getByRole("button", { name: "http://10.0.0.8:4317" });
    fireEvent.click(detectedPill);
    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith({ lanOrigin: "http://10.0.0.8:4317" }));
    const autoPill = await screen.findByRole("button", { name: "Auto" });
    fireEvent.click(autoPill);
    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith({ lanOrigin: null }));

    const useTsBtn = screen.getByRole("button", { name: "Use Tailscale HTTPS" });
    fireEvent.click(useTsBtn);
    await waitFor(() =>
      expect(updateSpy).toHaveBeenCalledWith({ tailscaleOrigin: "https://studio.tail99.ts.net:4317" }),
    );

    // Enable Self-Hosted Relay -> switch to manual static tokens and save URL + token
    fireEvent.click(screen.getByRole("switch", { name: "Self-Hosted" }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith({ relayMode: "self_hosted" }));

    fireEvent.click(await screen.findByRole("button", { name: "Use manual tokens (routes.json)" }));
    const relayUrlInput = await screen.findByLabelText("Self-hosted Relay URL");
    fireEvent.change(relayUrlInput, { target: { value: "wss://relay.internal.example" } });
    fireEvent.change(screen.getByLabelText("Registration token"), { target: { value: "reg-secret-1" } });
    const saveRelayBtn = document.querySelector<HTMLButtonElement>('[data-act="save-relay"]');
    expect(saveRelayBtn).toBeTruthy();
    fireEvent.click(saveRelayBtn!);
    await waitFor(() =>
      expect(updateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          relayMode: "self_hosted",
          relayUrl: "wss://relay.internal.example",
          relayRegistrationToken: "reg-secret-1",
        }),
      ),
    );
  });

  it("surfaces unprovisioned Official Relay notice, live Self-Hosted Relay errors, and random token generation", async () => {
    let currentStatus = makeRemoteStatus({
      config: {
        ...makeRemoteStatus().config,
        relayMode: "official",
        relayUrl: "wss://relay.ramulus.app",
        relayConfigured: false,
      },
      relay: {
        state: "unconfigured",
        connected: false,
        error: null,
        hostId: "host-local-99",
        hostPublicKey: null,
      },
    });
    const updateSpy = vi.fn(async (patch) => {
      if (patch.relayMode === "self_hosted") {
        currentStatus = {
          ...currentStatus,
          config: {
            ...currentStatus.config,
            relayMode: "self_hosted",
            relayUrl: patch.relayUrl ?? null,
            relayConfigured: Boolean(patch.relayUrl && patch.relayRegistrationToken && patch.relayAccessToken),
          },
          relay: {
            state: patch.relayUrl ? "error" : "unconfigured",
            connected: false,
            error: patch.relayUrl ? "Relay authentication failed (4003)" : null,
            hostId: "host-local-99",
            hostPublicKey: null,
          },
        };
      }
      return currentStatus;
    });

    render(
      <Harness
        clientPatch={{
          getRemoteAccess: vi.fn(async () => currentStatus),
          updateRemoteAccess: updateSpy,
        }}
      >
        <RemoteAccessCard />
      </Harness>,
    );

    // Official Relay with no provisioned credentials shows explicit amber guidance instead of silent success
    expect(await screen.findByText(/Official Managed Relay requires provisioned Host credentials/i)).toBeTruthy();

    // Open Advanced network -> enable Self-Hosted -> switch to manual tokens -> shows Host ID, generates distinct tokens, and surfaces localized Relay error detail
    fireEvent.click(screen.getByText("Advanced network"));
    fireEvent.click(screen.getByRole("switch", { name: "Self-Hosted" }));
    fireEvent.click(await screen.findByRole("button", { name: "Use manual tokens (routes.json)" }));
    expect(await screen.findByText("host-local-99")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Generate tokens" }));
    const regInput = screen.getByLabelText("Registration token") as HTMLInputElement;
    const accInput = screen.getByLabelText("Access token") as HTMLInputElement;
    expect(regInput.value.length).toBeGreaterThanOrEqual(32);
    expect(accInput.value.length).toBeGreaterThanOrEqual(32);
    expect(regInput.value).not.toBe(accInput.value);

    fireEvent.change(screen.getByLabelText("Self-hosted Relay URL"), { target: { value: "ws://127.0.0.1:4318" } });
    const saveRelayBtn = document.querySelector<HTMLButtonElement>('[data-act="save-relay"]');
    expect(saveRelayBtn).toBeTruthy();
    fireEvent.click(saveRelayBtn!);
    expect(await screen.findByText(/Relay authentication failed/i)).toBeTruthy();
  });

  it("shows a calm coming-soon notice and hides auto-provisioning when officialRelayAvailable is false", async () => {
    const comingSoonStatus = makeRemoteStatus({
      officialRelayAvailable: false,
      config: {
        ...makeRemoteStatus().config,
        relayMode: "official",
        relayUrl: "wss://relay.ramulus.app",
        relayConfigured: false,
      },
      relay: {
        state: "unconfigured",
        connected: false,
        error: null,
        hostId: "host-local-99",
        hostPublicKey: null,
      },
    });

    render(
      <Harness
        clientPatch={{
          getRemoteAccess: vi.fn(async () => comingSoonStatus),
          provisionRelay: vi.fn(),
        }}
      >
        <RemoteAccessCard />
      </Harness>,
    );

    expect(await screen.findByText(/Ramulus Cloud Relay \(wss:\/\/relay\.ramulus\.app\) is coming soon/i)).toBeTruthy();
    expect(screen.getByText("Coming soon")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Provision & connect/i })).toBeNull();
  });

  it("supports 1-click Enable Free Relay hero flow, surfaces edge PoP + RTT telemetry, and renders quota limit notices", async () => {
    let currentStatus = makeRemoteStatus({
      officialRelayAvailable: true,
    });
    const provisionSpy = vi.fn(async (input) => {
      currentStatus = {
        ...currentStatus,
        config: {
          ...currentStatus.config,
          relayMode: input.relayMode,
          relayUrl: "wss://relay.ramulus.app",
          relayConfigured: true,
        },
        relay: {
          state: "connected",
          connected: true,
          error: null,
          hostId: "host-local-99",
          hostPublicKey: "K".repeat(43),
          webAppUrl: "https://ramulus.app/invite",
          edgeRegion: "HKG",
          edgeRttMs: 34,
          tier: "free",
          quotaState: "near_limit",
        },
      };
      return currentStatus;
    });

    render(
      <Harness
        clientPatch={{
          getRemoteAccess: vi.fn(async () => currentStatus),
          provisionRelay: provisionSpy,
        }}
      >
        <RemoteAccessCard />
      </Harness>,
    );

    const enableBtn = await screen.findByRole("button", { name: "Enable Free Relay" });
    fireEvent.click(enableBtn);
    await waitFor(() => expect(provisionSpy).toHaveBeenCalledWith({ relayMode: "official" }));

    expect(await screen.findByText("Edge HKG")).toBeTruthy();
    expect(screen.getByText("34ms")).toBeTruthy();
    expect(screen.getByText("HKG · 34ms")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pair device" })).toBeTruthy();
    expect(screen.getByText(/approaching its fair-use cap/i)).toBeTruthy();
  });

  it("walks the Web/H5 Step-Up Admin Unlock 2-step flow when not elevated", async () => {
    const startSpy = vi.fn(async () => ({
      challengeId: "ch-1",
      expiresAt: Date.now() + 5 * 60_000,
      code: "739201",
    }));
    const verifySpy = vi.fn(
      async ({ code }: { code: string }): Promise<StepUpStatus> => ({
        elevated: code === "739201",
        expiresAt: Date.now() + 15 * 60_000,
        loopback: false,
      }),
    );
    const onUnlocked = vi.fn();

    render(
      <Harness
        platform={{ ...webPlatform(), kind: "web" }}
        clientPatch={{
          getStepUpStatus: vi.fn(async () => ({ elevated: false, expiresAt: null, loopback: false })),
          startStepUp: startSpy,
          verifyStepUp: verifySpy,
        }}
      >
        <StepUpUnlockCard onUnlocked={onUnlocked} />
      </Harness>,
    );

    const startBtn = await screen.findByRole("button", { name: "Unlock Admin Controls (12 hr)" });
    fireEvent.click(startBtn);
    await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(1));

    const codeInput = await screen.findByLabelText("6-digit verification code");
    expect((codeInput as HTMLInputElement).value).toBe("739201");
    fireEvent.click(screen.getByRole("button", { name: "Verify & Unlock" }));

    await waitFor(() => expect(verifySpy).toHaveBeenCalledWith({ code: "739201" }));
    expect(onUnlocked).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/Admin unlocked/i)).toBeTruthy();
  });

  it("offers the connected Nightly Host's command until browser pairing succeeds", async () => {
    const fixture = createFixtureClient({ latencyMs: 0, script: false });
    const snapshot = await fixture.snapshot();
    fixture.dispose();
    const createPairCode = vi
      .fn(async () => ({ code: "NEW-CODE", expiresAt: Date.now() + 600_000 }))
      .mockRejectedValueOnce(new Error("Unavailable"));
    render(
      <Harness
        clientPatch={{
          snapshot: async () => ({ ...snapshot, host: { ...snapshot.host, version: "1.2.3-nightly.4" } }),
          createPairCode,
          getRemoteAccess: async () => makeRemoteStatus(),
        }}
      >
        <WebLanQrPairCard />
      </Harness>,
    );
    const generate = await screen.findByRole("button", { name: "Generate pairing QR" });
    await waitFor(() => expect(generate.hasAttribute("disabled")).toBe(false));
    fireEvent.click(generate);
    expect(await screen.findByText("ramulus-nightly host pair")).toBeTruthy();
    fireEvent.click(generate);
    expect(await screen.findByText("NEW-CODE")).toBeTruthy();
    expect(screen.queryByText("ramulus-nightly host pair")).toBeNull();
  });

  it("renders One-Click Web/LAN QR Pairing Card with filtered selectable URLs, live QR code, single Regenerate action, and resilient clipboard fallback", async () => {
    const createPairSpy = vi.fn(async () => ({
      code: "PAIR-998877",
      expiresAt: Date.now() + 10 * 60_000,
    }));
    const status = makeRemoteStatus({
      lan: {
        listenHost: "0.0.0.0",
        port: 4317,
        lanIps: ["192.168.1.42", "198.18.0.1", "100.102.128.85"],
        suggestedHttpUrls: ["http://192.168.1.42:4317", "http://198.18.0.1:4317", "http://100.102.128.85:4317"],
      },
    });

    const { container } = render(
      <Harness
        clientPatch={{
          baseUrl: "http://127.0.0.1:4317",
          getRemoteAccess: vi.fn(async () => status),
          createPairCode: createPairSpy,
        }}
      >
        <WebLanQrPairCard />
      </Harness>,
    );

    // Selectable LAN & Tailscale URL pills appear, while proxy fake-IP (198.18.0.1) and loopback (127.0.0.1) are excluded
    const lanPill = await screen.findByRole("button", { name: "http://192.168.1.42:4317" });
    const tsPill = screen.getByRole("button", { name: "http://100.102.128.85:4317" });
    expect(lanPill.getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("button", { name: "http://198.18.0.1:4317" })).toBeNull();
    expect(screen.queryByRole("button", { name: "http://127.0.0.1:4317" })).toBeNull();

    // 1-click generate QR pairing code
    fireEvent.click(screen.getByRole("button", { name: "Generate pairing QR" }));
    await waitFor(() => expect(createPairSpy).toHaveBeenCalledTimes(1));

    expect(container.querySelector("svg.qr-svg")).not.toBeNull();
    expect(screen.getByText("http://192.168.1.42:4317/pair#PAIR-998877")).toBeTruthy();
    expect(screen.getAllByText(/Expires in/i).length).toBeGreaterThan(0);
    // Only ONE Regenerate button exists (no duplicate header button)
    expect(screen.getAllByRole("button", { name: "Regenerate" })).toHaveLength(1);

    // Switching origin updates the pair URL immediately
    fireEvent.click(tsPill);
    expect(screen.getByText("http://100.102.128.85:4317/pair#PAIR-998877")).toBeTruthy();

    // Clipboard writeText rejection falls back cleanly to execCommand("copy") without raw DOMException banner
    const origClipboard = navigator.clipboard;
    const origExecDesc = Object.getOwnPropertyDescriptor(document, "execCommand");
    const execSpy = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", { value: execSpy, configurable: true, writable: true });
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: vi.fn(async () => {
          throw new DOMException("Write permission denied.", "NotAllowedError");
        }),
      },
      configurable: true,
    });
    try {
      fireEvent.click(screen.getByRole("button", { name: "Copy pairing link" }));
      await waitFor(() => expect(execSpy).toHaveBeenCalledWith("copy"));
      expect(screen.queryByText(/Write permission denied/i)).toBeNull();
      expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy();

      // If both Clipboard API and execCommand fail, show localized guidance instead of raw DOMException
      execSpy.mockReturnValueOnce(false);
      fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
      expect(await screen.findByText(/Could not write to clipboard/i)).toBeTruthy();
      expect(screen.queryByText(/Write permission denied/i)).toBeNull();
    } finally {
      Object.defineProperty(navigator, "clipboard", { value: origClipboard, configurable: true });
      if (origExecDesc) Object.defineProperty(document, "execCommand", origExecDesc);
      else Reflect.deleteProperty(document, "execCommand");
    }
  });

  it("suppresses false localhost-only warning while /api/remote-access is in flight and hydrates cached origins on frame 0 across remounts", async () => {
    let resolveRemote!: (status: RemoteAccessStatus) => void;
    const pendingRemote = new Promise<RemoteAccessStatus>((resolve) => {
      resolveRemote = resolve;
    });
    const getRemoteSpy = vi.fn(async () => pendingRemote);

    const rawClient = createFixtureClient({ latencyMs: 0, script: false });
    const client = Object.assign(rawClient, {
      baseUrl: "http://127.0.0.1:4317",
      getRemoteAccess: getRemoteSpy,
    });
    const store = createHostStore(client, { reconnectDelayMs: 10 });
    const ui = createUiStore(null);
    store.start();

    function Wrapper({ show }: { show: boolean }) {
      function Inner() {
        const overlays = useOverlays();
        const api = createShellApi({
          ui,
          host: store,
          overlays,
          platform: { ...webPlatform(), kind: "desktop" },
          dests: { workbench: workbenchDest() } as ShellApi["dests"],
          t: (k, values) => translate(testI18n, k, values),
          actions: createWorkbenchActions,
        });
        return (
          <ShellContext.Provider value={api}>
            <div className="set-stage">{show ? <WebLanQrPairCard /> : null}</div>
            <OverlayLayer />
          </ShellContext.Provider>
        );
      }
      return (
        <I18nProvider i18n={testI18n}>
          <HostProvider store={store}>
            <UiContext.Provider value={ui}>
              <OverlayProvider>
                <Inner />
              </OverlayProvider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>
      );
    }

    try {
      const { rerender } = render(<Wrapper show />);
      await waitFor(() => expect(getRemoteSpy).toHaveBeenCalledTimes(1));

      // While getRemoteAccess is in flight, never flash the amber localhost-only warning or 127.0.0.1 pill
      const detecting = { name: "Detecting reachable addresses…" };
      expect(screen.getByRole("progressbar", detecting)).toBeTruthy();
      expect(screen.queryByText(detecting.name)).toBeNull();
      expect(screen.queryByText(/Only localhost \(127\.0\.0\.1\)/i)).toBeNull();
      expect(screen.queryByRole("button", { name: /127\.0\.0\.1:4317/ })).toBeNull();

      // Resolve with reachable LAN + Tailscale addresses -> pills appear, still no warning
      resolveRemote(
        makeRemoteStatus({
          lan: {
            listenHost: "0.0.0.0",
            port: 4317,
            lanIps: ["192.168.1.22", "100.102.128.85"],
            suggestedHttpUrls: ["http://192.168.1.22:4317", "http://100.102.128.85:4317"],
          },
        }),
      );
      expect(await screen.findByRole("button", { name: "http://192.168.1.22:4317" })).toBeTruthy();
      expect(screen.queryByRole("progressbar", detecting)).toBeNull();
      expect(screen.queryByText(/Only localhost \(127\.0\.0\.1\)/i)).toBeNull();

      // Unmount and remount (simulating switching Settings tabs) -> renders cached origins synchronously on frame 0!
      rerender(<Wrapper show={false} />);
      rerender(<Wrapper show />);
      expect(screen.getByRole("button", { name: "http://192.168.1.22:4317" })).toBeTruthy();
      expect(screen.queryByRole("progressbar", detecting)).toBeNull();
      expect(screen.queryByText(/Only localhost \(127\.0\.0\.1\)/i)).toBeNull();
      expect(getRemoteSpy).toHaveBeenCalledTimes(1);
    } finally {
      store.stop();
      rawClient.dispose();
    }
  });

  it("shows the localhost-only hint once /api/remote-access confirms no reachable LAN or Tailscale origins", async () => {
    const loopbackOnly = makeRemoteStatus({
      config: {
        ...makeRemoteStatus().config,
        lanEnabled: false,
        lanOrigin: null,
        tailscaleOrigin: null,
      },
      lan: {
        listenHost: "127.0.0.1",
        port: 4317,
        lanIps: [],
        suggestedHttpUrls: [],
      },
    });

    render(
      <Harness
        clientPatch={{
          baseUrl: "http://127.0.0.1:4317",
          getRemoteAccess: vi.fn(async () => loopbackOnly),
        }}
      >
        <WebLanQrPairCard />
      </Harness>,
    );

    expect(await screen.findByText(/Only localhost \(127\.0\.0\.1\)/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "http://127.0.0.1:4317" })).toBeTruthy();
  });

  it("supports 1-click Self-Hosted Relay auto-provisioning with optional enrollment key", async () => {
    let currentStatus = makeRemoteStatus({
      config: {
        ...makeRemoteStatus().config,
        relayMode: "self_hosted",
        relayUrl: null,
        relayConfigured: false,
      },
    });
    const provisionSpy = vi.fn(async (input) => {
      currentStatus = {
        ...currentStatus,
        config: {
          ...currentStatus.config,
          relayMode: input.relayMode,
          relayUrl: input.relayUrl ?? "wss://relay.ramulus.app",
          relayConfigured: true,
        },
        relay: {
          state: "connected",
          connected: true,
          error: null,
          hostId: "host-local-99",
          hostPublicKey: "K".repeat(43),
          webAppUrl: "https://relay.team.example/invite",
        },
      };
      return currentStatus;
    });

    render(
      <Harness
        clientPatch={{
          getRemoteAccess: vi.fn(async () => currentStatus),
          provisionRelay: provisionSpy,
        }}
      >
        <RemoteAccessCard />
      </Harness>,
    );

    const urlInput = await screen.findByLabelText("Self-hosted Relay URL");
    fireEvent.change(urlInput, { target: { value: "wss://relay.team.example" } });
    fireEvent.change(screen.getByLabelText("Enrollment key (optional)"), { target: { value: "team-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Auto-register & connect" }));

    await waitFor(() =>
      expect(provisionSpy).toHaveBeenCalledWith({
        relayMode: "self_hosted",
        relayUrl: "wss://relay.team.example",
        enrollmentKey: "team-secret",
      }),
    );
    expect(await screen.findByText("Relay configured")).toBeTruthy();
  });

  it("shows Tailscale HTTPS Serve command and 1-click enable inside Advanced network when Tailscale is running without Serve", async () => {
    let currentStatus = makeRemoteStatus({
      tailscale: {
        installed: true,
        running: true,
        dnsName: "studio.tail99.ts.net",
        suggestedOrigin: null,
        httpsServeActive: false,
        recommendedServePort: 8444,
        recommendedServeCommand: "tailscale serve --bg --https=8444 http://127.0.0.1:4317",
      },
    });
    const enableServeSpy = vi.fn(async () => {
      currentStatus = {
        ...currentStatus,
        config: { ...currentStatus.config, tailscaleOrigin: "https://studio.tail99.ts.net:8444" },
        tailscale: {
          installed: true,
          running: true,
          dnsName: "studio.tail99.ts.net",
          suggestedOrigin: "https://studio.tail99.ts.net:8444",
          httpsServeActive: true,
        },
      };
      return currentStatus;
    });

    render(
      <Harness
        clientPatch={{
          getRemoteAccess: vi.fn(async () => currentStatus),
          enableTailscaleServe: enableServeSpy,
        }}
      >
        <RemoteAccessCard />
      </Harness>,
    );

    expect((await screen.findAllByText("HTTPS Serve off")).length).toBeGreaterThanOrEqual(1);
    fireEvent.click(screen.getByText("Advanced network"));
    expect(await screen.findByText("tailscale serve --bg --https=8444 http://127.0.0.1:4317")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Enable Tailscale HTTPS" }));
    await waitFor(() => expect(enableServeSpy).toHaveBeenCalledTimes(1));
    expect((await screen.findAllByText("HTTPS Serve active")).length).toBeGreaterThanOrEqual(1);
  });

  it("continues polling across multiple ticks while Relay transitions connecting -> connected", async () => {
    vi.useFakeTimers();
    try {
      let pollCount = 0;
      const getRemoteAccess = vi.fn(async () => {
        pollCount += 1;
        if (pollCount <= 2) {
          return makeRemoteStatus({
            config: {
              ...makeRemoteStatus().config,
              relayMode: "official",
              relayUrl: "wss://relay.ramulus.app",
              relayConfigured: true,
            },
            relay: {
              state: "connecting",
              connected: false,
              error: null,
              hostId: "host-local-99",
              hostPublicKey: "K".repeat(43),
            },
          });
        }
        return makeRemoteStatus({
          config: {
            ...makeRemoteStatus().config,
            relayMode: "official",
            relayUrl: "wss://relay.ramulus.app",
            relayConfigured: true,
          },
          relay: {
            state: "connected",
            connected: true,
            error: null,
            hostId: "host-local-99",
            hostPublicKey: "K".repeat(43),
            edgeRegion: "SJC",
            edgeRttMs: 28,
          },
        });
      });

      render(
        <Harness
          clientPatch={{
            getRemoteAccess,
          }}
        >
          <RemoteAccessCard />
        </Harness>,
      );

      // Initial mount load (poll 1: connecting) after fixture store connects live
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(getRemoteAccess).toHaveBeenCalledTimes(1);

      // Tick 1 -> poll 2 still returns "connecting" (pollActive stays true; must reschedule!)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1250);
      });
      expect(getRemoteAccess).toHaveBeenCalledTimes(2);

      // Tick 2 -> poll 3 returns "connected" and stops polling
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1250);
      });
      expect(getRemoteAccess).toHaveBeenCalledTimes(3);

      // No further polling once settled in "connected"
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(getRemoteAccess).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Pure-JS QR decoder fallback (Safari/iOS WebKit & Firefox safe)", () => {
  function rasterizeMatrix(value: string, scale = 4, quietZone = 4) {
    const qr = encodeQrMatrix(value);
    const dim = (qr.size + quietZone * 2) * scale;
    const rgba = new Uint8ClampedArray(dim * dim * 4);
    for (let y = 0; y < dim; y++) {
      const mr = Math.floor(y / scale) - quietZone;
      for (let x = 0; x < dim; x++) {
        const mc = Math.floor(x / scale) - quietZone;
        const dark = mr >= 0 && mr < qr.size && mc >= 0 && mc < qr.size && Boolean(qr.modules[mr]?.[mc]);
        const v = dark ? 16 : 250;
        const off = (y * dim + x) * 4;
        rgba[off] = v;
        rgba[off + 1] = v;
        rgba[off + 2] = v;
        rgba[off + 3] = 255;
      }
    }
    return { rgba, width: dim, height: dim };
  }

  it("decodes both short LAN pair URLs and long multi-route invite tokens in pure JS without BarcodeDetector", () => {
    const pairUrl = "http://192.168.1.42:4317/pair#AbCdEf123456";
    const img1 = rasterizeMatrix(pairUrl, 4, 4);
    expect(decodeQrFromImageData(img1.rgba, img1.width, img1.height)).toBe(pairUrl);

    const longInvite = `ramulus-invite:${"eyJ2IjoxLCJob3N0SWQiOiJob3N0LTEiLCJyb3V0ZXMiOlt7ImtpbmQiOiJsYW4ifV19".repeat(3)}`;
    const img2 = rasterizeMatrix(longInvite, 4, 4);
    expect(decodeQrFromImageData(img2.rgba, img2.width, img2.height)).toBe(longInvite);
  });

  it("reads text invite files and never crashes on empty/unsupported blobs", async () => {
    const textFile = new File(["ramulus-invite:abc123"], "invite.txt", { type: "text/plain" });
    await expect(decodeQrFromFile(textFile)).resolves.toEqual({
      ok: true,
      value: "ramulus-invite:abc123",
      engine: "text",
    });

    expect(decodeQrFromImageData(new Uint8ClampedArray(16), 2, 2)).toBeNull();
  });
});
