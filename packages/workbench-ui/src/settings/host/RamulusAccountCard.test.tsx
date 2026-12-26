// @vitest-environment happy-dom
import { createCloudClient, createHostStore, type HostSourceSummary, saveStoredCloudSession } from "@ramulus/client";
import type { CloudBindingStatus, CloudHostDirectoryEntry, CloudSessionTokens } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import { resetCloudAccountStateForTest, setCloudDirectoryHostsSnapshot } from "../../model/use-cloud-account.ts";
import { type WorkbenchPlatform, webPlatform } from "../../platform.ts";
import { createShellApi, type ShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import { buildDeviceEnvironment, DeviceEnvironmentContext } from "../../shell/environment.ts";
import { createUiStore, UiContext } from "../../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../../ui/overlays.tsx";
import { createWorkbenchActions } from "../../workbench/actions.tsx";
import { workbenchDest } from "../../workbench/index.tsx";
import { CloudSessionsSection } from "./AccountSecurityPanel.tsx";
import { RamulusAccountCard } from "./RamulusAccountCard.tsx";

beforeEach(() => {
  // Keep unrelated background requests offline. Each account test injects its own client.
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  sessionStorage.removeItem("ramulus.cloud.pendingDeviceCode");
  saveStoredCloudSession(null);
  resetCloudAccountStateForTest();
  vi.restoreAllMocks();
});

const testI18n = createI18n("en");

function makeSession(): CloudSessionTokens {
  const now = Date.now();
  return {
    accessToken: "eyJ0eXAiOiJKV1QiLCJhbGciOiJFZERTQSJ9.access_payload.sig",
    refreshToken: "rmr_refresh_1234567890",
    expiresAt: now + 900_000,
    user: {
      id: "u_alice",
      email: "alice@ramulus.dev",
      emailVerified: true,
      displayName: "Alice",
      avatarUrl: null,
      plan: "pro",
      createdAt: now,
    },
    entitlements: {
      accountId: "u_alice",
      plan: "pro",
      relayTier: "pro",
      relayDailyFrameLimit: 1_000_000,
      maxOnlineHosts: 10,
      computerLiveRelay: true,
      largeMediaRelay: true,
      cloudSync: true,
      issuedAt: now,
      expiresAt: now + 86_400_000,
      offlineGraceMs: 7 * 86_400_000,
    },
    entitlementsJwt: "eyJ0eXAiOiJKV1QiLCJhbGciOiJFZERTQSJ9.entitlements_payload.sig",
  };
}

function Harness({
  platform,
  clientPatch,
  source,
  children,
}: {
  platform?: WorkbenchPlatform;
  source?: HostSourceSummary;
  clientPatch?: Partial<ReturnType<typeof createFixtureClient>>;
  children: React.ReactNode;
}) {
  const rawClient = createFixtureClient({ latencyMs: 0, script: false });
  const client = clientPatch ? Object.assign(rawClient, clientPatch) : rawClient;
  const store = createHostStore(client, { reconnectDelayMs: 10 });
  if (source) {
    const original = store.getState.bind(store);
    const hostSources = [source];
    store.getState = () => ({ ...original(), host: source.host, hostSources });
  }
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
      platform: platform ?? { ...webPlatform(), kind: "web" },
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

describe("RamulusAccountCard", () => {
  it("shows an empty directory only after the first successful response", async () => {
    saveStoredCloudSession(makeSession());
    let finish!: (value: Response) => void;
    const directory = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const cloud = createCloudClient({
      controlPlaneUrl: "https://example.invalid",
      fetch: async (input) => (String(input).endsWith("/v1/hosts") ? directory : Response.json({})),
    });
    const { container } = render(
      <Harness>
        <RamulusAccountCard cloudClient={cloud} />
      </Harness>,
    );
    const hosts = container.querySelector(".rm-acct-hosts")!;
    expect(hosts.querySelector("progress[aria-label]")).toBeTruthy();
    const empty = translate(testI18n, "cloudAccount.noHosts");
    expect(hosts.textContent).not.toContain(empty);
    expect(hosts.textContent).not.toContain("…");
    finish(Response.json({ hosts: [] }));
    await waitFor(() => expect(hosts.textContent).toContain(empty));
    expect(hosts.querySelector("progress")).toBeNull();
  });

  it("keeps failed session reads distinct from an empty result and supports retry", async () => {
    saveStoredCloudSession(makeSession());
    resetCloudAccountStateForTest();
    const cloud = createCloudClient({ controlPlaneUrl: "https://example.invalid" });
    vi.spyOn(cloud, "listSessions").mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce([]);
    const { container } = render(
      <Harness>
        <CloudSessionsSection cloud={cloud} ensureAccessToken={async () => "test"} />
      </Harness>,
    );
    expect(container.querySelector(".pending-value")).toBeTruthy();
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(container.textContent).not.toContain("No active Cloud Account sessions");
    fireEvent.click(retry);
    await screen.findByText(/No active Cloud Account sessions/);
    expect(container.querySelector('progress, [role="alert"]')).toBeNull();
  });

  it("renders GitHub, Google, and Email OTP login, completes Email 6-digit OTP sign-in, lists Hosts, and connects 1-click", async () => {
    const session = makeSession();
    const hostEntry: CloudHostDirectoryEntry = {
      hostId: "host_mac_studio",
      hostPublicKey: "MCowBQYDK2VwAyEAtest",
      dataEpoch: "epoch_1",
      name: "Mac Studio",
      platform: "darwin",
      version: "0.1.0",
      routes: [{ kind: "relay", origin: "wss://relay.ramulus.app", hostPublicKey: "pk", accessToken: "tok" }],
      relayEdge: "SIN",
      online: true,
      lastSeenAt: Date.now(),
      boundAt: Date.now(),
    };
    const pairCloudHost = vi.fn(async () => hostEntry.hostId);
    const onPaired = vi.fn();

    const cloudClient = createCloudClient({
      controlPlaneUrl: "https://api.ramulus.app",
      fetch: async (input) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === "/v1/auth/providers") {
          return new Response(
            JSON.stringify({
              controlPlaneUrl: "https://api.ramulus.app",
              relayUrl: "wss://relay.ramulus.app",
              providers: { github: true, google: true, email: true },
              legal: { privacyUrl: "https://ramulus.dev/privacy", termsUrl: "https://ramulus.dev/terms" },
            }),
            { status: 200 },
          );
        }
        if (url.pathname === "/v1/auth/email/start") {
          return new Response(
            JSON.stringify({
              challengeId: "otp_1",
              email: "alice@ramulus.dev",
              expiresAt: Date.now() + 600_000,
              cooldownSec: 45,
            }),
            { status: 200 },
          );
        }
        if (url.pathname === "/v1/auth/email/verify") {
          return new Response(JSON.stringify(session), { status: 200 });
        }
        if (url.pathname === "/v1/hosts") {
          return new Response(JSON.stringify({ hosts: [hostEntry] }), { status: 200 });
        }
        if (url.pathname === "/v1/account") {
          return new Response(JSON.stringify({ ok: true, deletedAccountId: session.user.id }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      },
    });

    const remotePlatform: WorkbenchPlatform = {
      ...webPlatform(),
      remoteHosts: {
        inspect: vi.fn(),
        pair: vi.fn(),
        pairCloudHost,
        pending: () => null,
        pendingRotation: () => null,
        resume: vi.fn(),
        discardPending: vi.fn(),
        rotate: vi.fn(),
      },
    };

    const tablet = buildDeviceEnvironment(
      "medium-sheet",
      "mobile",
      { primaryPointer: "coarse", canHover: false, lastInput: "touch", keyboardMode: "virtual" },
      "android",
    );
    render(
      <DeviceEnvironmentContext.Provider value={tablet}>
        <Harness platform={remotePlatform}>
          <RamulusAccountCard cloudClient={cloudClient} onPaired={onPaired} />
        </Harness>
      </DeviceEnvironmentContext.Provider>,
    );

    expect(screen.getByText("Ramulus Account")).toBeTruthy();
    expect(screen.getByText("Optional")).toBeTruthy();
    expect(screen.getByText("Continue with GitHub")).toBeTruthy();
    expect(screen.getByText("Continue with Google")).toBeTruthy();

    // Expand Email OTP flow
    fireEvent.click(screen.getByText("Continue with Email"));
    fireEvent.change(screen.getByPlaceholderText("you@example.com"), { target: { value: "alice@ramulus.dev" } });
    fireEvent.click(screen.getByText("Send 6-digit code"));

    // Verify 6-digit code
    const otpInput = await screen.findByPlaceholderText("123456");
    fireEvent.change(otpInput, { target: { value: "654321" } });
    fireEvent.click(screen.getByText("Verify & sign in"));

    // Signed-in state shows user, Pro badge, and Layer 1 Host Directory with 1-click Connect!
    await waitFor(() => {
      expect(screen.getByText("Alice")).toBeTruthy();
      expect(screen.getAllByText("Pro").length).toBeGreaterThan(0);
      expect(screen.getByText("Mac Studio")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("Connect"));
    await waitFor(() => {
      expect(pairCloudHost).toHaveBeenCalledWith(hostEntry, session.accessToken, "Android Tablet");
      expect(onPaired).toHaveBeenCalledWith("host_mac_studio");
    });

    // App Store-compliant Delete Account requires exact "DELETE" confirmation
    fireEvent.click(screen.getByText("Delete account"));
    const delBtn = screen.getByText("Delete permanently") as HTMLButtonElement;
    expect(delBtn.disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText("Type DELETE"), { target: { value: "DELETE" } });
    expect(delBtn.disabled).toBe(false);
    fireEvent.click(delBtn);

    await waitFor(() => {
      expect(screen.getByText("Ramulus Account deleted")).toBeTruthy();
    });
  });

  it("rechecks a Host with missing or unusable routes before offering an explicit connection", async () => {
    const session = makeSession();
    saveStoredCloudSession(session);
    const entry: CloudHostDirectoryEntry = {
      hostId: "studio",
      name: "Studio",
      hostPublicKey: "key",
      dataEpoch: "epoch",
      platform: "linux",
      version: "1",
      online: true,
      routes: [],
      relayEdge: null,
      lastSeenAt: Date.now(),
      boundAt: 1,
    };
    const pairCloudHost = vi.fn(async () => entry.hostId);
    const cloud = createCloudClient({
      controlPlaneUrl: "https://example.invalid",
      fetch: async () => Response.json({ hosts: [entry] }),
    });
    const platform: WorkbenchPlatform = {
      ...webPlatform(),
      kind: "mobile",
      remoteHosts: {
        inspect: vi.fn(),
        pair: vi.fn(),
        pairCloudHost,
        pending: () => null,
        pendingRotation: () => null,
        resume: vi.fn(),
        discardPending: vi.fn(),
        rotate: vi.fn(),
      },
    };
    render(
      <Harness platform={platform}>
        <RamulusAccountCard cloudClient={cloud} />
      </Harness>,
    );
    expect(await screen.findByText("Setup needed")).toBeTruthy();
    expect(screen.queryByText("Connect")).toBeNull();
    expect(screen.getByText(/On that computer/)).toBeTruthy();
    entry.routes = [{ kind: "relay", origin: "wss://relay.example.invalid" }];
    fireEvent.click(screen.getByText("Check again"));
    await waitFor(() => expect(screen.getAllByText(/On that computer/)).toHaveLength(2));
    expect(screen.queryByText("Connect")).toBeNull();
    entry.routes = [{ kind: "lan", origin: "http://192.168.0.5:4317" }];
    fireEvent.click(screen.getByText("Check again"));
    const button = await screen.findByText("Connect");
    expect(pairCloudHost).not.toHaveBeenCalled();
    expect(screen.queryByText("Setup needed")).toBeNull();
    fireEvent.click(button);
    await waitFor(() => expect(pairCloudHost).toHaveBeenCalledTimes(1));
  });

  it("checks for publication after approval, then stops polling without pairing", async () => {
    saveStoredCloudSession(makeSession());
    sessionStorage.setItem("ramulus.cloud.pendingDeviceCode", "ABCD-1234");
    const cloud = createCloudClient({ controlPlaneUrl: "https://example.invalid" });
    const list = vi.spyOn(cloud, "listHosts").mockResolvedValue([]);
    const approve = vi
      .spyOn(cloud, "approveDeviceCode")
      .mockResolvedValue({ ok: true, userCode: "ABCD-1234", status: "approved" });
    render(
      <Harness platform={{ ...webPlatform(), kind: "mobile" }}>
        <RamulusAccountCard cloudClient={cloud} />
      </Harness>,
    );
    await waitFor(() => expect(list).toHaveBeenCalledOnce());
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    });
    expect(approve).toHaveBeenCalledOnce();
    expect(sessionStorage.getItem("ramulus.cloud.pendingDeviceCode")).toBeNull();
    const ready: CloudHostDirectoryEntry = {
      hostId: "linux",
      hostPublicKey: "key",
      dataEpoch: "epoch",
      platform: "linux",
      name: "Linux tablet",
      version: "0.1.7-nightly.123",
      routes: [{ kind: "lan", origin: "http://192.168.1.5:14317" }],
      online: true,
      lastSeenAt: 1,
      boundAt: 1,
      relayEdge: null,
    };
    list.mockResolvedValue([ready]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3600);
    });
    expect(screen.getByText("Linux tablet")).toBeTruthy();
    expect(list).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000);
    });
    expect(list).toHaveBeenCalledTimes(5);
    expect(approve).toHaveBeenCalledOnce();
  });

  it("brings a pending device code to the top and requires an explicit decision", async () => {
    saveStoredCloudSession(makeSession());
    sessionStorage.setItem("ramulus.cloud.pendingDeviceCode", "ABCD-1234");
    const cloud = createCloudClient({
      controlPlaneUrl: "https://example.invalid",
      fetch: async () => Response.json({ hosts: [] }),
    });
    const approve = vi
      .spyOn(cloud, "approveDeviceCode")
      .mockResolvedValue({ ok: true, status: "denied", userCode: "ABCD-1234" });
    render(
      <Harness platform={{ ...webPlatform(), kind: "mobile" }}>
        <RamulusAccountCard cloudClient={cloud} />
      </Harness>,
    );
    const code = screen.getByDisplayValue("ABCD-1234");
    expect(code.closest("details")?.open).toBe(true);
    expect(screen.getByText(/Only approve a code/)).toBeTruthy();
    expect(approve).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(await screen.findByText("Device sign-in denied.")).toBeTruthy();
    expect(approve).toHaveBeenCalledWith(makeSession().accessToken, "ABCD-1234", "deny");
    expect(sessionStorage.getItem("ramulus.cloud.pendingDeviceCode")).toBeNull();
  });

  it("dismisses an incoming code before sign-in without approving or denying it", async () => {
    sessionStorage.setItem("ramulus.cloud.pendingDeviceCode", "ABCD-1234");
    const cloud = createCloudClient({ controlPlaneUrl: "https://example.invalid" });
    const approve = vi.spyOn(cloud, "approveDeviceCode");
    render(
      <Harness platform={{ ...webPlatform(), kind: "mobile" }}>
        <RamulusAccountCard cloudClient={cloud} />
      </Harness>,
    );
    expect(screen.getByText("ABCD-1234")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("ABCD-1234")).toBeNull();
    expect(sessionStorage.getItem("ramulus.cloud.pendingDeviceCode")).toBeNull();
    expect(approve).not.toHaveBeenCalled();
  });

  it("never overlaps device polls and stops a stalled request when the code expires", async () => {
    const startCloudDeviceAuth = vi.fn(async () => ({
      userCode: "ABCD-1234",
      deviceCode: "12345678",
      interval: 3,
      expiresIn: 12,
      verificationUri: "https://example.invalid/device",
      verificationUriComplete: "https://example.invalid/device?code=ABCD-1234",
    }));
    const pollCloudDeviceAuth = vi.fn((_id: string, _signal?: AbortSignal) => new Promise<never>(() => {}));
    const cloud = createCloudClient({ controlPlaneUrl: "https://example.invalid" });
    render(
      <Harness
        platform={{ ...webPlatform(), kind: "desktop" }}
        clientPatch={{
          startCloudDeviceAuth,
          pollCloudDeviceAuth,
          getCloudAccount: async () => {
            throw new Error("offline");
          },
        }}
      >
        <RamulusAccountCard cloudClient={cloud} />
      </Harness>,
    );
    fireEvent.click(screen.getByText("Use another device to sign in here"));
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByText("Generate sign-in code"));
    });
    expect(screen.getByText("ABCD-1234")).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(pollCloudDeviceAuth).toHaveBeenCalledTimes(1);
    const signal = pollCloudDeviceAuth.mock.calls[0]?.[1];
    expect(signal?.aborted).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(signal?.aborted).toBe(true);
    expect(screen.getByText("This code has expired")).toBeTruthy();
    expect(screen.queryByText("ABCD-1234")).toBeNull();
  });

  it("uses the live remote device routes and status when the account directory is stale", async () => {
    saveStoredCloudSession(makeSession());
    const source: HostSourceSummary = {
      key: "studio",
      reference: "studio",
      name: "Studio",
      alias: "Desk Mac",
      local: false,
      enabled: true,
      path: "relay",
      host: { id: "studio", name: "Studio", kind: "remote", status: "online", version: "1" },
      paths: ["tailscale", "relay"],
      mode: "auto",
      connection: "live",
      error: null,
      observations: [],
      observedAt: Date.now(),
      capabilities: ["read"],
      authorization: null,
    };
    const cloud = createCloudClient({
      controlPlaneUrl: "https://example.invalid",
      fetch: async () =>
        Response.json({
          hosts: [
            {
              hostId: "studio",
              hostPublicKey: "key",
              dataEpoch: "epoch",
              name: "Studio",
              platform: "darwin",
              version: "1",
              online: false,
              routes: [{ kind: "relay", origin: "wss://relay.example.invalid" }],
              relayEdge: null,
              lastSeenAt: 1,
              boundAt: 1,
            },
          ],
        }),
    });
    render(
      <Harness platform={{ ...webPlatform(), kind: "mobile" }} source={source}>
        <RamulusAccountCard cloudClient={cloud} />
      </Harness>,
    );
    const card = (await screen.findByText("Desk Mac")).closest(".rm-acct-host-item")!;
    expect(card.textContent).toContain("Tailscale");
    expect(card.textContent).toContain("Connected");
    expect(card.querySelector(".is-current")?.textContent).toContain("Relay");
    expect(card.textContent).toContain("Directory updated");
    expect(card.textContent).not.toContain("Online");
    expect(card.textContent).not.toContain("This computer");
    expect(card.textContent).not.toContain("Offline");
  });

  it("does not turn a failed directory read into an offline verdict for cached Hosts", async () => {
    saveStoredCloudSession(makeSession());
    setCloudDirectoryHostsSnapshot([
      {
        hostId: "studio",
        hostPublicKey: "key",
        dataEpoch: "epoch",
        name: "Studio",
        platform: "darwin",
        version: "1",
        online: true,
        activeAgentCount: 9,
        routes: [],
        relayEdge: null,
        lastSeenAt: Date.now() - 60000,
        boundAt: 1,
      },
    ]);
    const cloud = createCloudClient({
      controlPlaneUrl: "https://example.invalid",
      fetch: async () => new Response(null, { status: 503 }),
    });
    render(
      <Harness platform={{ ...webPlatform(), kind: "mobile" }}>
        <RamulusAccountCard cloudClient={cloud} />
      </Harness>,
    );
    const row = (await screen.findByText(/Directory updated/)).closest(".rm-acct-directory-row")!;
    expect(row.textContent).toContain("Studio");
    expect(row.textContent).not.toMatch(/Offline|Online|9 active|Connected/);
  });

  it("shows a recoverable Host heartbeat failure without exposing server messages or stale warnings after Sync", async () => {
    const session = makeSession();
    saveStoredCloudSession(session);
    const status: CloudBindingStatus = {
      enabled: true,
      controlPlaneUrl: "https://example.invalid",
      bound: true,
      user: session.user,
      entitlements: session.entitlements,
      entitlementsValid: true,
      entitlementsSource: "verified",
      boundAt: 1,
      lastHeartbeatAt: 100,
      heartbeatFailure: "sign_in",
      lastError: "private server details",
    };
    const refreshCloudAccount = vi.fn(async () => ({
      ...status,
      lastError: null,
      lastHeartbeatAt: Date.now(),
      heartbeatFailure: undefined,
    }));
    const cloud = createCloudClient({
      controlPlaneUrl: "https://example.invalid",
      fetch: async () => Response.json({ hosts: [] }),
    });
    render(
      <Harness
        platform={{ ...webPlatform(), kind: "desktop" }}
        clientPatch={{ getCloudAccount: async () => status, refreshCloudAccount }}
      >
        <RamulusAccountCard cloudClient={cloud} />
      </Harness>,
    );
    expect(await screen.findByText(/Sign in again to resume Host updates/)).toBeTruthy();
    expect(screen.queryByText(/private server/)).toBeNull();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Sync" }));
    await waitFor(() => expect(screen.queryByText(/Sign in again to resume Host updates/)).toBeNull());
    expect(refreshCloudAccount).toHaveBeenCalledTimes(1);
  });

  it("renders air-gapped disabled notice cleanly when Host sets RAMULUS_CLOUD_URL=off", async () => {
    const disabledStatus: CloudBindingStatus = {
      enabled: false,
      controlPlaneUrl: null,
      bound: false,
      user: null,
      entitlements: null,
      entitlementsValid: false,
      entitlementsSource: "none",
      boundAt: null,
      lastHeartbeatAt: null,
      lastError: null,
    };

    render(
      <Harness
        platform={{ ...webPlatform(), kind: "desktop" }}
        clientPatch={{ getCloudAccount: async () => disabledStatus }}
      >
        <RamulusAccountCard />
      </Harness>,
    );

    await waitFor(() => {
      expect(screen.getByText(/RAMULUS_CLOUD_URL=off/i)).toBeTruthy();
    });
    expect(screen.queryByText("Continue with GitHub")).toBeNull();
  });
});
