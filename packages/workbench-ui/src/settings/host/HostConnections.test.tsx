import {
  createHostStore,
  encodeHostInvitation,
  encodeHostInvitationDeepLink,
  type HostDirectory,
  type HostSourceSummary,
  type InspectedInvitation,
} from "@ramulus/client";
import type { CloudBindingStatus, HostInvitation, HostMaintenanceCommand, HostMaintenanceStatus } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import { resetCloudAccountStateForTest } from "../../model/use-cloud-account.ts";
import { type WebAppInstallState, type WorkbenchPlatform, webPlatform } from "../../platform.ts";
import { createShellApi, type ShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import { buildDeviceEnvironment, DeviceEnvironmentContext } from "../../shell/environment.ts";
import { createUiStore, UiContext } from "../../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../../ui/overlays.tsx";
import { createWorkbenchActions } from "../../workbench/actions.tsx";
import { workbenchDest } from "../../workbench/index.tsx";
import { maybePromptPostBindReachability } from "./CloudSignInDialog.tsx";
import {
  AuthorizedDevices,
  formatPublicKeyFingerprint,
  HostConnections,
  openPairRemoteHostDialog,
  PairHostFlow,
  PeerHostsSection,
} from "./HostConnections.tsx";

afterEach(() => {
  cleanup();
  resetCloudAccountStateForTest();
  vi.restoreAllMocks();
});

const testI18n = createI18n("en");

const SAMPLE_SECRET = "A".repeat(43);

function makeSampleInvitation(overrides?: Partial<HostInvitation>): HostInvitation {
  return {
    id: "inv-1",
    code: SAMPLE_SECRET,
    hostId: "host-a",
    dataEpoch: "epoch-1",
    publicKey: "MCowBQYDK2VwAyEAabcd1234EFGH5678ijkl9012MNOP3456qrst7890",
    routes: [
      { kind: "lan", origin: "https://192.168.1.42:4317" },
      { kind: "tailscale", origin: "https://mac-studio.tail.ts.net:4317" },
    ],
    expiresAt: Date.now() + 10 * 60_000,
    ...overrides,
  };
}

function makeSource(
  overrides: Partial<HostSourceSummary> & Pick<HostSourceSummary, "key" | "name">,
): HostSourceSummary {
  return {
    reference: overrides.key,
    host: { id: overrides.key, name: overrides.name ?? "Host", kind: "remote", status: "online", version: "1.4.2" },
    local: false,
    enabled: true,
    path: "lan",
    publicKey: "MCowBQYDK2VwAyEAabcd1234EFGH5678ijkl9012MNOP3456qrst7890",
    routeEndpoints: [
      { kind: "lan", origin: "https://192.168.1.42:4317" },
      { kind: "tailscale", origin: "https://mac-studio.tail.ts.net:4317" },
      { kind: "relay", origin: "wss://relay.ramulus.app" },
    ],
    observations: [
      { kind: "lan", status: "reachable", checkedAt: 1_700_000_000_000, rttMs: 14 },
      { kind: "tailscale", status: "reachable", checkedAt: 1_700_000_000_000, rttMs: 42 },
    ],
    observedAt: 1_700_000_000_000,
    capabilities: ["read", "operate"],
    authorization: {
      device: "iPhone 16 Pro",
      expiresAt: Date.now() + 12 * 86_400_000,
      scope: "selected_workspaces",
      workspaces: 2,
    },
    paths: ["lan", "tailscale", "relay"],
    mode: "auto",
    connection: "live",
    error: null,
    rttMs: 14,
    ...overrides,
  };
}

function makeDirectory(overrides?: Partial<HostDirectory>): HostDirectory {
  return {
    add: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    connect: vi.fn(async () => {}),
    setMode: vi.fn(async () => {}),
    setAlias: vi.fn(async () => {}),
    recheck: vi.fn(async () => {}),
    commandOn: vi.fn(),
    recoverOn: vi.fn(async () => null),
    executors: vi.fn(() => []),
    clientForHost: vi.fn(),
    sourceForWorkspace: vi.fn(),
    sourceForProject: vi.fn(),
    ...overrides,
  };
}

function Harness({
  directory,
  platform,
  sources,
  clientPatch,
  onApi,
  children,
}: {
  directory?: HostDirectory;
  platform?: WorkbenchPlatform;
  sources?: HostSourceSummary[];
  clientPatch?: Partial<ReturnType<typeof createFixtureClient>>;
  onApi?: (api: ShellApi) => void;
  children: React.ReactNode;
}) {
  const rawClient = createFixtureClient({ latencyMs: 0, script: false });
  const client = clientPatch ? Object.assign(rawClient, clientPatch) : rawClient;
  const baseStore = createHostStore(client, { reconnectDelayMs: 10 });
  const origGetState = baseStore.getState.bind(baseStore);
  let lastBase: ReturnType<typeof origGetState> | null = null;
  let lastMerged: ReturnType<typeof origGetState> | null = null;
  const store = Object.assign(baseStore, {
    ...(directory ? { directory } : {}),
    ...(sources
      ? {
          getState: () => {
            const cur = origGetState();
            if (cur === lastBase && lastMerged) return lastMerged;
            lastBase = cur;
            lastMerged = { ...cur, hostSources: sources };
            return lastMerged;
          },
        }
      : {}),
  });
  const ui = createUiStore(null);

  useEffect(() => {
    baseStore.start();
    return () => {
      baseStore.stop();
      rawClient.dispose();
    };
  }, [baseStore, rawClient]);

  function Inner() {
    const overlays = useOverlays();
    const api = createShellApi({
      ui,
      host: store,
      overlays,
      platform: platform ?? webPlatform(),
      dests: { workbench: workbenchDest() } as ShellApi["dests"],
      t: (k, values) => translate(testI18n, k, values),
      actions: createWorkbenchActions,
    });
    useEffect(() => {
      onApi?.(api);
    }, [api]);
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

describe("account access after binding", () => {
  it.each(["relay", "lan", "recover", "lan-retry"])(
    "only applies the confirmed %s choice and remembers it",
    async (choice) => {
      const client = createFixtureClient({ latencyMs: 0, script: false });
      try {
        await client.updateRemoteAccess!({ lanEnabled: false });
        const lan = choice.startsWith("lan");
        const status: CloudBindingStatus = {
          enabled: true,
          bound: true,
          user: null,
          controlPlaneUrl: null,
          entitlements: null,
          entitlementsValid: false,
          entitlementsSource: "none",
          boundAt: 1,
          lastHeartbeatAt: 1,
          lastError: null,
        };
        const refreshCloudAccount = vi.fn(async () => status);
        if (choice === "lan-retry")
          refreshCloudAccount.mockResolvedValueOnce({ ...status, heartbeatFailure: "network" });
        const provision = vi.fn(client.provisionRelay!);
        const update = vi.fn(client.updateRemoteAccess!);
        let api!: ShellApi;
        render(
          <Harness
            onApi={(next) => {
              api = next;
            }}
            clientPatch={{
              refreshCloudAccount,
              listCloudAccountHosts: async () => [
                {
                  hostId: api.host.getState().host!.id,
                  hostPublicKey: "test",
                  name: "This Host",
                  platform: "linux",
                  version: "1",
                  dataEpoch: "epoch",
                  online: true,
                  boundAt: 1,
                  lastSeenAt: 1,
                  relayEdge: null,
                  routes: lan
                    ? [{ kind: "lan", origin: "http://192.168.1.2:4317" }]
                    : [
                        {
                          kind: "relay",
                          origin: "wss://relay.ramulus.app",
                          hostPublicKey: "key",
                          accessToken: "token",
                        },
                      ],
                },
              ],
              getRemoteAccess: client.getRemoteAccess!,
              provisionRelay: provision,
              updateRemoteAccess: update,
            }}
          >
            <div />
          </Harness>,
        );
        await act(async () => {
          expect(await maybePromptPostBindReachability(api)).toBe(true);
        });
        expect(provision).not.toHaveBeenCalled();
        if (choice === "recover") {
          provision.mockImplementationOnce(async (input) => {
            const next = await client.provisionRelay!(input);
            return { ...next, relay: { ...next.relay!, state: "error", connected: false } };
          });
        }
        await waitFor(() => expect(api.host.getState().host?.id).toBeTruthy());
        if (lan) fireEvent.click(await screen.findByText("Enable Local Network (LAN) only"));
        fireEvent.click(await screen.findByText("Enable & finish"));
        if (lan) {
          await waitFor(() => expect(update).toHaveBeenCalledWith({ lanEnabled: true, declineRelaySetup: true }));
          expect(provision).not.toHaveBeenCalled();
          if (choice === "lan-retry") {
            expect(screen.queryByText("Local Network (LAN) enabled")).toBeNull();
            fireEvent.click(await screen.findByRole("button", { name: "Check again" }));
          }
          expect(await screen.findByText("Local Network (LAN) enabled")).toBeTruthy();
          expect(update).toHaveBeenCalledTimes(1);
          await client.updateRemoteAccess!({ lanEnabled: false });
        } else {
          await waitFor(() => expect(provision).toHaveBeenCalledWith({ relayMode: "official", onlyIfPending: true }));
          if (choice === "recover") {
            fireEvent.click(await screen.findByRole("button", { name: "Check again" }));
          }
          expect(await screen.findByText("Official Encrypted Relay enabled")).toBeTruthy();
          expect(provision).toHaveBeenCalledTimes(1);
          await client.updateRemoteAccess!({ relayMode: "off" });
        }
        expect(await maybePromptPostBindReachability(api)).toBe(false);
      } finally {
        client.dispose();
      }
    },
  );
});

describe("formatPublicKeyFingerprint", () => {
  it("strips the constant Ed25519 SPKI header so distinct keys yield distinct 4-char chunked fingerprints", () => {
    const fpA = formatPublicKeyFingerprint("MCowBQYDK2VwAyEAaaaa1111bbbb2222cccc3333");
    const fpB = formatPublicKeyFingerprint("MCowBQYDK2VwAyEAzzzz9999yyyy8888xxxx7777");
    expect(fpA).toBe("AAAA · 1111 · BBBB · 2222");
    expect(fpB).toBe("ZZZZ · 9999 · YYYY · 8888");
    expect(fpA).not.toBe(fpB);
    expect(formatPublicKeyFingerprint("  ")).toBe("—");
  });
});

describe("HostConnections Fleet Cards, Detail Sheet & per-Host concurrency", () => {
  it("labels direct application traffic separately from the standby Relay and offers a per-Host opt-out", async () => {
    const source = makeSource({
      key: "desk",
      name: "Studio",
      path: "relay",
      directState: "active",
      allowNatTraversal: true,
      observations: [{ kind: "relay", status: "reachable", checkedAt: Date.now(), rttMs: 1650 }],
    });
    const setNatTraversal = vi.fn(async () => {});
    render(
      <Harness directory={makeDirectory({ setNatTraversal })} sources={[source]}>
        <HostConnections active={source} sources={[source]} select={vi.fn()} />
      </Harness>,
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Inspect Studio" })[0]!);
    const sheet = await screen.findByRole("dialog", { name: "Studio" });
    expect(sheet.querySelector(".host-sheet-metrics")?.textContent).toContain("Direct");
    expect(sheet.querySelector('.host-route-card[data-route="direct"].is-active')).toBeTruthy();
    expect(sheet.querySelector('.host-route-card[data-route="relay"].is-active')).toBeNull();
    expect(sheet.querySelector('.host-route-card[data-route="relay"]')?.textContent).toContain("Standby");
    expect(within(sheet).getByText("1650ms")).toBeTruthy();
    fireEvent.click(within(sheet).getByRole("switch", { name: "Allow direct connections through NAT" }));
    await waitFor(() => expect(setNatTraversal).toHaveBeenCalledWith("desk", false));
  });

  it("shows direct P2P failure diagnostics and 1-tap Retry direct in Host Detail Sheet", async () => {
    const retryDirect = vi.fn(async () => {});
    const source = makeSource({
      key: "desk",
      name: "Studio",
      path: "relay",
      paths: ["relay"],
      directState: "unavailable",
      directDiagnostics: {
        state: "unavailable",
        reason: "nat_blocked",
        relayRttMs: 145,
        retryAt: Date.now() + 60_000,
        attemptCount: 2,
      },
      allowNatTraversal: true,
      observations: [{ kind: "relay", status: "reachable", checkedAt: Date.now(), rttMs: 145 }],
    });
    render(
      <Harness directory={makeDirectory({ retryDirect })} sources={[source]}>
        <HostConnections active={source} sources={[source]} select={vi.fn()} />
      </Harness>,
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Inspect Studio" })[0]!);
    const sheet = await screen.findByRole("dialog", { name: "Studio" });
    const directCard = sheet.querySelector<HTMLElement>('.host-route-card[data-route="direct"]');
    expect(directCard).toBeTruthy();
    expect(directCard?.textContent).toContain("Blocked by firewall or symmetric NAT");
    fireEvent.click(within(directCard!).getByRole("button", { name: "Retry direct" }));
    await waitFor(() => expect(retryDirect).toHaveBeenCalledWith("desk"));
  });

  it("defaults to idle updates for the selected Web Host and submits only the confirmed operation", async () => {
    const active = makeSource({ key: "active", name: "Laptop" });
    const target = makeSource({
      key: "studio",
      name: "Studio",
      capabilities: ["read", "admin"],
      authorization: { device: "Browser", expiresAt: Date.now() + 86_400_000, scope: "full", workspaces: 1 },
    });
    const id = "670d421c-15a7-4ed5-8ad4-d66263b9bc2d";
    const update = { action: "update", version: "1.5.0", mode: "idle" } as const;
    const impact = { activeAgents: 0, pendingAgents: 0, busyJobs: 1, agents: [] };
    const baseline: HostMaintenanceStatus = {
      protocol: 1,
      version: "1.4.2",
      source: "npm",
      state: "running",
      issue: null,
      checkedAt: null,
      update: null,
      previousVersion: null,
      activity: impact,
      operation: null,
    };
    const maintenance = vi.fn(async (command: HostMaintenanceCommand): Promise<HostMaintenanceStatus> => {
      if (command.type === "status") return baseline;
      if (command.type === "check") {
        return { ...baseline, checkedAt: Date.now(), update: { kind: "download", version: update.version } };
      }
      if (command.type === "review") {
        return { ...baseline, review: { ...update, id, impact, expiresAt: Date.now() + 90_000 } };
      }
      return { ...baseline, state: "busy", operation: { ...update, id, phase: "verifying", updatedAt: Date.now() } };
    });
    const client = Object.assign(createFixtureClient({ latencyMs: 0, script: false }), { maintenance });
    const directory = makeDirectory({ clientForHost: (key) => (key === target.key ? client : undefined) });
    const sources = [active, target];
    try {
      render(
        <Harness directory={directory} sources={sources}>
          <HostConnections active={active} sources={sources} select={vi.fn()} />
        </Harness>,
      );
      expect(maintenance).not.toHaveBeenCalled();
      fireEvent.click(screen.getAllByRole("button", { name: "Inspect Studio" })[0]!);
      fireEvent.click(await screen.findByRole("button", { name: "Check for updates" }));
      fireEvent.click(await screen.findByRole("button", { name: "Update" }));
      expect(await screen.findByText("1 background job")).toBeTruthy();
      expect(maintenance.mock.calls.map(([command]) => command)).toEqual([
        { type: "status" },
        { type: "check" },
        { type: "review", ...update },
      ]);
      fireEvent.click(screen.getByRole("button", { name: "Confirm this change" }));
      expect(await screen.findByText(/Update Host to v1\.5\.0 · Verifying the package/)).toBeTruthy();
      expect(maintenance.mock.calls[3]?.[0]).toEqual({ type: "apply", id });
      expect(screen.queryByRole("button", { name: "Restart" })).toBeNull();
    } finally {
      client.dispose();
      sessionStorage.removeItem("ramulus.maintenance.studio");
    }
  });

  it("renders Fleet Cards with per-Host busy locks, opens Host Detail Sheet with .seg mode picker, route diagnostics matrix, alias editing & safe Forget", async () => {
    let resolveHostA!: () => void;
    const connectSpy = vi.fn(
      (key: string) =>
        new Promise<void>((resolve) => {
          if (key === "host-a") resolveHostA = resolve;
          else resolve();
        }),
    );
    const setModeSpy = vi.fn(async () => {});
    const setAliasSpy = vi.fn(async () => {});
    const recheckSpy = vi.fn(async () => {});
    const removeSpy = vi.fn(async () => {});
    const selectSpy = vi.fn();

    const directory = makeDirectory({
      connect: connectSpy,
      setMode: setModeSpy,
      setAlias: setAliasSpy,
      recheck: recheckSpy,
      remove: removeSpy,
    });

    const hostA = makeSource({
      key: "host-a",
      name: "Mac Studio",
      alias: "Studio Pro",
      path: "tailscale",
      rttMs: 42,
    });
    const hostB = makeSource({
      key: "host-b",
      name: "Debian Tablet",
      path: "relay",
      rttMs: 185,
      observations: [{ kind: "relay", status: "reachable", checkedAt: 1_700_000_000_000, rttMs: 185 }],
    });

    const { container } = render(
      <Harness directory={directory} sources={[hostA, hostB]}>
        <HostConnections active={hostA} sources={[hostA, hostB]} select={selectSpy} />
      </Harness>,
    );

    // Keep the list focused on machine identity. Route measurements belong in details.
    expect(container.querySelector("select")).toBeNull();
    expect(screen.getByText("Studio Pro")).toBeTruthy();
    expect(screen.getByText("Mac Studio")).toBeTruthy();
    expect(screen.queryByText("42ms")).toBeNull();
    expect(screen.queryByText("185ms")).toBeNull();

    // Per-Host concurrency lock: clicking Disconnect on Host A disables ONLY Host A's button; Host B stays clickable!
    const disconnectButtons = screen.getAllByRole("button", { name: /^Disconnect$/i });
    expect(disconnectButtons).toHaveLength(2);
    const hostABtn = disconnectButtons[0]!;
    const hostBBtn = disconnectButtons[1]!;

    fireEvent.click(hostABtn);
    expect(connectSpy).toHaveBeenCalledWith("host-a", false);
    expect(hostABtn.hasAttribute("disabled")).toBe(true);
    expect(hostBBtn.hasAttribute("disabled")).toBe(false);

    fireEvent.click(hostBBtn);
    expect(connectSpy).toHaveBeenCalledWith("host-b", false);

    await act(async () => {
      resolveHostA();
    });
    expect(hostABtn.hasAttribute("disabled")).toBe(false);

    // Tapping Host A card opens the dedicated Host Detail Sheet (.set-sheet)
    fireEvent.click(screen.getAllByRole("button", { name: "Inspect Studio Pro" })[0]!);
    const sheet = await screen.findByRole("dialog", { name: "Studio Pro" });
    expect(sheet.classList.contains("set-sheet")).toBe(true);
    expect(sheet.textContent).toContain("42ms");

    // Uses segmented control (.seg) for route mode and switches to Relay
    const seg = sheet.querySelector("fieldset.seg");
    expect(seg).toBeTruthy();
    expect(sheet.querySelector("select")).toBeNull();
    const relaySegBtn = Array.from(seg!.querySelectorAll("button")).find((b) => /Relay/i.test(b.textContent ?? ""));
    expect(relaySegBtn).toBeTruthy();
    fireEvent.click(relaySegBtn!);
    expect(setModeSpy).toHaveBeenCalledWith("host-a", "relay");

    // Shows ALL configured routes (LAN 14ms, Tailscale 42ms active, AND unprobed Relay "Not tested yet") + endpoint origins
    expect(within(sheet).getByText("14ms")).toBeTruthy();
    expect(within(sheet).getByText("42ms")).toBeTruthy();
    expect(within(sheet).getByText("Not tested yet")).toBeTruthy();
    expect(within(sheet).getByText("https://192.168.1.42:4317")).toBeTruthy();
    expect(within(sheet).getByText("wss://relay.ramulus.app")).toBeTruthy();

    // Shows accurate device authorization expiry (NOT invite expiry) & formatted public key fingerprint
    expect(within(sheet).getByText(/Device authorization valid until/i)).toBeTruthy();
    expect(within(sheet).getByText("ABCD · 1234 · EFGH · 5678")).toBeTruthy();

    // Edit & save local alias
    const aliasInput = within(sheet).getByLabelText("Local alias");
    fireEvent.change(aliasInput, { target: { value: "Home Studio" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(setAliasSpy).toHaveBeenCalledWith("host-a", "Home Studio"));

    // Dispatching ramulus:settings-back closes the Host Detail Sheet cleanly and prevents bubbling to Settings root
    const backEv = new CustomEvent("ramulus:settings-back", { cancelable: true });
    act(() => {
      window.dispatchEvent(backEv);
    });
    expect(backEv.defaultPrevented).toBe(true);
    expect(screen.queryByRole("dialog", { name: "Studio Pro" })).toBeNull();

    // Re-open detail sheet via Forget Host test and confirm it selects remaining Host B (never hardcoded "local")
    fireEvent.click(screen.getAllByRole("button", { name: "Inspect Studio Pro" })[0]!);
    const sheetAgain = await screen.findByRole("dialog", { name: "Studio Pro" });
    fireEvent.click(within(sheetAgain).getByRole("button", { name: "Forget Host" }));
    const confirmBtns = await screen.findAllByRole("button", { name: "Forget Host" });
    fireEvent.click(confirmBtns.at(-1)!);
    await waitFor(() => expect(removeSpy).toHaveBeenCalledWith("host-a"));
    await waitFor(() => expect(selectSpy).toHaveBeenCalledWith("host-b"));
  });

  it("uses the My Hosts switch to revoke permission without another dialog", async () => {
    let allowed = true;
    const setEnabled = vi.fn(async (value: boolean) => {
      allowed = value;
    });
    const platform: WorkbenchPlatform = {
      ...webPlatform(),
      kind: "mobile",
      remoteHosts: {
        aiSharing: { decision: () => allowed, setEnabled },
        inspect: vi.fn(),
        pair: vi.fn(),
        pending: () => null,
        pendingRotation: () => null,
        resume: vi.fn(),
        discardPending: vi.fn(),
        rotate: vi.fn(),
      },
    };
    const source = makeSource({ key: "studio", name: "Studio" });
    render(
      <Harness directory={makeDirectory()} platform={platform} sources={[source]}>
        <HostConnections active={source} sources={[source]} select={vi.fn()} />
      </Harness>,
    );
    const control = await screen.findByRole("switch", { name: "Allow AI sharing" });
    expect(control.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(control);
    await waitFor(() => expect(control.getAttribute("aria-checked")).toBe("false"));
    expect(setEnabled).toHaveBeenCalledWith(false);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    ["Not authorized", "not_granted", "new invitation", null],
    ["Off on Host", "disabled", "Test all routes", null],
    ["No address yet", "allowed", "Test all routes", null],
    ["Denied", "allowed", "Android app permissions", { localNetworkDenied: true }],
    ["Unavailable", "allowed", "same network", {}],
  ] as const)(
    "shows LAN recovery for %s without changing the selected route",
    async (label, lanAccess, hint, failure) => {
      const source = makeSource({
        key: "desk",
        name: "Studio",
        path: "relay",
        paths: failure ? ["lan", "tailscale", "relay"] : ["tailscale", "relay"],
        lanAccess,
        routeEndpoints: [
          ...(failure ? [{ kind: "lan" as const, origin: "http://192.168.1.42:4317" }] : []),
          { kind: "relay", origin: "wss://relay.example.org" },
        ],
        observations: failure ? [{ kind: "lan", checkedAt: Date.now(), status: "unavailable", ...failure }] : [],
      });
      const directory = makeDirectory();
      render(
        <Harness directory={directory} sources={[source]}>
          <HostConnections active={source} sources={[source]} select={vi.fn()} />
        </Harness>,
      );
      fireEvent.click(screen.getAllByRole("button", { name: "Inspect Studio" })[0]!);
      const sheet = await screen.findByRole("dialog", { name: "Studio" });
      expect(within(sheet).getByRole("button", { name: "LAN" }).hasAttribute("disabled")).toBe(failure === null);
      const card = sheet.querySelector<HTMLElement>('.host-route-card[data-route="lan"]')!;
      fireEvent.click(within(card).getByText(label));
      expect(card.querySelector(".host-route-guidance")?.textContent).toContain(hint);
      expect(directory.setMode).not.toHaveBeenCalled();
    },
  );

  it("explains a missing Tailscale route without offering an unusable mode or replacing the live grant", async () => {
    const source = makeSource({
      key: "desk",
      name: "Studio",
      path: "relay",
      paths: ["relay"],
      routeEndpoints: [{ kind: "relay", origin: "wss://relay.example.org" }],
      observations: [],
    });
    const directory = makeDirectory();
    const pair = vi.fn();
    const platform: WorkbenchPlatform = {
      ...webPlatform(),
      remoteHosts: {
        inspect: vi.fn(),
        pair,
        pending: () => null,
        pendingRotation: () => null,
        resume: vi.fn(),
        discardPending: vi.fn(),
        rotate: vi.fn(),
      },
    };
    render(
      <Harness directory={directory} platform={platform} sources={[source]}>
        <HostConnections active={source} sources={[source]} select={vi.fn()} />
      </Harness>,
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Inspect Studio" })[0]!);
    const sheet = await screen.findByRole("dialog", { name: "Studio" });
    expect(within(sheet).queryByRole("button", { name: "Tailscale" })).toBeNull();
    const card = sheet.querySelector<HTMLElement>('.host-route-card[data-route="tailscale"][data-status="missing"]')!;
    expect(card.textContent).toContain("Tailscale");
    fireEvent.click(within(card).getByText("No address yet"));
    expect(within(card).getByText(/enable Tailscale HTTPS/)).toBeTruthy();
    fireEvent.click(within(sheet).getByRole("button", { name: "Test all routes" }));
    await waitFor(() => expect(directory.recheck).toHaveBeenCalledWith("desk", { reason: "manual" }));
    expect(directory.setMode).not.toHaveBeenCalled();
    expect(pair).not.toHaveBeenCalled();
  });

  it("renders HostDetailSheet with overview telemetry, labeled header action, stacked multi-origin rows, and copy controls", async () => {
    const connectSpy = vi.fn(async () => {});
    const directory = makeDirectory({ connect: connectSpy });
    const longOrigin = "https://mariah-bible-determines-newspapers.trycloudflare.com";
    const source = makeSource({
      key: "host-multi",
      name: "This Mac",
      path: "tailscale",
      rttMs: 351,
      routeEndpoints: [
        { kind: "lan", origin: "http://192.168.1.22:4317" },
        { kind: "lan", origin: longOrigin },
        { kind: "tailscale", origin: "http://100.102.128.85:4317" },
        { kind: "relay", origin: "wss://relay.ramulus.app" },
      ],
      observations: [
        { kind: "lan", status: "reachable", checkedAt: 1_700_000_000_000, rttMs: 2478 },
        { kind: "tailscale", status: "reachable", checkedAt: 1_700_000_000_000, rttMs: 275 },
        { kind: "relay", status: "reachable", checkedAt: 1_700_000_000_000, rttMs: 2898 },
      ],
      authorization: {
        device: "Paired Phone",
        expiresAt: Date.now() + 30 * 86_400_000,
        scope: "full",
        workspaces: 10,
      },
      capabilities: ["read", "operate", "computer", "dispatch", "admin"],
    });

    render(
      <Harness directory={directory} sources={[source]}>
        <HostConnections active={source} sources={[source]} select={vi.fn()} />
      </Harness>,
    );

    fireEvent.click(screen.getAllByRole("button", { name: "Inspect Mac" })[0]!);
    const sheet = await screen.findByRole("dialog", { name: "Mac" });

    // Header replaces cryptic unlabeled switch with explicit labeled Disconnect button
    expect(sheet.querySelector(".sheet-h [role='switch']")).toBeNull();
    const headerDisconnect = within(sheet.querySelector(".sheet-h") as HTMLElement).getByRole("button", {
      name: "Disconnect",
    });
    fireEvent.click(headerDisconnect);
    expect(connectSpy).toHaveBeenCalledWith("host-multi", false);

    // 3-cell telemetry overview strip shows Latency & workspace count
    const metrics = sheet.querySelector(".host-sheet-metrics") as HTMLElement;
    expect(metrics).toBeTruthy();
    expect(within(metrics).getByText("Latency")).toBeTruthy();
    expect(within(metrics).getByText("351")).toBeTruthy();
    expect(within(metrics).getByText("10")).toBeTruthy();

    // Multiple endpoints on LAN render as individual stacked rows (never concatenated into one wide string)
    const lanCard = sheet.querySelector('.host-route-card[data-route="lan"]') as HTMLElement;
    expect(sheet.querySelector(".host-route-card.is-active details[open]")).toBeTruthy();
    const disclosure = lanCard.querySelector("details")!;
    expect(disclosure.open).toBe(false);
    fireEvent.click(disclosure.querySelector("summary")!);
    expect(disclosure.open).toBe(true);
    expect(within(lanCard).getByRole("button", { name: `Copy ${longOrigin}` })).toBeTruthy();
    const lanRows = lanCard.querySelectorAll(".host-route-origin-row");
    expect(lanRows).toHaveLength(2);
    expect(within(lanCard).getByText("http://192.168.1.22:4317")).toBeTruthy();
    expect(within(lanCard).getByText(longOrigin)).toBeTruthy();

    // Host ID exposes an explicit copy control
    expect(within(sheet).getByRole("button", { name: "Copy ID" })).toBeTruthy();
  });
});

describe("PairHostFlow smart parsing, multi-method import, security review & recovery", () => {
  it.each([
    ["dialog", "dlg-b", 790, 110],
    ["embedded", "ob-scroll", 914, 0],
  ] as const)("reveals new Android pairing errors only when obscured in the %s", async (mode, cls, bottom, delta) => {
    const phone = buildDeviceEnvironment(
      "mobile",
      "mobile",
      {
        primaryPointer: "coarse",
        canHover: false,
        lastInput: "touch",
        keyboardMode: "virtual",
      },
      "android",
    );
    const inspect = vi.fn().mockRejectedValue(new Error("Local network access denied"));
    const platform: WorkbenchPlatform = {
      ...webPlatform(),
      kind: "mobile",
      remoteHosts: {
        inspect,
        pair: vi.fn(),
        pending: () => null,
        pendingRotation: () => null,
        resume: vi.fn(),
        discardPending: vi.fn(),
        rotate: vi.fn(),
      },
    };
    // Both the alert and sticky footer fit inside the viewport, but they can overlap.
    let alertBottom = 900;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.matches(".notice.err")) return new DOMRect(0, alertBottom - 80, 400, 80);
      if (this.matches(".wiz-f")) return new DOMRect(0, bottom, 400, 914 - bottom);
      return new DOMRect(0, 0, 400, 914);
    });
    const { container } = render(
      <DeviceEnvironmentContext.Provider value={phone}>
        <Harness directory={makeDirectory()} platform={platform}>
          <div className={cls}>
            <PairHostFlow mode={mode} initialInvite={encodeHostInvitation(makeSampleInvitation())} />
          </div>
        </Harness>
      </DeviceEnvironmentContext.Provider>,
    );
    const scroller = container.querySelector<HTMLElement>(`.${cls}`)!;
    await screen.findByRole("alert");
    expect(scroller.scrollTop).toBe(delta);
    scroller.scrollTop = 12;
    alertBottom = bottom + 64;
    fireEvent.submit(scroller.querySelector("form")!);
    await waitFor(() => expect(scroller.scrollTop).toBe(76));
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(document.documentElement.scrollTop).toBe(0);
  });

  it.each(["ready", "manual", "prompting", "installed", "insecure"] as const)(
    "offers installation after web pairing when the browser is %s",
    async (state: WebAppInstallState) => {
      const invitation = makeSampleInvitation();
      const preview: InspectedInvitation["preview"] = {
        id: invitation.id,
        hostId: invitation.hostId,
        name: "Linux",
        scope: "all_workspaces",
        workspaceIds: [],
        capabilities: ["read"],
        paths: ["lan"],
        expiresAt: invitation.expiresAt,
      };
      const prompt = vi.fn(async () => {});
      const close = vi.fn();
      const settings = vi.fn();
      const platform: WorkbenchPlatform = {
        ...webPlatform(),
        webApp: { getState: () => state, subscribe: () => () => {}, prompt },
        remoteHosts: {
          inspect: vi.fn(async () => ({ invitation, preview })),
          pair: vi.fn(async () => invitation.hostId),
          pending: () => null,
          pendingRotation: () => null,
          resume: vi.fn(),
          discardPending: vi.fn(),
          rotate: vi.fn(),
        },
      };
      const { container } = render(
        <Harness
          directory={makeDirectory()}
          platform={platform}
          onApi={(api) => {
            api.openSettings = settings;
          }}
        >
          <PairHostFlow mode="dialog" initialInvite={encodeHostInvitation(invitation)} onClose={close} />
        </Harness>,
      );
      const selector = '[data-act="install-web-app"]';
      const register = await screen.findByRole("button", { name: "Register device" });
      expect(container.querySelector(selector)).toBeNull();
      fireEvent.click(register);
      await screen.findByText("Linux is ready");
      expect(prompt).not.toHaveBeenCalled();
      const install = container.querySelector<HTMLButtonElement>(selector);
      if (state === "installed" || state === "insecure") {
        expect(install).toBeNull();
        return;
      }
      expect(install?.disabled).toBe(state === "prompting");
      fireEvent.click(install!);
      expect(prompt).toHaveBeenCalledTimes(state === "ready" ? 1 : 0);
      if (state === "manual") {
        expect(close).toHaveBeenCalledBefore(settings);
        expect(settings).toHaveBeenCalledWith("general", "webApp.install");
      } else {
        expect(close).not.toHaveBeenCalled();
        expect(settings).not.toHaveBeenCalled();
      }
    },
  );

  it("handles clipboard detection, browser pair link / bare URL guidance, QR photo fallback, Step 2 review with existing-Host notice, and Step 3 completion", async () => {
    const sampleInv = makeSampleInvitation();
    const deepLink = encodeHostInvitationDeepLink(sampleInv);
    const inspectedResult: InspectedInvitation = {
      invitation: sampleInv,
      preview: {
        id: sampleInv.id,
        hostId: sampleInv.hostId,
        name: "Mac Studio",
        scope: "selected_workspaces",
        workspaceIds: ["ws-1"],
        workspaces: [{ id: "ws-1", name: "ramulus" }],
        capabilities: ["read", "operate"],
        paths: ["lan", "tailscale"],
        expiresAt: sampleInv.expiresAt,
      },
    };
    const inspectSpy = vi.fn(async () => inspectedResult);
    const pairSpy = vi.fn(async () => "host-a");
    const openExternalSpy = vi.fn();
    const resetStorageSpy = vi.fn(async () => {});
    const onPairedSpy = vi.fn();

    const platform: WorkbenchPlatform = {
      ...webPlatform(),
      kind: "mobile",
      openExternal: openExternalSpy,
      device: {
        readClipboardText: vi.fn(async () => deepLink),
        scanQrCode: vi.fn(async () => null),
      },
      remoteHosts: {
        aiSharing: { decision: () => undefined, setEnabled: vi.fn() },
        inspect: inspectSpy,
        pair: pairSpy,
        pending: () => null,
        pendingRotation: () => null,
        resume: vi.fn(),
        discardPending: vi.fn(),
        rotate: vi.fn(),
        storageStatus: () => ({ backend: "secure", error: "decryption failed" }),
        resetCorruptedStorage: resetStorageSpy,
      },
    };

    const existingHostA = makeSource({ key: "host-a", name: "Mac Studio" });

    render(
      <Harness directory={makeDirectory()} platform={platform} sources={[existingHostA]}>
        <PairHostFlow
          mode="dialog"
          repairHostKey="host-a"
          repairHostName="Mac Studio"
          onPaired={onPairedSpy}
          onClose={vi.fn()}
        />
      </Harness>,
    );

    // Shows repair banner + storage corruption recovery notice
    expect(screen.getByText(/Re-pairing Mac Studio/)).toBeTruthy();
    expect(screen.getByText("Saved Host credentials need repair")).toBeTruthy();

    // Opt-in clipboard invitation pill appears
    const clipPill = await screen.findByRole("button", { name: /Host invitation found in clipboard/ });
    expect(clipPill).toBeTruthy();

    // Manual pairing starts with the short code, even when the clipboard offers an invitation.
    fireEvent.click(screen.getByText(/Enter a code, paste an invite or import a file/i));
    const modes = within(screen.getByRole("tablist", { name: "Connect remote Host" }));
    const quick = modes.getByRole("tab", { name: "Address + 8-char code", selected: true });
    expect(modes.getAllByRole("tab")[0]).toBe(quick);
    expect(screen.getByLabelText("8-character pairing code")).toBeTruthy();

    fireEvent.click(modes.getByRole("tab", { name: "Paste invite / file" }));
    const textarea = screen.getByLabelText("Host invitation");
    fireEvent.change(textarea, { target: { value: "https://studio.local:4317/pair#AbCdEf123456" } });
    expect(screen.getByText(/looks like a browser pairing link/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open link in browser" }));
    expect(openExternalSpy).toHaveBeenCalledWith("https://studio.local:4317/pair#AbCdEf123456");

    // Pasting a bare URL shows clear Ed25519 invitation guidance
    fireEvent.change(textarea, { target: { value: "https://studio.local:4317" } });
    expect(screen.getByText(/URL alone can’t pair a Host/i)).toBeTruthy();

    // Tapping QR photo when BarcodeDetector is unavailable still opens the hidden file input (pure-JS fallback)
    const fileInputs = document.querySelectorAll<HTMLInputElement>('input[type="file"]');
    const photoInput = Array.from(fileInputs).find((el) => el.accept === "image/*");
    expect(photoInput).toBeTruthy();
    const photoClickSpy = vi.spyOn(photoInput!, "click");
    fireEvent.click(screen.getByRole("button", { name: "QR from photos" }));
    expect(photoClickSpy).toHaveBeenCalledTimes(1);

    // Tapping Scan QR code when native scanQrCode returns null falls back gracefully instead of swallowing the action
    fireEvent.click(screen.getByRole("button", { name: "Scan QR code" }));
    await waitFor(() => expect(photoClickSpy).toHaveBeenCalledTimes(2));

    // Tapping the detected clipboard invitation pill auto-inspects into Step 2 Review & Name
    fireEvent.click(clipPill);
    await waitFor(() => expect(inspectSpy).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Review permissions and name this device")).toBeTruthy();
    expect(screen.getByText(/Re-pairing existing Host/i)).toBeTruthy();
    expect(screen.getByText("ABCD · 1234 · EFGH · 5678")).toBeTruthy();
    expect(screen.getByText(/192\.168\.1\.42:4317/)).toBeTruthy();

    expect(screen.getByText(/send task content to third-party AI/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pair only" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Pair & allow" }));
    await waitFor(() => expect(pairSpy).toHaveBeenCalledTimes(1));
    expect(pairSpy).toHaveBeenCalledWith(inspectedResult, expect.any(String), true);
    expect(onPairedSpy).toHaveBeenCalledWith("host-a");
    expect(await screen.findByText("Mac Studio is ready")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Install Ramulus" })).toBeNull();
    expect(screen.getByRole("button", { name: "Add another Host" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Start working" })).toBeTruthy();
  });

  it("supports openPairRemoteHostDialog with options object and initialInvite auto-inspect", async () => {
    const sampleInv = makeSampleInvitation();
    const token = encodeHostInvitation(sampleInv);
    const inspectSpy = vi.fn(async () => ({
      invitation: sampleInv,
      preview: {
        id: sampleInv.id,
        hostId: sampleInv.hostId,
        name: "Mac Studio",
        scope: "full" as const,
        workspaceIds: [],
        capabilities: ["read" as const],
        paths: ["lan" as const],
        expiresAt: sampleInv.expiresAt,
      },
    }));
    const platform: WorkbenchPlatform = {
      ...webPlatform(),
      kind: "mobile",
      remoteHosts: {
        inspect: inspectSpy,
        pair: vi.fn(async () => "host-a"),
        pending: () => null,
        pendingRotation: () => null,
        resume: vi.fn(),
        discardPending: vi.fn(),
        rotate: vi.fn(),
      },
    };
    let capturedApi!: ShellApi;
    render(
      <Harness directory={makeDirectory()} platform={platform} onApi={(a) => (capturedApi = a)}>
        <div />
      </Harness>,
    );
    await waitFor(() => expect(capturedApi).toBeTruthy());
    act(() => {
      openPairRemoteHostDialog(capturedApi, { initialInvite: token });
    });
    await waitFor(() => expect(inspectSpy).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Review permissions and name this device")).toBeTruthy();
  });

  it("cancels native QR scan silently on AbortError without triggering photo picker fallback, and renders Tailscale guidance", async () => {
    const openExternalSpy = vi.fn();
    const scanQrSpy = vi.fn(async () => {
      throw new DOMException("User cancelled", "AbortError");
    });
    const platform: WorkbenchPlatform = {
      ...webPlatform(),
      kind: "mobile",
      openExternal: openExternalSpy,
      device: { scanQrCode: scanQrSpy },
      remoteHosts: {
        inspect: vi.fn(),
        pair: vi.fn(),
        pending: () => null,
        pendingRotation: () => null,
        resume: vi.fn(),
        discardPending: vi.fn(),
        rotate: vi.fn(),
      },
    };

    render(
      <Harness directory={makeDirectory()} platform={platform}>
        <PairHostFlow mode="dialog" onClose={vi.fn()} />
      </Harness>,
    );

    const fileInputs = document.querySelectorAll<HTMLInputElement>('input[type="file"]');
    const photoInput = Array.from(fileInputs).find((el) => el.accept === "image/*");
    const photoClickSpy = vi.spyOn(photoInput!, "click");

    fireEvent.click(screen.getByRole("button", { name: "Scan QR code" }));
    await waitFor(() => expect(scanQrSpy).toHaveBeenCalledTimes(1));
    expect(photoClickSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();

    // Expand the Tailscale & network guide disclosure and verify Tailscale download CTA
    fireEvent.click(screen.getByText(/How to connect/));
    expect(screen.getByRole("tab", { name: /Tailscale/ }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Get Tailscale" }));
    expect(openExternalSpy).toHaveBeenCalledWith("https://tailscale.com/download");

    // Switch to Local Wi-Fi tab
    fireEvent.click(screen.getByRole("tab", { name: "Local Wi-Fi" }));
    expect(screen.getByText(/same Wi-Fi network/i)).toBeTruthy();
  });
});

describe("InviteBody 3-tier access scopes, presets, adaptive routes, 1-click Relay & 2-step AddPeerWizardBody", () => {
  it("defaults Step 1 to Full access and Step 2 to My Phone (Full Control) with all 16 capabilities (collapsed disclosure), no authorized directory UI, and share actions on Step 3", async () => {
    const sampleInv = makeSampleInvitation();
    const inviteSpy = vi.fn(async (_input: { capabilities: string[] }) => sampleInv);
    const shareSpy = vi.fn(async () => {});
    const platform: WorkbenchPlatform = {
      ...webPlatform(),
      device: { share: shareSpy },
    };

    render(
      <Harness
        platform={platform}
        clientPatch={{
          deviceAccess: {
            invite: inviteSpy,
            list: vi.fn(async () => []),
            revoke: vi.fn(async () => {}),
          },
        }}
      >
        <AuthorizedDevices />
      </Harness>,
    );

    const createBtn = await screen.findByRole("button", { name: "Create device invitation" });
    await waitFor(() => expect(createBtn.hasAttribute("disabled")).toBe(false));
    fireEvent.click(createBtn);

    // Step 1 (adaptive target setup): defaults to My phone / tablet (full access) + ready for 1-click invite!
    const phoneTarget = await screen.findByRole("radio", { name: /My phone \/ tablet/i });
    expect(phoneTarget.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("radio", { name: /Another computer \/ Host/i })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /Restricted \/ temporary/i })).toBeTruthy();
    expect(screen.queryByText(/authorized directory/i)).toBeNull();

    // Fine-grained switches start collapsed with consistent Read-included capability count
    const disclosureBtn = screen.getByRole("button", { name: /Individual capabilities/i });
    expect(disclosureBtn.getAttribute("aria-expanded")).toBe("false");
    expect(disclosureBtn.textContent).toContain("4 of 4");
    expect(screen.queryByRole("switch", { name: /Host administration/i })).toBeNull();

    // Expanding shows the 4 converged capability switches enabled, including Host administration unlocked
    fireEvent.click(disclosureBtn);
    expect(disclosureBtn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("switch", { name: /Operate & collaborate/i }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("switch", { name: /Remote screen & control/i }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("switch", { name: /Cross-Host Agent dispatch/i }).getAttribute("aria-checked")).toBe(
      "true",
    );
    const adminSwitchUnlocked = screen.getByRole("switch", { name: /Host administration/i });
    expect(adminSwitchUnlocked.hasAttribute("disabled")).toBe(false);
    expect(adminSwitchUnlocked.getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByText(/authorized directory/i)).toBeNull();

    // Switching scope to All workspaces locks Host administration, and picking My phone / tablet upgrades cleanly back to Full access
    fireEvent.click(screen.getByRole("button", { name: /^All workspaces$/i }));
    const adminLocked = screen.getByRole("switch", { name: /Host administration/i });
    expect(adminLocked.hasAttribute("disabled")).toBe(true);
    expect(adminLocked.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByRole("radio", { name: /My phone \/ tablet/i }));
    expect(screen.getByRole("switch", { name: /Host administration/i }).hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("switch", { name: /Host administration/i }).getAttribute("aria-checked")).toBe("true");

    const submitInviteBtn = screen.getAllByRole("button", { name: "Create device invitation" }).at(-1)!;
    expect(submitInviteBtn.hasAttribute("disabled")).toBe(false);
    fireEvent.click(submitInviteBtn);

    await waitFor(() =>
      expect(inviteSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: "full",
          workspaceIds: [],
          capabilities: expect.arrayContaining(["read", "operate", "computer", "admin", "dispatch"]),
        }),
      ),
    );
    expect(inviteSpy.mock.calls[0]?.[0]?.capabilities).toHaveLength(5);
    expect(await screen.findByText(/Expires in/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy link" })).toBeTruthy();
    // No duplicate Copy invitation button in footer — footer has Done
    expect(screen.getAllByRole("button", { name: "Copy invitation" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
    const shareButtons = screen.getAllByRole("button", { name: "Share" }).filter((b) => !b.hasAttribute("disabled"));
    expect(shareButtons).toHaveLength(1);
    fireEvent.click(shareButtons[0]!);
    expect(shareSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        url: encodeHostInvitationDeepLink(sampleInv),
      }),
    );
  });

  it("allows restricting an invitation to specific workspaces when chosen on Step 1", async () => {
    const sampleInv = makeSampleInvitation();
    const inviteSpy = vi.fn(async (_input: { capabilities: string[] }) => sampleInv);

    render(
      <Harness
        clientPatch={{
          deviceAccess: {
            invite: inviteSpy,
            list: vi.fn(async () => []),
            revoke: vi.fn(async () => {}),
          },
        }}
      >
        <AuthorizedDevices />
      </Harness>,
    );

    const createBtn = await screen.findByRole("button", { name: "Create device invitation" });
    await waitFor(() => expect(createBtn.hasAttribute("disabled")).toBe(false));
    fireEvent.click(createBtn);

    fireEvent.click(await screen.findByRole("button", { name: /^Selected$/i }));
    expect(screen.queryByText(/authorized directory/i)).toBeNull();
    const checks = await screen.findAllByRole("checkbox");
    expect(checks.length).toBeGreaterThan(0);
    fireEvent.click(checks[0]!);

    const submitInviteBtn = (await screen.findAllByRole("button", { name: "Create device invitation" })).at(-1)!;
    fireEvent.click(submitInviteBtn);

    await waitFor(() =>
      expect(inviteSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: "selected_workspaces",
          workspaceIds: expect.arrayContaining([expect.any(String)]),
        }),
      ),
    );
  });

  async function firstPairing(lanEnabled = true) {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    if (!lanEnabled) await client.updateRemoteAccess!({ lanEnabled: false });
    const provision = vi.fn(client.provisionRelay!);
    const update = vi.fn(client.updateRemoteAccess!);
    const read = vi.fn(client.getRemoteAccess!);
    const invite = vi.fn(async () => makeSampleInvitation());
    render(
      <Harness
        clientPatch={{
          getRemoteAccess: read,
          provisionRelay: provision,
          updateRemoteAccess: update,
          deviceAccess: { invite, list: async () => [], revoke: async () => {} },
        }}
      >
        <AuthorizedDevices />
      </Harness>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Create device invitation" }));
    const toggle = await screen.findByRole("switch", { name: "Allow access across networks" });
    const submit = screen.getAllByRole("button", { name: "Create device invitation" }).at(-1)!;
    await waitFor(() => expect(submit.hasAttribute("disabled")).toBe(false));
    return { client, read, provision, update, invite, toggle, submit };
  }

  it("can cancel without saving when the managed relay would be the only route", async () => {
    const { client, provision, update, invite, toggle, submit } = await firstPairing(false);
    try {
      fireEvent.click(toggle);
      expect(submit.hasAttribute("disabled")).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(provision).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(invite).not.toHaveBeenCalled();
    } finally {
      client.dispose();
    }
  });

  it("registers only at phone invitation submission, blocks a failed setup and lets the user retry", async () => {
    const { client, provision, invite, toggle, submit } = await firstPairing(false);
    try {
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      expect(provision).not.toHaveBeenCalled();
      provision.mockRejectedValueOnce(new Error("Relay unreachable"));
      fireEvent.click(submit);
      expect(await screen.findByText(/Relay unreachable/)).toBeTruthy();
      expect(invite).not.toHaveBeenCalled();
      fireEvent.click(submit);
      await waitFor(() => expect(invite).toHaveBeenCalledWith(expect.objectContaining({ relay: true })));
      expect(provision).toHaveBeenCalledWith({ relayMode: "official", onlyIfPending: true });
      expect(provision).toHaveBeenCalledTimes(2);
    } finally {
      client.dispose();
    }
  });

  it("requires a recovered Relay on retry without registering twice", async () => {
    const { client, read, provision, invite, submit } = await firstPairing(false);
    try {
      const registered = await client.provisionRelay!({ relayMode: "official" });
      const failed = { ...registered, relay: { ...registered.relay!, state: "error" as const, connected: false } };
      provision.mockResolvedValueOnce(failed);
      read.mockResolvedValueOnce(failed);
      fireEvent.click(submit);
      await screen.findByRole("switch", { name: "Allow Relay" });
      expect(invite).not.toHaveBeenCalled();
      fireEvent.click(submit);
      await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(submit.hasAttribute("disabled")).toBe(false));
      expect(invite).not.toHaveBeenCalled();
      fireEvent.click(submit);
      await waitFor(() => expect(invite).toHaveBeenCalledWith(expect.objectContaining({ relay: true })));
      expect(provision).toHaveBeenCalledTimes(1);
    } finally {
      client.dispose();
    }
  });

  it("allows a direct invitation when the user deselects a failed Relay", async () => {
    const { client, provision, invite, submit } = await firstPairing();
    try {
      const registered = await client.provisionRelay!({ relayMode: "official" });
      provision.mockResolvedValueOnce({
        ...registered,
        relay: { ...registered.relay!, state: "error", connected: false },
      });
      fireEvent.click(submit);
      fireEvent.click(await screen.findByRole("switch", { name: "Allow Relay" }));
      fireEvent.click(submit);
      await waitFor(() => expect(invite).toHaveBeenCalledWith(expect.objectContaining({ relay: false })));
      expect(provision).toHaveBeenCalledTimes(1);
    } finally {
      client.dispose();
    }
  });

  it("remembers an explicit direct-only choice without registering or disabling another route", async () => {
    const { client, provision, update, invite, toggle, submit } = await firstPairing();
    try {
      fireEvent.click(toggle);
      fireEvent.click(submit);
      await waitFor(() => expect(invite).toHaveBeenCalledWith(expect.objectContaining({ relay: false })));
      expect(update).toHaveBeenCalledWith({ declineRelaySetup: true });
      expect((await client.getRemoteAccess!()).relaySetupPending).toBe(false);
      expect(provision).not.toHaveBeenCalled();
    } finally {
      client.dispose();
    }
  });

  it("does not enroll the Host when switching to a temporary guest", async () => {
    const { client, provision, update, invite, submit } = await firstPairing();
    try {
      fireEvent.click(screen.getByRole("radio", { name: /Restricted \/ temporary/i }));
      fireEvent.click(submit);
      await waitFor(() => expect(invite).toHaveBeenCalledWith(expect.objectContaining({ relay: false })));
      expect(provision).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    } finally {
      client.dispose();
    }
  });

  it("enables LAN in 1 click inside the adaptive route card when Host has no reachable routes, and offers inline 1-click Relay setup", async () => {
    const sampleInv = makeSampleInvitation({
      routes: [
        { kind: "lan", origin: "http://192.168.1.22:4317" },
        {
          kind: "relay",
          origin: "wss://relay.example.com",
          hostPublicKey: "K".repeat(43),
          accessToken: "A".repeat(43),
        },
      ],
    });
    const inviteSpy = vi.fn(async () => sampleInv);
    let currentStatus = {
      config: {
        lanEnabled: false,
        lanOrigin: null as string | null,
        tailscaleOrigin: null as string | null,
        relayMode: "off" as "off" | "official" | "self_hosted",
        relayUrl: null as string | null,
        relayConfigured: false,
        pushGatewayUrl: null as string | null,
        pushEnabled: false,
      },
      envLocked: { lanOrigin: false, tailscaleOrigin: false, relay: false },
      tailscale: {
        installed: false,
        running: false,
        dnsName: null as string | null,
        suggestedOrigin: null as string | null,
        httpsServeActive: false,
      },
      lan: {
        listenHost: "127.0.0.1",
        port: 4317,
        lanIps: ["192.168.1.22"],
        suggestedHttpUrls: ["http://192.168.1.22:4317"],
        lanActive: false,
      },
      relay: {
        state: "off" as "off" | "unconfigured" | "connecting" | "connected" | "error",
        connected: false,
        error: null as string | null,
        hostId: "host-a",
        hostPublicKey: null as string | null,
      },
    };
    const updateRemoteSpy = vi.fn(async (patch: Record<string, unknown>) => {
      if (patch.lanEnabled === true) {
        currentStatus = {
          ...currentStatus,
          config: { ...currentStatus.config, lanEnabled: true },
          lan: { ...currentStatus.lan, lanActive: true },
        };
      }
      if (patch.relayMode === "self_hosted") {
        currentStatus = {
          ...currentStatus,
          config: {
            ...currentStatus.config,
            relayMode: "self_hosted",
            relayUrl: String(patch.relayUrl ?? ""),
            relayConfigured: true,
          },
          relay: {
            ...currentStatus.relay,
            state: "connected",
            connected: true,
            hostPublicKey: "K".repeat(43),
          },
        };
      }
      return currentStatus;
    });

    render(
      <Harness
        clientPatch={{
          getRemoteAccess: vi.fn(async () => currentStatus),
          updateRemoteAccess: updateRemoteSpy,
          deviceAccess: {
            invite: inviteSpy,
            list: vi.fn(async () => []),
            revoke: vi.fn(async () => {}),
          },
        }}
      >
        <AuthorizedDevices />
      </Harness>,
    );

    const createBtn = await screen.findByRole("button", { name: "Create device invitation" });
    await waitFor(() => expect(createBtn.hasAttribute("disabled")).toBe(false));
    fireEvent.click(createBtn);

    // Adaptive badge reports no active route and disables submit until at least one route is enabled
    expect(await screen.findByText("No active route")).toBeTruthy();
    const submitInviteBtn = screen.getAllByRole("button", { name: "Create device invitation" }).at(-1)!;
    expect(submitInviteBtn.hasAttribute("disabled")).toBe(true);

    // 1-click Enable LAN unlocks invitation creation immediately
    fireEvent.click(screen.getByRole("button", { name: "Enable" }));
    await waitFor(() => expect(updateRemoteSpy).toHaveBeenCalledWith({ lanEnabled: true }));
    expect(await screen.findByText("192.168.1.22:4317")).toBeTruthy();
    expect(submitInviteBtn.hasAttribute("disabled")).toBe(false);

    // 1-click inline Relay setup (manual static routes.json mode) generates keys, saves config, shows routes.json snippet, and auto-enables Relay in invite
    fireEvent.click(screen.getByRole("button", { name: "Self-hosted" }));
    fireEvent.click(await screen.findByRole("button", { name: "Use manual tokens (routes.json)" }));
    const relayUrlField = await screen.findByLabelText("Relay server URL");
    fireEvent.change(relayUrlField, { target: { value: "wss://relay.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Generate keys & enable" }));

    await waitFor(() =>
      expect(updateRemoteSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          relayMode: "self_hosted",
          relayUrl: "wss://relay.example.com",
          relayRegistrationToken: expect.stringMatching(/^[A-Za-z0-9_-]{32,128}$/),
          relayAccessToken: expect.stringMatching(/^[A-Za-z0-9_-]{32,128}$/),
        }),
      ),
    );
    expect(await screen.findByText("Relay enabled in adaptive routing")).toBeTruthy();
    expect(screen.getByLabelText("relay-routes.json").textContent).toContain('"host-a"');
    expect(screen.getByRole("switch", { name: "Allow Relay" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("Adaptive · 2 paths")).toBeTruthy();

    fireEvent.click(submitInviteBtn);
    await waitFor(() =>
      expect(inviteSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: "full",
          relay: true,
        }),
      ),
    );
  });

  it("supports 1-click Relay auto-provisioning and Universal Browser/App QR in InviteBody", async () => {
    const sampleInv = makeSampleInvitation({
      routes: [
        {
          kind: "relay",
          origin: "wss://relay.example.com",
          hostPublicKey: "K".repeat(43),
          accessToken: "A".repeat(43),
        },
      ],
    });
    const inviteSpy = vi.fn(async () => sampleInv);
    let currentStatus = {
      config: {
        lanEnabled: false,
        lanOrigin: null as string | null,
        tailscaleOrigin: null as string | null,
        relayMode: "off" as "off" | "official" | "self_hosted",
        relayUrl: null as string | null,
        relayConfigured: false,
        pushGatewayUrl: null as string | null,
        pushEnabled: false,
      },
      envLocked: { lanOrigin: false, tailscaleOrigin: false, relay: false },
      tailscale: {
        installed: false,
        running: false,
        dnsName: null as string | null,
        suggestedOrigin: null as string | null,
        httpsServeActive: false,
      },
      lan: {
        listenHost: "127.0.0.1",
        port: 4317,
        lanIps: [],
        suggestedHttpUrls: [],
        lanActive: false,
      },
      relay: {
        state: "off" as "off" | "unconfigured" | "connecting" | "connected" | "error",
        connected: false,
        error: null as string | null,
        hostId: "host-a",
        hostPublicKey: null as string | null,
        webAppUrl: null as string | null,
      },
    };
    const provisionSpy = vi.fn(async () => {
      currentStatus = {
        ...currentStatus,
        config: {
          ...currentStatus.config,
          relayMode: "self_hosted",
          relayUrl: "wss://relay.example.com",
          relayConfigured: true,
        },
        relay: {
          state: "connected",
          connected: true,
          error: null,
          hostId: "host-a",
          hostPublicKey: "K".repeat(43),
          webAppUrl: "https://relay.example.com/invite",
        },
      };
      return currentStatus;
    });

    render(
      <Harness
        clientPatch={{
          getRemoteAccess: vi.fn(async () => currentStatus),
          provisionRelay: provisionSpy,
          deviceAccess: {
            invite: inviteSpy,
            list: vi.fn(async () => []),
            revoke: vi.fn(async () => {}),
          },
        }}
      >
        <AuthorizedDevices />
      </Harness>,
    );

    const createBtn = await screen.findByRole("button", { name: "Create device invitation" });
    await waitFor(() => expect(createBtn.hasAttribute("disabled")).toBe(false));
    fireEvent.click(createBtn);

    // Quick Tunnel is retired from the invite route ladder
    expect(screen.queryByRole("button", { name: "Start Quick Tunnel" })).toBeNull();

    // Auto-provision Self-Hosted Relay without touching routes.json (1-click Official Free Relay button is also directly offered)
    expect(await screen.findByRole("button", { name: "Enable Free Relay" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Self-hosted" }));
    fireEvent.change(await screen.findByLabelText("Relay server URL"), {
      target: { value: "wss://relay.example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Auto-register & enable" }));
    await waitFor(() => expect(provisionSpy).toHaveBeenCalledTimes(1));

    // Issue invite -> Step 3 surfaces Universal QR toggle + Copy browser link
    fireEvent.click(screen.getAllByRole("button", { name: "Create device invitation" }).at(-1)!);
    expect(await screen.findByRole("button", { name: "Universal QR (Browser & App)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy browser link" })).toBeTruthy();
  });

  it("automatically bundles LAN + Tailscale routes and allows appending optional custom origins in adaptive mode", async () => {
    const inviteSpy = vi.fn(async (input) =>
      makeSampleInvitation({
        routes: [
          { kind: "lan", origin: "http://192.168.1.22:4317" },
          ...(input.extraOrigins?.map((origin: string) => ({ kind: "lan" as const, origin })) ?? []),
          { kind: "tailscale", origin: "http://100.102.128.85:4317" },
        ],
      }),
    );
    const multiLanStatus = {
      config: {
        lanEnabled: true,
        lanOrigin: null,
        tailscaleOrigin: null,
        relayMode: "off" as const,
        relayUrl: null,
        relayConfigured: false,
        pushGatewayUrl: null,
        pushEnabled: false,
      },
      envLocked: { lanOrigin: false, tailscaleOrigin: false, relay: false },
      tailscale: {
        installed: true,
        running: true,
        dnsName: "mac.tail.ts.net",
        suggestedOrigin: "https://mac.tail.ts.net",
        httpsServeActive: false,
      },
      lan: {
        listenHost: "127.0.0.1",
        port: 4317,
        lanIps: ["192.168.1.22", "100.102.128.85"],
        suggestedHttpUrls: ["http://192.168.1.22:4317", "http://100.102.128.85:4317"],
        lanActive: true,
      },
      relay: {
        state: "off" as const,
        connected: false,
        error: null,
        hostId: "host-a",
        hostPublicKey: null,
      },
    };

    render(
      <Harness
        clientPatch={{
          getRemoteAccess: vi.fn(async () => multiLanStatus),
          deviceAccess: {
            invite: inviteSpy,
            list: vi.fn(async () => []),
            revoke: vi.fn(async () => {}),
          },
        }}
      >
        <AuthorizedDevices />
      </Harness>,
    );

    const createBtn = await screen.findByRole("button", { name: "Create device invitation" });
    await waitFor(() => expect(createBtn.hasAttribute("disabled")).toBe(false));
    fireEvent.click(createBtn);

    // Both LAN and Tailscale IPv4 are auto-bundled with compact summary + Adaptive · 2 paths badge
    expect(await screen.findByText("Adaptive · 2 paths")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Adjust routes / enable remote" }));
    expect(await screen.findByText("192.168.1.22:4317")).toBeTruthy();
    expect(screen.getByText("100.102.128.85:4317")).toBeTruthy();

    // Appending a custom origin adds it into extraOrigins without losing LAN/Tailscale
    fireEvent.click(screen.getByRole("button", { name: "Add custom address" }));
    const customInput = await screen.findByLabelText("Custom address");
    fireEvent.change(customInput, { target: { value: "https://studio.example.com:4317" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(screen.getByText("Adaptive · 3 paths")).toBeTruthy();

    const submitInviteBtn = screen.getAllByRole("button", { name: "Create device invitation" }).at(-1)!;
    fireEvent.click(submitInviteBtn);
    await waitFor(() =>
      expect(inviteSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          extraOrigins: ["https://studio.example.com:4317"],
        }),
      ),
    );
    // Step 3 confirms adaptive summary and custom address
    expect(await screen.findByText(/Adaptive \(LAN → Tailscale\)/)).toBeTruthy();
    expect(screen.getByText(/studio\.example\.com:4317/)).toBeTruthy();
  });

  it("walks 2-step AddPeerWizardBody from deep-link invite import to review & alias submission", async () => {
    const sampleInv = makeSampleInvitation();
    const deepLink = encodeHostInvitationDeepLink(sampleInv);
    const addPeerSpy = vi.fn(async () => ({
      hostId: sampleInv.hostId,
      dataEpoch: sampleInv.dataEpoch,
      name: "Mac Studio",
      alias: "Build Box",
      enabled: true,
      connection: "live" as const,
      paths: ["lan" as const],
      activeRoute: "lan" as const,
      capabilities: ["read" as const, "operate" as const],
      scope: "all_workspaces" as const,
      allowedWorkspaceIds: [],
      expiresAt: sampleInv.expiresAt,
      error: null,
      capacity: null,
    }));

    render(
      <Harness
        clientPatch={{
          peerHosts: {
            list: vi.fn(async () => []),
            add: addPeerSpy,
            remove: vi.fn(async () => {}),
            setEnabled: vi.fn(),
            test: vi.fn(),
          },
        }}
      >
        <PeerHostsSection />
      </Harness>,
    );

    const addBtn = await screen.findByRole("button", { name: /Pair Peer Host/ });
    await waitFor(() => expect(addBtn.hasAttribute("disabled")).toBe(false));
    fireEvent.click(addBtn);

    // Step 1: paste deep link and advance to Step 2 Review
    const inviteArea = await screen.findByPlaceholderText(/Paste invitation JSON or token/i);
    fireEvent.change(inviteArea, { target: { value: deepLink } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    // Step 2: reviews public key fingerprint & routes, accepts alias, and submits canonical token
    expect(await screen.findByText("Review Peer Host details")).toBeTruthy();
    expect(screen.getByText("ABCD · 1234 · EFGH · 5678")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Display alias (optional)"), { target: { value: "Build Box" } });
    fireEvent.click(screen.getByRole("button", { name: "Add Peer Host" }));

    await waitFor(() =>
      expect(addPeerSpy).toHaveBeenCalledWith({
        invitation: encodeHostInvitation(sampleInv),
        alias: "Build Box",
      }),
    );
  });

  it("offers Tailscale on an existing grant only with operator approval", async () => {
    const grant = {
      id: "tablet",
      name: "Tablet",
      scope: "all_workspaces" as const,
      workspaceIds: [],
      capabilities: ["read" as const],
      paths: ["relay" as const],
      devicePublicKey: SAMPLE_SECRET,
      expiresAt: Date.now() + 60_000,
      revokedAt: null,
      canAddTailscale: true,
    };
    const update = vi.fn(async () => grant);
    render(
      <Harness
        sources={[makeSource({ key: "local", local: true, name: "Studio" })]}
        clientPatch={{ deviceAccess: { list: async () => [grant], update, invite: vi.fn(), revoke: vi.fn() } }}
      >
        <AuthorizedDevices />
      </Harness>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Edit permissions" }));
    const toggle = await screen.findByRole("switch", { name: "Use Tailscale HTTPS" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(update).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(grant.id, {
        addTailscale: true,
        capabilities: ["read"],
        agentDispatchWorkspaceIds: [],
      }),
    );
  });

  it("hides revoked device grants and removes a device after revocation", async () => {
    const activeGrant = {
      id: "grant-android-phone",
      name: "Android Phone",
      scope: "all_workspaces" as const,
      workspaceIds: [],
      capabilities: ["read" as const, "operate" as const],
      paths: ["lan" as const],
      devicePublicKey: SAMPLE_SECRET,
      expiresAt: Date.now() + 60_000,
      revokedAt: null,
    };
    const alreadyRevokedGrant = {
      ...activeGrant,
      id: "grant-old-phone",
      name: "Old Android Phone",
      revokedAt: Date.now() - 60_000,
    };
    let grants = [activeGrant, alreadyRevokedGrant];
    const list = vi.fn(async () => grants);
    const revoke = vi.fn(async (id: string) => {
      grants = grants.map((grant) => (grant.id === id ? { ...grant, revokedAt: Date.now() } : grant));
    });

    render(
      <Harness
        sources={[makeSource({ key: "local", local: true, name: "Local Mac" })]}
        clientPatch={{
          deviceAccess: {
            invite: vi.fn(),
            list,
            revoke,
          },
        }}
      >
        <AuthorizedDevices />
      </Harness>,
    );

    expect(await screen.findByText("Android Phone")).toBeTruthy();
    expect(screen.queryByText("Old Android Phone")).toBeNull();
    expect(screen.queryByText("Revoked")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Revoke device" }));
    const confirm = await screen.findByRole("dialog");
    fireEvent.click(within(confirm).getByRole("button", { name: "Revoke device" }));

    await waitFor(() => expect(revoke).toHaveBeenCalledWith(activeGrant.id));
    await waitFor(() => expect(screen.queryByText("Android Phone")).toBeNull());
    expect(await screen.findByText("No authorized devices")).toBeTruthy();
  });

  it("keeps AuthorizedDevices rows mounted without height collapse across silent reconnect grace and offline transitions", async () => {
    const sampleGrant = {
      id: "grant-tablet-1",
      name: "Android Tablet",
      scope: "all_workspaces" as const,
      workspaceIds: [],
      capabilities: ["read" as const, "operate" as const],
      paths: ["lan" as const],
      createdAt: Date.now() - 86_400_000,
      expiresAt: Date.now() + 29 * 86_400_000,
      revokedAt: null,
    };
    const listSpy = vi.fn(async () => [sampleGrant]);

    let localConn: HostSourceSummary["connection"] = "live";
    let localGrace = false;
    const makeLocalSource = (): HostSourceSummary => ({
      ...makeSource({ key: "local", name: "Local Mac" }),
      local: true,
      connection: localConn,
      ...(localGrace ? { silentReconnectGrace: true } : {}),
    });

    const rawClient = createFixtureClient({ latencyMs: 0, script: false });
    const client = Object.assign(rawClient, {
      deviceAccess: {
        invite: vi.fn(),
        list: listSpy,
        revoke: vi.fn(async () => {}),
      },
    });
    const baseStore = createHostStore(client, { reconnectDelayMs: 10 });
    const origGetState = baseStore.getState.bind(baseStore);
    const origSubscribeTree = (baseStore.subscribeTree ?? baseStore.subscribe).bind(baseStore);
    const customListeners = new Set<() => void>();
    let currentSources: HostSourceSummary[] = [makeLocalSource()];
    const store = Object.assign(baseStore, {
      subscribeTree: (listener: () => void) => {
        customListeners.add(listener);
        const unsub = origSubscribeTree(listener);
        return () => {
          customListeners.delete(listener);
          unsub();
        };
      },
      getState: () => ({
        ...origGetState(),
        hostSources: currentSources,
      }),
    });
    const emitLocalState = (connection: HostSourceSummary["connection"], grace: boolean) => {
      localConn = connection;
      localGrace = grace;
      currentSources = [makeLocalSource()];
      for (const l of [...customListeners]) l();
    };
    const ui = createUiStore(null);
    baseStore.start();

    function Inner() {
      const overlays = useOverlays();
      const api = createShellApi({
        ui,
        host: store,
        overlays,
        platform: webPlatform(),
        dests: { workbench: workbenchDest() } as ShellApi["dests"],
        t: (k, values) => translate(testI18n, k, values),
        actions: createWorkbenchActions,
      });
      return (
        <ShellContext.Provider value={api}>
          <div className="set-stage">
            <AuthorizedDevices />
          </div>
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    try {
      render(
        <I18nProvider i18n={testI18n}>
          <HostProvider store={store}>
            <UiContext.Provider value={ui}>
              <OverlayProvider>
                <Inner />
              </OverlayProvider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      expect(await screen.findByText("Android Tablet")).toBeTruthy();
      const revokeBtn = screen.getByRole("button", { name: "Revoke device" });
      expect(revokeBtn.hasAttribute("disabled")).toBe(false);

      // Brief silent reconnect: list stays mounted, no Disconnected flash, buttons remain enabled
      act(() => emitLocalState("reconnecting", true));
      expect(screen.getByText("Android Tablet")).toBeTruthy();
      expect(screen.queryByText("Disconnected")).toBeNull();
      expect(screen.getByRole("button", { name: "Revoke device" }).hasAttribute("disabled")).toBe(false);

      // Genuine disconnect after grace: list STILL stays mounted (no collapse), shows header Disconnected badge & disables Revoke
      act(() => emitLocalState("reconnecting", false));
      expect(screen.getByText("Android Tablet")).toBeTruthy();
      expect(screen.getByText("Disconnected")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Revoke device" }).hasAttribute("disabled")).toBe(true);
    } finally {
      baseStore.stop();
      rawClient.dispose();
    }
  });

  it("tailors Desktop PairHostFlow to Address + 8-char code with Nearby LAN chips, claims short code, and saves optional alias", async () => {
    const sampleInv = makeSampleInvitation({ shortCode: "K7M4-9P2X" });
    const inspectedResult: InspectedInvitation = {
      invitation: sampleInv,
      preview: {
        id: sampleInv.id,
        hostId: sampleInv.hostId,
        name: "Build Linux",
        scope: "full",
        workspaceIds: [],
        capabilities: ["read", "operate", "dispatch"],
        paths: ["lan"],
        expiresAt: sampleInv.expiresAt,
      },
    };
    const claimSpy = vi.fn(async () => inspectedResult);
    const pairSpy = vi.fn(async () => "host-a");
    const setAliasSpy = vi.fn(async () => {});
    const dir = makeDirectory({ setAlias: setAliasSpy });
    const desktopPlatform: WorkbenchPlatform = {
      ...webPlatform(),
      kind: "desktop",
      remoteHosts: {
        inspect: vi.fn(async () => inspectedResult),
        claimByShortCode: claimSpy,
        pair: pairSpy,
        pending: () => null,
        pendingRotation: () => null,
        resume: vi.fn(),
        discardPending: vi.fn(),
        rotate: vi.fn(),
      },
    };

    render(
      <Harness directory={dir} platform={desktopPlatform}>
        <PairHostFlow mode="dialog" onClose={vi.fn()} />
      </Harness>,
    );

    // Desktop must NOT render the giant mobile camera scan hero
    expect(screen.queryByRole("button", { name: "Scan QR code" })).toBeNull();

    // Enter target Host address directly
    const addrInput = screen.getByLabelText("Target Host address") as HTMLInputElement;
    fireEvent.change(addrInput, { target: { value: "http://192.168.1.92:4317" } });
    expect(addrInput.value).toBe("http://192.168.1.92:4317");

    // Typing 8 chars auto-formats XXXX-XXXX and submits claimByShortCode
    const codeInput = screen.getByLabelText("8-character pairing code") as HTMLInputElement;
    fireEvent.change(codeInput, { target: { value: "k7m49p2x" } });
    expect(codeInput.value).toBe("K7M4-9P2X");
    fireEvent.click(screen.getByRole("button", { name: /Verify & review/ }));

    await waitFor(() => expect(claimSpy).toHaveBeenCalledWith("http://192.168.1.92:4317", "K7M4-9P2X"));
    expect(await screen.findByText("Review permissions and name this device")).toBeTruthy();

    // Optional local alias is persisted cleanly after registration
    fireEvent.change(screen.getByLabelText("Local alias (optional)"), { target: { value: "GPU Server" } });
    fireEvent.click(screen.getByRole("button", { name: "Register device" }));
    await waitFor(() => expect(pairSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(setAliasSpy).toHaveBeenCalledWith("host-a", "GPU Server"));
    expect(await screen.findByText("GPU Server is ready")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Install Ramulus" })).toBeNull();
  });

  it("adapts InviteBody Step 2 to the 8-char Short Code Hero when targeting Another computer / Host", async () => {
    const sampleInv = makeSampleInvitation({ shortCode: "W8N3-5Q7R" });
    const inviteSpy = vi.fn(async () => sampleInv);

    render(
      <Harness
        clientPatch={{
          deviceAccess: {
            invite: inviteSpy,
            list: vi.fn(async () => []),
            revoke: vi.fn(async () => {}),
          },
        }}
      >
        <AuthorizedDevices />
      </Harness>,
    );

    const createBtn = await screen.findByRole("button", { name: "Create device invitation" });
    await waitFor(() => expect(createBtn.hasAttribute("disabled")).toBe(false));
    fireEvent.click(createBtn);

    fireEvent.click(await screen.findByRole("radio", { name: /Another computer \/ Host/i }));
    fireEvent.click(screen.getAllByRole("button", { name: "Create device invitation" }).at(-1)!);

    await waitFor(() =>
      expect(inviteSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: "full",
          capabilities: expect.arrayContaining(["read", "operate", "dispatch"]),
        }),
      ),
    );
    expect(await screen.findByText("W8N3-5Q7R")).toBeTruthy();
    expect(screen.getByText("Copy invite code for another computer")).toBeTruthy();
    expect(screen.getByText("Show QR code instead")).toBeTruthy();
  });
});
