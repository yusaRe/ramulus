import { createHostStore, type HostSourceSummary, type HostStore } from "@ramulus/client";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { runCommand } from "../host.tsx";
import { webPlatform } from "../platform.ts";
import { Workbench } from "../Workbench.tsx";

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
  window.dispatchEvent(new Event("resize"));
}

function withDirectory(
  baseStore: HostStore,
  hostSources: HostSourceSummary[],
  sourceForWorkspace: (wsId: string) => HostSourceSummary | undefined,
): HostStore {
  let lastBase = baseStore.getState();
  let cached = { ...lastBase, hostSources };
  const sourceForProject = () => hostSources[0];
  return {
    ...baseStore,
    getState: () => {
      const cur = baseStore.getState();
      if (cur !== lastBase) {
        lastBase = cur;
        cached = { ...cur, hostSources };
      }
      return cached;
    },
    isLocalWorkspace: (wsId: string) => Boolean(sourceForWorkspace(wsId)?.local),
    connectionForWorkspace: (wsId: string) => sourceForWorkspace(wsId)?.connection ?? baseStore.getState().connection,
    directory: {
      add: async () => {},
      remove: async () => {},
      connect: async () => {},
      setMode: async () => {},
      setAlias: async () => {},
      recheck: vi.fn(async () => {}),
      commandOn: (_key, type, input, commandId) => baseStore.command(type, input, commandId),
      recoverOn: async () => null,
      executors: () => [],
      sourceForWorkspace,
      sourceForProject,
    },
  };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("Workbench topbar breadcrumb", () => {
  it("deduplicates shared GitHub avatars across Project/Workspace, renders chevron separators and branch pill, and collapses same-name Project/Workspace", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);

      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await waitFor(() => {
        expect(container.querySelector('.crumb [data-act="crumb-ws"]')).not.toBeNull();
      });

      // Fixture default opens w-main ("主检出") under p-ramulus ("Ramulus"), both sharing github owner "ramulus".
      const projectBtn = container.querySelector<HTMLButtonElement>('.crumb [data-act="crumb-project"]');
      const wsBtn = container.querySelector<HTMLButtonElement>('.crumb [data-act="crumb-ws"]');
      const brPill = container.querySelector<HTMLElement>(".crumb .br");
      const projectSep = container.querySelector<HTMLElement>('.crumb [data-sep="project"]');
      const wsSep = container.querySelector<HTMLElement>('.crumb [data-sep="ws"]');

      expect(projectBtn?.querySelector(".crumb-label")?.textContent).toBe("Ramulus");
      expect(wsBtn?.querySelector(".crumb-label")?.textContent).toBe("主检出");
      expect(wsBtn?.classList.contains("is-dup-av")).toBe(true);
      expect(wsBtn?.querySelector(".crumb-av-dup")).not.toBeNull();
      expect(projectSep?.querySelector('svg[data-ic="chev"]')).not.toBeNull();
      expect(wsSep?.querySelector('svg[data-ic="chev"]')).not.toBeNull();
      expect(brPill?.querySelector(".br-name")?.textContent).toBe("main");
      expect(brPill?.getAttribute("data-worktree")).toBeNull();

      // Switch to worktree workspace ("渲染器实验"): branch pill carries data-worktree="true".
      const wtAgentRow = container.querySelector<HTMLElement>('.row[data-node="a:a-scroll"]');
      if (wtAgentRow) {
        fireEvent.click(wtAgentRow);
        await waitFor(() => {
          expect(container.querySelector(".crumb .br")?.getAttribute("data-worktree")).toBe("true");
        });
        expect(container.querySelector(".crumb .br .br-name")?.textContent).toBe("rebuild-desktop-renderer");
      }

      // Rename w-main to match its Project ("Ramulus"): Project and Workspace collapse into one segment.
      const res = await runCommand(store, "workspace.rename", { workspaceId: "w-main", name: "Ramulus" });
      expect(res.error).toBeNull();
      const mainAgentRow = container.querySelector<HTMLElement>('.row[data-node="a:a-wiki"]');
      if (mainAgentRow) fireEvent.click(mainAgentRow);

      await waitFor(() => {
        expect(container.querySelector('.crumb [data-act="crumb-ws"] .crumb-label')?.textContent).toBe("Ramulus");
      });
      expect(container.querySelector('.crumb [data-act="crumb-project"]')).toBeNull();
      expect(container.querySelector('.crumb [data-sep="project"]')).toBeNull();
      expect(container.querySelector('.crumb [data-act="crumb-ws"]')?.classList.contains("is-dup-av")).toBe(false);
      expect(container.querySelector(".crumb .br .br-name")?.textContent).toBe("main");
    } finally {
      store.stop();
    }
  }, 15_000);

  it("keeps distinct avatars for Personal project + Home workspace and renders avatar on Project detail tab", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);

      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await waitFor(() => {
        expect(container.querySelector('.crumb [data-act="crumb-project"]')).not.toBeNull();
      });

      // Click the Project crumb button -> opens project detail tab with avatar next to title.
      const projectBtn = container.querySelector<HTMLButtonElement>('.crumb [data-act="crumb-project"]');
      expect(projectBtn).not.toBeNull();
      if (projectBtn) fireEvent.click(projectBtn);

      await waitFor(() => {
        expect(container.querySelector(".crumb .cur.crumb-cur-with-av .eav")).not.toBeNull();
      });
    } finally {
      store.stop();
    }
  }, 15_000);

  it("renders a single interactive topbar ConnectionTag on the right without duplicating HostChip in breadcrumb, thread, or single-host inspector", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(client, { reconnectDelayMs: 50 });
    const remoteSource: HostSourceSummary = {
      key: "remote-mac",
      reference: "host:remote-mac",
      host: { id: "remote-mac", name: "This Mac", kind: "local", status: "online", version: "1.0.0" },
      name: "This Mac",
      local: false,
      enabled: true,
      path: "lan",
      observations: [],
      observedAt: Date.now(),
      capabilities: ["read", "operate"],
      authorization: null,
      paths: ["lan"],
      mode: "auto",
      connection: "live",
      error: null,
      rttMs: 7,
    };
    const store = withDirectory(baseStore, [remoteSource], () => remoteSource);
    try {
      setViewport(1440, 900);
      const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(baseStore.getState().connection).toBe("live"));
      await waitFor(() => expect(container.querySelector('.crumb [data-act="crumb-ws"]')).not.toBeNull());

      // Exactly ONE Host status pill in the topbar: the interactive ConnectionTag on the right, NEVER in .crumb.
      expect(container.querySelectorAll(".crumb .host-chip")).toHaveLength(0);
      const topbarHostChips = container.querySelectorAll(".topbar .host-chip");
      expect(topbarHostChips).toHaveLength(1);
      const connTag = container.querySelector<HTMLButtonElement>(".topbar > .host-chip.conn-tag");
      expect(connTag).not.toBeNull();
      expect(connTag?.dataset.remote).toBe("true");
      expect(connTag?.querySelector(".host-chip-name")?.textContent).toBe("Mac");
      expect(connTag?.querySelector(".host-chip-route")).toBeNull();
      expect(connTag?.querySelector(".host-chip-rtt")).toBeNull();
      fireEvent.click(connTag as HTMLButtonElement);
      await waitFor(() => expect(document.querySelector(".conn-pop .host-chip-rtt")?.textContent).toBe("7ms"));
      fireEvent.keyDown(document, { key: "Escape" });

      // Single-pane remote conversation, single-Host sidebar, and single-Host right inspector must NOT duplicate the Host chip.
      expect(container.querySelector(".conv-lineage .host-chip")).toBeNull();
      expect(container.querySelector(".rctx .host-chip")).toBeNull();
      expect(container.querySelector(".sb-host-head")).toBeNull();
    } finally {
      setViewport(prevW, prevH);
      baseStore.stop();
      client.dispose();
    }
  }, 15_000);

  it("keeps a draft, sidebar and connection on the same Personal Host after switching and editing an alias", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(client);
    const makeSource = (key: string, name: string): HostSourceSummary => ({
      key,
      name,
      host: { id: key, name, kind: "remote", status: "online", version: "1.0.0" },
      reference: null,
      local: false,
      enabled: true,
      path: "relay",
      observations: [],
      observedAt: null,
      capabilities: ["read", "operate"],
      authorization: null,
      paths: ["relay"],
      mode: "auto",
      connection: "live",
      error: null,
    });
    const linux = makeSource("linux", "Pad Linux");
    const mac = makeSource("mac", "Ramulus Nightly · This Mac");
    const sources = [linux, mac];
    const base = withDirectory(baseStore, sources, (id) => (id.endsWith("-mac") ? mac : linux));
    const setAlias = vi.fn(async () => {});
    const projects = sources.map(({ key }, i) => ({ id: `p-${key}`, name: "Personal", personal: true, createdAt: i }));
    const workspaces = sources.map(({ key }, i) => ({
      id: `w-home-${key}`,
      projectId: `p-${key}`,
      hostId: key,
      name: "Personal Space",
      path: "/home/demo/Personal",
      role: "home" as const,
      primary: false,
      branch: null,
      worktree: false,
      archived: false,
      unavailable: null,
      createdAt: i,
    }));
    let last: ReturnType<typeof base.getState> | undefined;
    let projected: ReturnType<typeof base.getState>;
    const store: HostStore = {
      ...base,
      directory: { ...base.directory!, sourceForProject: (id) => (id === "p-mac" ? mac : linux), setAlias },
      getState: () => {
        const state = base.getState();
        if (last !== state) {
          last = state;
          projected = { ...state, projects, workspaces, agents: [] };
        }
        return projected;
      },
    };
    try {
      const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      const check = (key: string, label: string) => {
        expect(container.querySelector(".new-target-seg.is-project .nt-name")?.textContent).toBe(label);
        expect(container.querySelector(".crumb [data-personal-host] .crumb-label")?.textContent).toBe(label);
        expect(container.querySelector(".conn-tag .host-chip-name")?.textContent).toBe(label);
        expect(container.querySelector('.row.ws[aria-current="true"]')?.getAttribute("data-node")).toBe(
          `w:w-home-${key}`,
        );
        expect(container.querySelector(`.row[data-node="p:p-${key}"]`)?.textContent).toContain(label);
      };
      await waitFor(() => check("linux", "Pad Linux"));
      fireEvent.click(container.querySelector(".new-target-seg.is-project")!);
      fireEvent.click(document.querySelector('.tpk-row[data-project-id="p-mac"]')!);
      await waitFor(() => check("mac", "Mac"));
      const row = container.querySelector<HTMLElement>('.row[data-node="p:p-mac"]')!;
      fireEvent.contextMenu(row);
      const action = await waitFor(() => {
        const el = document.querySelector<HTMLElement>('.mi [data-ic="server"]')?.closest(".mi");
        expect(el).toBeTruthy();
        return el!;
      });
      fireEvent.click(action);
      const input = await within(document.body).findByRole("textbox", { name: /Local alias|本地别名/ });
      fireEvent.change(input, { target: { value: "  Desk Mac  " } });
      fireEvent.submit(input.closest("form")!);
      await waitFor(() => expect(setAlias).toHaveBeenCalledWith("mac", "Desk Mac"));
      expect(projects.map((p) => p.name)).toEqual(["Personal", "Personal"]);
    } finally {
      baseStore.stop();
      client.dispose();
    }
  });

  it("updates the single topbar ConnectionTag across workspace switches and isolates sibling failures to the popover", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(client, { reconnectDelayMs: 50 });
    const localSource: HostSourceSummary = {
      key: "local",
      reference: null,
      host: { id: "local", name: "This Mac", kind: "local", status: "online", version: "1.0.0" },
      name: "This Mac",
      local: true,
      enabled: true,
      path: null,
      observations: [],
      observedAt: Date.now(),
      capabilities: ["read", "operate", "admin"],
      authorization: null,
      paths: [],
      mode: "auto",
      connection: "live",
      error: null,
      rttMs: 2,
    };
    const remoteSource: HostSourceSummary = {
      key: "studio-mac",
      reference: "host:studio-mac",
      host: { id: "studio-mac", name: "Studio Mac", kind: "local", status: "online", version: "1.0.0" },
      name: "Studio Mac",
      local: false,
      enabled: true,
      path: "tailscale",
      observations: [],
      observedAt: Date.now(),
      capabilities: ["read", "operate"],
      authorization: null,
      paths: ["tailscale"],
      mode: "auto",
      connection: "live",
      error: null,
      rttMs: 18,
    };
    const degradedSource: HostSourceSummary = {
      ...remoteSource,
      key: "linux-box",
      reference: "host:linux-box",
      host: { id: "linux-box", name: "Linux Box", kind: "local", status: "online", version: "1.0.0" },
      name: "Linux Box",
      path: "relay",
      connection: "reconnecting",
      rttMs: null,
    };

    // w-main ("主检出") -> Studio Mac (remote), w-scroll ("渲染器实验") -> This Mac (local)
    const mapSource = (wsId: string) => (wsId === "w-main" ? remoteSource : localSource);
    const healthyStore = withDirectory(baseStore, [localSource, remoteSource], mapSource);
    try {
      setViewport(1440, 900);
      const { container, rerender } = render(
        <Workbench store={healthyStore} platform={webPlatform()} storageKey={null} synthetic />,
      );
      await waitFor(() => expect(baseStore.getState().connection).toBe("live"));
      await waitFor(() => {
        const tag = container.querySelector<HTMLButtonElement>(".topbar > .conn-tag");
        expect(tag?.textContent).toContain("Studio Mac");
      });

      // Keep the active machine name in the topbar and measurements in its popover.
      expect(container.querySelectorAll(".crumb .host-chip")).toHaveLength(0);
      const remoteTag = container.querySelector<HTMLButtonElement>(".topbar > .conn-tag");
      expect(remoteTag?.dataset.remote).toBe("true");
      expect(remoteTag?.querySelector(".host-chip-route")).toBeNull();
      expect(remoteTag?.querySelector(".host-chip-rtt")).toBeNull();

      // Opening ConnectionPopover marks the active Host row with data-active="true".
      fireEvent.click(remoteTag as HTMLButtonElement);
      await waitFor(() => expect(document.querySelector(".pop.conn-pop")).not.toBeNull());
      const activeRows = document.querySelectorAll('.pop.conn-pop .conn-pop-row[data-active="true"]');
      expect(activeRows).toHaveLength(1);
      expect(activeRows[0]?.textContent).toContain("Studio Mac");
      expect(activeRows[0]?.querySelector(".host-chip-route")?.textContent).toBe("Tailscale");
      expect(activeRows[0]?.querySelector(".host-chip-rtt")?.textContent).toBe("18ms");
      fireEvent.keyDown(document, { key: "Escape" });

      // Switch to local workspace ("渲染器实验"): same right slot updates to local Host without route/RTT noise.
      const wtAgentRow = container.querySelector<HTMLElement>('.row[data-node="a:a-scroll"]');
      expect(wtAgentRow).not.toBeNull();
      fireEvent.click(wtAgentRow as HTMLElement);
      await waitFor(() => {
        const tag = container.querySelector<HTMLButtonElement>(".topbar > .conn-tag");
        expect(tag?.dataset.local).toBe("true");
        expect(tag?.textContent).toContain("This Mac");
      });
      const localTag = container.querySelector<HTMLButtonElement>(".topbar > .conn-tag");
      expect(localTag?.querySelector(".host-chip-route")).toBeNull();
      expect(localTag?.querySelector(".host-chip-rtt")).toBeNull();
      expect(container.querySelectorAll(".crumb .host-chip")).toHaveLength(0);

      // An unrelated outage belongs only to the affected machine row.
      const mainAgentRow = container.querySelector<HTMLElement>('.row[data-node="a:a-wiki"]');
      if (mainAgentRow) fireEvent.click(mainAgentRow);
      const partialStore = withDirectory(baseStore, [localSource, remoteSource, degradedSource], mapSource);
      rerender(<Workbench store={partialStore} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => {
        const tag = container.querySelector<HTMLButtonElement>(".topbar > .conn-tag");
        expect(tag?.textContent).toContain("Studio Mac");
        expect(tag?.dataset.conn).toBe("live");
        expect(tag?.querySelector(".conn-tag-fleet")).toBeNull();
      });
      fireEvent.click(container.querySelector<HTMLButtonElement>(".topbar > .conn-tag")!);
      await waitFor(() =>
        expect(document.querySelector('.conn-pop-row[data-conn="reconnecting"]')?.textContent).toContain("Linux Box"),
      );
    } finally {
      setViewport(prevW, prevH);
      baseStore.stop();
      client.dispose();
    }
  }, 15_000);
});
