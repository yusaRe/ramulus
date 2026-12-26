// @vitest-environment happy-dom
import {
  createCloudClient,
  createHostStore,
  loadStoredCloudSession,
  saveLocalSyncState,
  saveStoredCloudSession,
  saveStoredSyncKey,
} from "@ramulus/client";
import type { CloudHostDirectoryEntry, CloudSessionTokens } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import {
  broadcastCloudAuthUpdated,
  ensureFreshCloudSession,
  resetCloudAccountStateForTest,
  setCloudDirectoryHostsSnapshot,
  setCloudSyncSnapshot,
  useCloudDirectoryRouteHealing,
} from "../../model/use-cloud-account.ts";
import { type WorkbenchPlatform, webPlatform } from "../../platform.ts";
import { createShellApi, type ShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import { createUiStore, UiContext } from "../../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../../ui/overlays.tsx";
import { Workbench } from "../../Workbench.tsx";
import { createWorkbenchActions } from "../../workbench/actions.tsx";
import { workbenchDest } from "../../workbench/index.tsx";
import { AccountPage } from "../AccountPage.tsx";
import { DataPage } from "../DataPage.tsx";
import { CloudHostFleetBanner } from "./RamulusAccountCard.tsx";

const TEST_UID = "u_int_alice";

beforeEach(() => {
  // The tested account client is injected. Background hooks must stay offline.
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
});

afterEach(() => {
  cleanup();
  saveStoredCloudSession(null);
  saveStoredSyncKey(TEST_UID, null);
  saveLocalSyncState(TEST_UID, null);
  resetCloudAccountStateForTest();
  vi.restoreAllMocks();
});

const testI18n = createI18n("en");

function makeSession(overrides: Partial<CloudSessionTokens["user"]> = {}): CloudSessionTokens {
  const now = Date.now();
  return {
    accessToken: "eyJ0eXAiOiJKV1QiLCJhbGciOiJFZERTQSJ9.int_access.sig",
    refreshToken: "rmr_int_refresh_1234567890",
    expiresAt: now + 900_000,
    user: {
      id: TEST_UID,
      email: "alice@ramulus.dev",
      emailVerified: true,
      displayName: "Alice Lin",
      avatarUrl: null,
      plan: "pro",
      createdAt: now,
      ...overrides,
    },
    entitlements: {
      accountId: TEST_UID,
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
    entitlementsJwt: "eyJ0eXAiOiJKV1QiLCJhbGciOiJFZERTQSJ9.int_ent.sig",
  };
}

function Harness({ platform, children }: { platform?: WorkbenchPlatform; children: React.ReactNode }) {
  const rawClient = createFixtureClient({ latencyMs: 0, script: false });
  const store = createHostStore(rawClient, { reconnectDelayMs: 10 });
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

describe("Cloud Account Shell, Avatar, Host Fleet Banner & Sync integration", () => {
  it("renews the bound Desktop login via the Host and never retries an uncertain rotation in Cloud", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const cur = { ...makeSession(), sessionId: "desktop-1", expiresAt: Date.now() - 1000 };
    saveStoredCloudSession(cur);
    const localCloudAccess = vi.fn(async () => ({
      ...cur,
      accessToken: "new-access-credential",
      expiresAt: Date.now() + 3600000,
    }));
    const store = createHostStore(Object.assign(client, { localCloudAccess }), {});
    function Mounted() {
      useCloudDirectoryRouteHealing(store, false);
      return null;
    }
    const ui = render(<Mounted />);
    const cloud = createCloudClient({ controlPlaneUrl: "https://example.invalid" });
    const rotate = vi.spyOn(cloud, "refreshSession");
    try {
      expect((await ensureFreshCloudSession(cloud))?.accessToken).toBe("new-access-credential");
      expect(loadStoredCloudSession()?.refreshToken).toBe(cur.refreshToken);
      expect(localCloudAccess).toHaveBeenCalledTimes(1);
      const managed = loadStoredCloudSession();
      expect(managed?.hostManaged).toBe(true);
      saveStoredCloudSession({ ...cur, hostManaged: true });
      localCloudAccess.mockRejectedValueOnce(new TypeError("Host unavailable"));
      expect(await ensureFreshCloudSession(cloud)).toBeNull();
      expect(rotate).not.toHaveBeenCalled();
      ui.unmount();
      expect(await ensureFreshCloudSession(cloud)).toBeNull();
      expect(rotate).not.toHaveBeenCalled();
      saveStoredCloudSession({ ...cur, sessionId: "separate-browser-login" });
      rotate.mockResolvedValueOnce({
        ...cur,
        accessToken: "browser-access-credential",
        expiresAt: Date.now() + 3600000,
      });
      expect((await ensureFreshCloudSession(cloud))?.accessToken).toBe("browser-access-credential");
      expect(rotate).toHaveBeenCalledTimes(1);
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("shows optional 1-click GitHub/Google/Email sign-in in AvatarMenu when signed out, and profile initials when signed in", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 10 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      // Signed out: calm avatar button opens AvatarMenu with direct 1-click GitHub / Google / Email buttons
      const avatarBtn = screen.getByRole("button", { name: /账户与设置|Account & settings/i });
      expect(avatarBtn.querySelector(".dot")).toBeNull();
      fireEvent.click(avatarBtn);
      expect(document.querySelector(".avatar-menu .who .dot")).toBeNull();
      expect(screen.getByRole("button", { name: "GitHub" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Google" })).toBeTruthy();
      const emailBtn = screen.getByRole("button", { name: /邮箱|Email/i });
      expect(emailBtn).toBeTruthy();

      // Clicking Email opens the direct Ramulus Account sign-in modal with local-only dismiss
      fireEvent.click(emailBtn);
      // The email dialog module loads on first use.
      expect(await screen.findByRole("dialog")).toBeTruthy();
      const dismissBtn = screen.getByRole("button", { name: /继续仅本地使用|Continue local only/i });
      expect(dismissBtn).toBeTruthy();
      fireEvent.click(dismissBtn);

      // Sign in reactively -> Avatar button immediately reflects real initials ("AL") with no host dot
      broadcastCloudAuthUpdated({ session: makeSession() });
      await waitFor(() => {
        expect(screen.getByText("AL")).toBeTruthy();
      });
      const signedInAvatarBtn = screen.getByRole("button", { name: /Alice Lin/i });
      expect(signedInAvatarBtn.querySelector(".dot")).toBeNull();
      fireEvent.click(signedInAvatarBtn);
      expect(document.querySelector(".avatar-menu .who .dot")).toBeNull();
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("renders CloudHostFleetBanner with 1-click Connect for unconnected Cloud Hosts", async () => {
    const session = makeSession();
    broadcastCloudAuthUpdated({ session });
    const entry: CloudHostDirectoryEntry = {
      hostId: "host_studio_99",
      hostPublicKey: "MCowBQYDK2VwAyEAstudio",
      dataEpoch: "epoch_studio",
      name: "Studio Mac",
      platform: "darwin",
      version: "0.1.0",
      routes: [{ kind: "relay", origin: "wss://relay.ramulus.app", hostPublicKey: "pk", accessToken: "tok" }],
      relayEdge: "SIN",
      online: true,
      lastSeenAt: Date.now(),
      boundAt: Date.now(),
    };
    setCloudDirectoryHostsSnapshot([entry, { ...entry, name: "Headless Linux", hostId: "linux", routes: [] }]);

    const pairCloudHost = vi.fn(async () => entry.hostId);
    const onPaired = vi.fn();

    render(
      <Harness
        platform={{
          ...webPlatform(),
          kind: "web",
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
        }}
      >
        <CloudHostFleetBanner onPaired={onPaired} />
      </Harness>,
    );

    expect(screen.getByText("Studio Mac")).toBeTruthy();
    expect(screen.getByText("Headless Linux")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
    expect(screen.queryByText(/Connect all/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => {
      expect(pairCloudHost).toHaveBeenCalledWith(entry, session.accessToken, expect.any(String));
      expect(onPaired).toHaveBeenCalledWith("host_studio_99");
    });
  });

  it("yields legacy Host Preference Sync cleanly in DataPage when E2EE Cloud Sync is unlocked and managing preferences", () => {
    const session = makeSession();
    saveStoredSyncKey(TEST_UID, {
      rawKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      kdfSalt: "c2FsdA==",
      kdfIterations: 310_000,
      keyCheck: "check",
      vaultVersion: 1,
      unlockedAt: Date.now(),
    });
    saveLocalSyncState(TEST_UID, {
      cursor: 1,
      vaultVersion: 1,
      pendingConflicts: [],
      namespaceCursors: {},
      syncEnabled: true,
      pushEnabled: true,
      lastSyncedAt: Date.now(),
      enabledNamespaces: {
        preferences: true,
        host_aliases: true,
        library: true,
        workspace_blueprints: true,
        companion_personas: true,
        prompt_templates: false,
      },
      versions: {},
      digests: {},
      tombstones: {},
      lastError: null,
    });
    broadcastCloudAuthUpdated({ session });
    setCloudSyncSnapshot({ vaultConfigured: true, syncError: null });

    render(
      <Harness>
        <DataPage />
      </Harness>,
    );

    expect(screen.getByText("Currently synced automatically by zero-knowledge E2EE Cloud Sync above.")).toBeTruthy();
  });

  it("renders dedicated AccountPage with optional local-first messaging when signed out", () => {
    render(
      <Harness>
        <AccountPage />
      </Harness>,
    );

    expect(screen.getByRole("heading", { level: 1, name: "Ramulus Account" })).toBeTruthy();
    expect(screen.getByText("Optional")).toBeTruthy();
  });
});
