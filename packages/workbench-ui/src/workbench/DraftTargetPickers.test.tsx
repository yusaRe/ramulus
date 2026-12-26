import { CommandOutcomeUnknownError, createHostStore, type HostSourceSummary } from "@ramulus/client";
import { type Agent, GitBranchListResult, type Host, type Project, type Receipt, type Workspace } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { buildHostLabels } from "../host/display-names.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider, useT } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { createShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { draftBlobStore } from "../state/draft-store.ts";
import { activeKey, createGroup } from "../state/layout.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { createWorkbenchActions } from "./actions.tsx";
import {
  buildProjectSummaries,
  buildWorkspaceTargetSections,
  DraftTargetBar,
  DraftTrayActions,
  type DraftWorktreeState,
  orderProjectWorkspaces,
  pickDefaultWorkspaceForProject,
} from "./DraftTargetPickers.tsx";
import { workbenchDest } from "./index.tsx";
import { NewAgentDraft } from "./NewAgent.tsx";

afterEach(() => cleanup());

const LOCAL_HOST: Host = {
  id: "host-local",
  name: "This Mac",
  kind: "local",
  status: "online",
  version: "0.1.0",
};

const REMOTE_HOST: Host = {
  id: "host-arm",
  name: "UserLAnd ARM64",
  kind: "remote",
  status: "online",
  version: "0.1.0",
};

const LOCAL_SOURCE: HostSourceSummary = {
  key: "local",
  reference: null,
  host: LOCAL_HOST,
  name: "This Mac",
  local: true,
  enabled: true,
  connection: "live",
  path: null,
  observations: [],
  observedAt: null,
  capabilities: ["read", "operate"],
  authorization: null,
  paths: [],
  mode: "auto",
  error: null,
  rttMs: 1,
};

const REMOTE_SOURCE: HostSourceSummary = {
  key: "peer-arm",
  reference: "100.64.0.10",
  host: REMOTE_HOST,
  name: "UserLAnd ARM64",
  local: false,
  enabled: true,
  connection: "live",
  path: "tailscale",
  observations: [],
  observedAt: null,
  capabilities: ["read", "operate"],
  authorization: null,
  paths: ["tailscale"],
  mode: "auto",
  error: null,
  rttMs: 24,
};

const SAMPLE_PROJECTS: Project[] = [
  {
    id: "proj-personal",
    name: "Personal",
    personal: true,
    createdAt: 1,
  },
  {
    id: "proj-ramulus",
    name: "ramulus",
    personal: false,
    createdAt: 2,
  },
  {
    id: "proj-empty",
    name: "Sandbox",
    personal: false,
    createdAt: 3,
  },
];

const SAMPLE_WORKSPACES: Workspace[] = [
  {
    id: "ws-home",
    projectId: "proj-personal",
    hostId: "host-local",
    name: "Personal Space",
    path: "/Users/dev/Ramulus/Personal",
    branch: null,
    role: "home",
    primary: true,
    worktree: false,
    archived: false,
    unavailable: null,
    createdAt: 1,
  },
  {
    id: "ws-companion",
    projectId: "proj-personal",
    hostId: "host-local",
    name: "Companion",
    path: "/Users/dev/Ramulus/Companion",
    branch: null,
    role: "companion",
    primary: false,
    worktree: false,
    archived: false,
    unavailable: null,
    createdAt: 2,
  },
  {
    id: "ws-ramulus-main",
    projectId: "proj-ramulus",
    hostId: "host-local",
    name: "ramulus",
    path: "/Users/dev/dev/ramulus",
    branch: "main",
    role: null,
    primary: true,
    worktree: false,
    archived: false,
    unavailable: null,
    git: {
      gitCommonDir: "/Users/dev/dev/ramulus/.git",
      repoKey: "ramulus-repo",
      primaryPath: "/Users/dev/dev/ramulus",
      headCommit: "abc123",
      detached: false,
    },
    createdAt: 3,
  },
  {
    id: "ws-ramulus-wt",
    projectId: "proj-ramulus",
    hostId: "host-local",
    name: "ramulus",
    path: "/Users/dev/dev/ramulus-wt-ui",
    branch: "feat/target-picker",
    role: null,
    primary: false,
    worktree: true,
    archived: false,
    unavailable: null,
    git: {
      gitCommonDir: "/Users/dev/dev/ramulus/.git",
      repoKey: "ramulus-repo",
      primaryPath: "/Users/dev/dev/ramulus",
      headCommit: "def456",
      detached: false,
    },
    createdAt: 4,
  },
  {
    id: "ws-ramulus-remote",
    projectId: "proj-ramulus",
    hostId: "host-arm",
    name: "ramulus-arm",
    path: "/home/userland/dev/ramulus",
    branch: "main",
    role: null,
    primary: false,
    worktree: false,
    archived: false,
    unavailable: null,
    createdAt: 5,
  },
  {
    id: "ws-offline",
    projectId: "proj-ramulus",
    hostId: "host-local",
    name: "offline-repo",
    path: "/Users/dev/dev/missing",
    branch: null,
    role: null,
    primary: false,
    worktree: false,
    archived: false,
    unavailable: "Workspace path not found",
    createdAt: 6,
  },
];

function Harness({
  locale = "zh-CN",
  projects = SAMPLE_PROJECTS,
  workspaces = SAMPLE_WORKSPACES,
  agents = [],
  hostSources = [LOCAL_SOURCE, REMOTE_SOURCE],
  initialWsId = "ws-home",
  onSelectSpy,
  onAddWsSpy = vi.fn(),
  onCreateProjSpy = vi.fn(),
}: {
  locale?: "zh-CN" | "en";
  projects?: Project[];
  workspaces?: Workspace[];
  agents?: Agent[];
  hostSources?: HostSourceSummary[];
  initialWsId?: string;
  onSelectSpy?: (wsId: string) => void;
  onAddWsSpy?: (projectId?: string | null) => void;
  onCreateProjSpy?: () => void;
}) {
  const [wsId, setWsId] = useState(initialWsId);
  const [uiStore] = useState(() => createUiStore(null));
  const ws = workspaces.find((w) => w.id === wsId) ?? workspaces[0];
  if (!ws) throw new Error("Expected at least one test workspace");
  const activeWs: Workspace = ws;
  const project = projects.find((p) => p.id === activeWs.projectId);

  const sourceForWorkspace = (id: string) => {
    const found = workspaces.find((w) => w.id === id);
    if (!found) return undefined;
    return hostSources.find((s) => s.host?.id === found.hostId);
  };

  function Inner() {
    const overlays = useOverlays();
    return (
      <ShellContext.Provider value={{ overlays, ui: uiStore } as never}>
        <DraftTargetBar
          project={project}
          workspace={activeWs}
          projects={projects}
          workspaces={workspaces}
          agents={agents}
          host={LOCAL_HOST}
          hostSources={hostSources}
          sourceForWorkspace={sourceForWorkspace}
          onSelectWorkspace={(nextId) => {
            setWsId(nextId);
            onSelectSpy?.(nextId);
          }}
          onAddWorkspace={onAddWsSpy}
          onCreateProject={onCreateProjSpy}
        />
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }

  return (
    <I18nProvider i18n={createI18n(locale)}>
      <OverlayProvider>
        <Inner />
      </OverlayProvider>
    </I18nProvider>
  );
}

describe("DraftTargetPickers pure helpers", () => {
  it("orders system spaces first and pairs child worktrees beneath their primary repo", () => {
    const orderedPersonal = orderProjectWorkspaces(SAMPLE_WORKSPACES.filter((w) => w.projectId === "proj-personal"));
    expect(orderedPersonal.map((x) => x.workspace.id)).toEqual(["ws-home", "ws-companion"]);

    const orderedRamulus = orderProjectWorkspaces(SAMPLE_WORKSPACES.filter((w) => w.projectId === "proj-ramulus"));
    expect(orderedRamulus.map((x) => [x.workspace.id, x.isWorktreeChild])).toEqual([
      ["ws-ramulus-main", false],
      ["ws-ramulus-wt", true],
      ["ws-ramulus-remote", false],
      ["ws-offline", false],
    ]);
  });

  it("picks primary available workspace when switching projects and skips unavailable ones", () => {
    const ordered = orderProjectWorkspaces(SAMPLE_WORKSPACES.filter((w) => w.projectId === "proj-ramulus"));
    expect(pickDefaultWorkspaceForProject(ordered, "ws-home")?.id).toBe("ws-ramulus-main");
    expect(pickDefaultWorkspaceForProject(ordered, "ws-ramulus-wt")?.id).toBe("ws-ramulus-wt");

    const onlyUnav = orderProjectWorkspaces(SAMPLE_WORKSPACES.filter((w) => w.id === "ws-offline"));
    expect(pickDefaultWorkspaceForProject(onlyUnav, "ws-home")).toBeNull();
  });

  it("filters workspace sections by query and project scope", () => {
    const sections = buildWorkspaceTargetSections({
      projects: SAMPLE_PROJECTS,
      workspaces: SAMPLE_WORKSPACES,
      host: LOCAL_HOST,
      sourceForWorkspace: (id) => (id === "ws-ramulus-remote" ? REMOTE_SOURCE : LOCAL_SOURCE),
      query: "target-picker",
      filterProjectId: null,
    });
    expect(sections).toHaveLength(1);
    expect(sections[0]?.project.id).toBe("proj-ramulus");
    expect(sections[0]?.items.map((x) => x.workspace.id)).toEqual(["ws-ramulus-wt"]);
  });

  it("builds project summaries with workspace counts, remote host labels, and preview lines", () => {
    const summaries = buildProjectSummaries({
      projects: SAMPLE_PROJECTS,
      workspaces: SAMPLE_WORKSPACES,
      host: LOCAL_HOST,
      sourceForWorkspace: (id) => (id === "ws-ramulus-remote" ? REMOTE_SOURCE : LOCAL_SOURCE),
      currentWorkspaceId: "ws-home",
      query: "",
    });
    expect(summaries.map((s) => s.project.id)).toEqual(["proj-personal", "proj-ramulus", "proj-empty"]);
    expect(summaries[0]?.previewLine).toBe("Personal Space · Companion");
    expect(summaries[1]?.remoteHostNames).toEqual(["UserLAnd ARM64"]);
    expect(summaries[2]?.activeCount).toBe(0);
    expect(summaries[2]?.availableWorkspace).toBeNull();
  });
});

describe("DraftTargetBar & Tier-4 Target Pickers", () => {
  it("renders Project & Workspace avatars in the trigger bar and opens Workspace Picker with icons, compact paths, branch pills, and clean focus", () => {
    const onSelect = vi.fn();
    const onAddWs = vi.fn();
    render(<Harness locale="zh-CN" onSelectSpy={onSelect} onAddWsSpy={onAddWs} />);

    const wsBtn = screen.getByRole("button", { name: /工作区：个人空间/ });
    expect(wsBtn.querySelector(".eav")).not.toBeNull();

    fireEvent.click(wsBtn);

    const pop = document.querySelector<HTMLElement>(".pop.target-picker.is-workspaces");
    if (!pop) throw new Error("Expected workspace picker popover");

    // Never auto-focus a .mi button on open (prevents harsh focus ring on mouse click)
    expect(document.activeElement?.classList.contains("mi")).toBe(false);

    // Project group headers render ProjectAvatar icons
    const groupHeaders = pop.querySelectorAll(".tpk-group");
    expect(groupHeaders.length).toBe(2);
    for (const group of groupHeaders) {
      expect(group.querySelector(".eav")).not.toBeNull();
    }

    // Workspace rows render WorkspaceAvatar icons (including Companion BrandMark & worktree corner pip)
    const rows = pop.querySelectorAll(".tpk-row");
    expect(rows.length).toBe(6);
    for (const row of rows) {
      expect(row.querySelector(".tpk-tile .eav")).not.toBeNull();
    }
    expect(pop.querySelector('[data-ws-id="ws-companion"] .eav.is-brand')).not.toBeNull();
    expect(pop.querySelector('[data-ws-id="ws-ramulus-wt"] .eav.has-wt-pip')).not.toBeNull();
    expect(pop.querySelector('[data-ws-id="ws-ramulus-wt"]')?.classList.contains("is-wt-child")).toBe(true);

    // Compact paths are rendered instead of raw /Users/dev/...
    expect(within(pop).getByText("~/Ramulus/Personal")).toBeTruthy();
    expect(within(pop).getAllByText("~/dev/ramulus")).toHaveLength(2);
    expect(within(pop).getByText("feat/target-picker")).toBeTruthy();

    // Search filters live across branches and paths
    const searchInput = within(pop).getByRole("textbox", { name: "搜索工作区、分支或路径…" });
    fireEvent.change(searchInput, { target: { value: "ramulus-arm" } });
    expect(pop.querySelectorAll(".tpk-row").length).toBe(1);
    expect(within(pop).getByText("UserLAnd ARM64")).toBeTruthy();

    // Pressing Enter selects the highlighted match and updates trigger bar
    fireEvent.keyDown(searchInput, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("ws-ramulus-remote");
    expect(document.querySelector(".pop.target-picker")).toBeNull();
    expect(screen.getByRole("button", { name: /工作区：ramulus-arm/ })).toBeTruthy();
  });

  it("switches between identically named homes without duplicating the Host or changing the workspace ID", () => {
    const onSelect = vi.fn();
    const remoteHome = { ...SAMPLE_WORKSPACES[0]!, id: "second-home", projectId: "second", hostId: REMOTE_HOST.id };
    const sources = [LOCAL_SOURCE, { ...REMOTE_SOURCE, alias: "Pad Linux" }];
    render(
      <Harness
        locale="en"
        projects={[...SAMPLE_PROJECTS, { ...SAMPLE_PROJECTS[0]!, id: "second" }]}
        workspaces={[...SAMPLE_WORKSPACES, remoteHome]}
        hostSources={sources}
        onSelectSpy={onSelect}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Project: This Mac/ }));
    const remote = document.querySelector<HTMLElement>('.tpk-row[data-project-id="second"]')!;
    expect(remote.querySelector("b")?.textContent).toBe("Pad Linux");
    expect(remote.querySelector(".is-host")).toBeNull();
    fireEvent.click(remote);
    expect(onSelect).toHaveBeenCalledWith("second-home");
    expect(screen.getByRole("button", { name: /Project: Pad Linux/ })).toBeTruthy();
    expect(document.querySelector(".nt-host")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Workspace: Personal Space/ }));
    const list = document.querySelector<HTMLElement>(".target-picker.is-workspaces")!;
    expect(list.querySelector('[data-project-id="second"] .tpk-group-name')?.textContent).toBe("Pad Linux");
    expect(list.querySelector('[data-ws-id="second-home"] .is-host')).toBeNull();
    fireEvent.change(within(list).getByRole("textbox"), { target: { value: "This Mac" } });
    expect(list.querySelector('[data-ws-id="ws-home"]')).toBeTruthy();
    expect(list.querySelector('[data-ws-id="second-home"]')).toBeNull();
    fireEvent.click(list.querySelector<HTMLElement>('[data-ws-id="ws-home"]')!);
    expect(onSelect).toHaveBeenLastCalledWith("ws-home");
  });

  it("uses the account platform before capacity arrives and ignores unrelated directory identities", () => {
    const i18n = createI18n("en");
    const remote = { ...REMOTE_SOURCE, publicKey: "paired", name: "Ramulus Nightly · This Computer" };
    const rows = [LOCAL_SOURCE, remote];
    const directory = [{ hostId: REMOTE_HOST.id, hostPublicKey: "paired", platform: "linux" }];
    const t: ReturnType<typeof useT> = (key, values) => translate(i18n, key, values);
    expect(buildHostLabels(rows, undefined, t, directory).personal(SAMPLE_PROJECTS[0], remote)).toBe("Linux");
    directory[0]!.hostPublicKey = "other";
    expect(buildHostLabels(rows, undefined, t, directory).name(remote)).toBe("Remote Host");
  });

  it("keeps a renamed personal project and home and shows the Host separately", () => {
    const projects = [{ ...SAMPLE_PROJECTS[0]!, name: "Journal" }];
    const workspaces = [{ ...SAMPLE_WORKSPACES[0]!, hostId: REMOTE_HOST.id, name: "Notes" }];
    render(<Harness locale="en" projects={projects} workspaces={workspaces} />);
    expect(screen.getByRole("button", { name: /Project: Journal/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Workspace: Notes/ })).toBeTruthy();
    expect(document.querySelector(".nt-host")?.textContent).toBe("UserLAnd ARM64");
  });

  it("hides redundant local Host badges when only a single local Host exists", () => {
    const localOnlyWorkspaces = SAMPLE_WORKSPACES.filter((w) => w.hostId === "host-local" && !w.unavailable);
    render(<Harness locale="en" workspaces={localOnlyWorkspaces} hostSources={[LOCAL_SOURCE]} />);
    expect(screen.getByRole("button", { name: /Project: Personal/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Workspace: Personal Space/ }));
    const pop = document.querySelector<HTMLElement>(".pop.target-picker.is-workspaces");
    if (!pop) throw new Error("Expected workspace picker popover");
    expect(pop.querySelectorAll(".tpk-pill.is-host").length).toBe(0);
    expect(within(pop).queryByText("This Mac")).toBeNull();
  });

  it("opens Project Picker from Project segment, shows Project icons, switches project, and handles empty project & New Project footer", () => {
    const onSelect = vi.fn();
    const onAddWs = vi.fn();
    const onCreateProj = vi.fn();
    render(<Harness locale="en" onSelectSpy={onSelect} onAddWsSpy={onAddWs} onCreateProjSpy={onCreateProj} />);

    const projBtn = screen.getByRole("button", { name: /Project: This Mac/ });
    expect(projBtn.querySelector(".eav")).not.toBeNull();

    fireEvent.click(projBtn);
    const pop = document.querySelector<HTMLElement>(".pop.target-picker.is-projects");
    if (!pop) throw new Error("Expected project picker popover");
    expect(within(pop).getByText("Switch Project")).toBeTruthy();

    const rows = pop.querySelectorAll(".tpk-row.is-project");
    expect(rows.length).toBe(3);
    for (const row of rows) {
      expect(row.querySelector(".tpk-tile .eav")).not.toBeNull();
    }

    // Selecting ramulus switches to its primary workspace
    const ramulusRow = pop.querySelector('[data-project-id="proj-ramulus"]');
    if (!ramulusRow) throw new Error("Expected ramulus project row");
    fireEvent.click(ramulusRow);
    expect(onSelect).toHaveBeenCalledWith("ws-ramulus-main");

    // Reopen and click empty project -> opens addWorkspace for that project
    fireEvent.click(screen.getByRole("button", { name: /Project: ramulus/ }));
    const pop2 = document.querySelector<HTMLElement>(".pop.target-picker.is-projects");
    const emptyRow = pop2?.querySelector('[data-project-id="proj-empty"]');
    if (!emptyRow) throw new Error("Expected empty project row");
    fireEvent.click(emptyRow);
    expect(onAddWs).toHaveBeenCalledWith("proj-empty");

    // Reopen and click New Project footer button
    fireEvent.click(screen.getByRole("button", { name: /Project: ramulus/ }));
    const pop3 = document.querySelector<HTMLElement>(".pop.target-picker.is-projects");
    if (!pop3) throw new Error("Expected project picker popover");
    fireEvent.click(within(pop3).getByRole("button", { name: "New Project" }));
    expect(onCreateProj).toHaveBeenCalledTimes(1);
  });

  it("supports staged Escape (clear search -> clear project filter -> close) and Add Workspace footer", () => {
    const onAddWs = vi.fn();
    render(<Harness locale="en" onAddWsSpy={onAddWs} />);

    fireEvent.click(screen.getByRole("button", { name: /Workspace: Personal Space/ }));
    const pop = document.querySelector<HTMLElement>(".pop.target-picker.is-workspaces");
    if (!pop) throw new Error("Expected workspace picker popover");

    // Project filter strip appears (>=2 non-empty projects and >=6 workspaces)
    const filterGroup = within(pop).getByRole("group", { name: "Switch Project" });
    fireEvent.click(within(filterGroup).getByRole("button", { name: "ramulus" }));
    expect(pop.querySelectorAll(".tpk-section").length).toBe(1);

    const searchInput = within(pop).getByRole("textbox", { name: /Search workspaces/ });
    fireEvent.change(searchInput, { target: { value: "main" } });
    expect(pop.querySelectorAll(".tpk-row").length).toBe(2);

    // 1st Escape clears search query while keeping popover open
    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect((searchInput as HTMLInputElement).value).toBe("");
    expect(document.querySelector(".pop.target-picker.is-workspaces")).not.toBeNull();

    // 2nd Escape clears project filter while keeping popover open
    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(pop.querySelectorAll(".tpk-section").length).toBe(2);

    // Footer button passes current project id
    fireEvent.click(within(pop).getByRole("button", { name: "Add Workspace" }));
    expect(onAddWs).toHaveBeenCalledWith("proj-personal");
  });

  it("renders inline Worktree toggle beside target location and reveals panel only when active", () => {
    function WtInner({
      wtActive,
      onToggle,
      ui,
    }: {
      wtActive: boolean;
      onToggle: () => void;
      ui: ReturnType<typeof createUiStore>;
    }) {
      const overlays = useOverlays();
      return (
        <ShellContext.Provider value={{ overlays, ui, host: { client: {} } } as never}>
          <DraftTargetBar
            project={SAMPLE_PROJECTS[1]}
            workspace={SAMPLE_WORKSPACES[2]!}
            projects={SAMPLE_PROJECTS}
            workspaces={SAMPLE_WORKSPACES}
            agents={[]}
            host={LOCAL_HOST}
            onSelectWorkspace={vi.fn()}
            worktreeEnabled
            worktreeActive={wtActive}
            onToggleWorktree={onToggle}
            worktreePanel={<div data-testid="wt-panel">branch-options</div>}
          />
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    function WtHarness() {
      const [wtActive, setWtActive] = useState(false);
      const [ui] = useState(() => createUiStore(null));
      return (
        <I18nProvider i18n={createI18n("zh-CN")}>
          <OverlayProvider>
            <WtInner wtActive={wtActive} onToggle={() => setWtActive((v) => !v)} ui={ui} />
          </OverlayProvider>
        </I18nProvider>
      );
    }

    render(<WtHarness />);
    const wtBtn = screen.getByRole("button", { name: "新建 Worktree" });
    expect(wtBtn.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByTestId("wt-panel")).toBeNull();

    fireEvent.click(wtBtn);
    expect(screen.getByRole("button", { name: "新建 Worktree" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("wt-panel")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "新建 Worktree" }));
    expect(screen.getByRole("button", { name: "新建 Worktree" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByTestId("wt-panel")).toBeNull();
  });

  it("opens directly on New Worktree, preserves branch edits and lets the user return to the current workspace", () => {
    const onChangeWorktree = vi.fn();
    const client = createFixtureClient({ script: false });
    const host = createHostStore(client);

    function TrayInner() {
      const overlays = useOverlays();
      const [wt, setWt] = useState<DraftWorktreeState>({ mode: "current", branch: "", baseRef: null, carry: "none" });
      const [ui] = useState(() => createUiStore(null));
      return (
        <ShellContext.Provider value={{ overlays, ui, host } as never}>
          <DraftTrayActions
            workspace={SAMPLE_WORKSPACES[2]!}
            worktreeEnabled
            worktreeState={wt}
            onChangeWorktree={(next) => {
              onChangeWorktree(next);
              setWt(next);
            }}
          />
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    render(
      <I18nProvider i18n={createI18n("en")}>
        <OverlayProvider>
          <HostProvider store={host}>
            <TrayInner />
          </HostProvider>
        </OverlayProvider>
      </I18nProvider>,
    );

    const wtBtn = screen.getByRole("button", { name: "New Worktree" });
    expect(wtBtn.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(wtBtn);
    const pop = within(document.querySelector<HTMLElement>(".pop.wt-draft-pop")!);
    expect(pop.getByRole("button", { name: "New Worktree" }).getAttribute("aria-pressed")).toBe("true");
    expect(onChangeWorktree).toHaveBeenCalledWith({ mode: "new", branch: "", baseRef: null, carry: "none" });
    expect(wtBtn.getAttribute("aria-pressed")).toBe("true");
    fireEvent.change(pop.getByRole("textbox"), { target: { value: "feat/notes" } });
    fireEvent.click(pop.getByRole("button", { name: "Done" }));
    fireEvent.click(wtBtn);
    const reopened = within(document.querySelector<HTMLElement>(".pop.wt-draft-pop")!);
    expect((reopened.getByRole("textbox") as HTMLInputElement).value).toBe("feat/notes");
    fireEvent.click(reopened.getByRole("button", { name: "Current workspace", pressed: false }));
    expect(wtBtn.getAttribute("aria-pressed")).toBe("false");
    expect(reopened.queryByRole("textbox")).toBeNull();
    host.stop();
    client.dispose();
  });

  const worktreeCases = [
    { baseRef: "main", scenario: "text only" },
    { baseRef: "origin/main", scenario: "attachments" },
    { baseRef: null, scenario: "retry" },
    { baseRef: null, scenario: "lost receipt" },
    { baseRef: null, scenario: "lost request" },
    { baseRef: null, scenario: "auto name collision" },
  ];
  it.each(worktreeCases)(
    "sends the selected worktree base $baseRef independently of the new branch with $scenario",
    async ({ baseRef, scenario }) => {
      const client = createFixtureClient({ script: false, latencyMs: 0 });
      const current = "rebuild-desktop-renderer";
      const branches = vi.fn(async () =>
        GitBranchListResult.parse({
          current,
          defaultBranch: "main",
          local: [
            { name: current, current: true },
            { name: "feat/check-branch" },
            { name: "main", worktreePath: "/repo" },
          ],
          remote: [{ name: "origin/main", isRemote: true }],
        }),
      );
      client.gitBranches = branches;
      const changes = client.workspaceChanges.bind(client);
      const readChanges = vi.spyOn(client, "workspaceChanges").mockImplementation(() => changes("w-main"));
      const send = client.command.bind(client);
      const command = vi.spyOn(client, "command");
      let accepted: Receipt | null = null;
      const recover = vi.fn(async () => accepted);
      let releaseCreation: (() => void) | undefined;
      if (scenario === "text only") {
        const creating = new Promise<void>((resolve) => {
          releaseCreation = resolve;
        });
        command.mockImplementationOnce(async (type, input, id) => {
          await creating;
          return send(type, input, id);
        });
      } else if (scenario.startsWith("lost")) {
        client.getReceipt = recover;
        command.mockImplementationOnce(async (type, input, id) => {
          if (scenario === "lost receipt") accepted = await send(type, input, id);
          throw new CommandOutcomeUnknownError(id!, new Error("Disconnected"));
        });
      }
      const host = createHostStore(client);
      const ui = createUiStore(null);
      const i18n = createI18n("en");
      const tabKey = "new:w-renderer:base";
      const original = new Blob(["notes"]);
      const blobKey = `${tabKey}:notes`;
      const file = { name: "notes.txt", mime: "text/plain", kind: "file" as const, data: original };
      const refs =
        scenario === "text only"
          ? []
          : [
              await client.uploadAttachment!("w-renderer", file),
              await client.uploadAttachment!("w-renderer", {
                ...file,
                kind: "browser_capture",
                name: "capture.png",
                mime: "image/png",
              }),
            ];
      const upload = vi.spyOn(client, "uploadAttachment");
      const read = vi.spyOn(client, "readAttachment");
      if (scenario === "retry") upload.mockRejectedValueOnce(new Error("Upload failed"));
      if (refs.length) await draftBlobStore.put(tabKey, blobKey, original);
      ui.getState().set(() => ({
        ws: "w-renderer",
        groups: { "workbench@w-renderer": createGroup([tabKey]) },
        drafts: { [tabKey]: "Check branch" },
        draftMaterials: refs.length
          ? {
              [tabKey]: [
                {
                  id: "file",
                  kind: "file",
                  name: file.name,
                  mime: file.mime,
                  size: original.size,
                  blobKey,
                  status: "ready",
                  ref: refs[0]!,
                  refWorkspaceId: "w-renderer",
                },
                { id: "capture", kind: "capture", name: "capture.png", ref: refs[1]! },
              ],
            }
          : {},
      }));
      function Draft() {
        const api = createShellApi({
          ui,
          host,
          overlays: useOverlays(),
          platform: webPlatform(),
          actions: createWorkbenchActions,
          dests: { workbench: workbenchDest() } as never,
          t: useT(),
        });
        return (
          <ShellContext.Provider value={api}>
            <NewAgentDraft tabKey={tabKey} />
            <OverlayLayer />
          </ShellContext.Provider>
        );
      }
      try {
        host.start();
        await waitFor(() => expect(host.getState().connection).toBe("live"));
        render(
          <I18nProvider i18n={i18n}>
            <HostProvider store={host}>
              <UiContext.Provider value={ui}>
                <OverlayProvider>
                  <Draft />
                </OverlayProvider>
              </UiContext.Provider>
            </HostProvider>
          </I18nProvider>,
        );
        expect(readChanges).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "New Worktree" }));
        const pop = within(document.querySelector<HTMLElement>(".wt-draft-pop")!);
        if (scenario !== "auto name collision")
          fireEvent.change(pop.getByRole("textbox", { name: "New branch name" }), { target: { value: "feat/check" } });
        await waitFor(() => expect(branches).toHaveBeenCalledTimes(1));
        await screen.findByRole("button", { name: "From origin/main" });
        const copy = await pop.findByRole("button", { name: "Copy edits" });
        expect(readChanges).toHaveBeenCalledTimes(1);
        if (scenario === "text only") fireEvent.click(copy);
        if (baseRef) {
          fireEvent.click(pop.getByRole("button", { name: /^From / }));
          const search = await screen.findByRole("searchbox", { name: "Base branch" });
          fireEvent.change(search, { target: { value: "missing" } });
          expect(await screen.findByText("No matches")).toBeTruthy();
          fireEvent.change(search, { target: { value: "main" } });
          fireEvent.click(await screen.findByRole("button", { name: baseRef }));
          expect(branches).toHaveBeenCalledTimes(1);
          expect(pop.getByRole("button", { name: `From ${baseRef}` })).toBeTruthy();
        }
        fireEvent.click(pop.getByRole("button", { name: "Done" }));
        expect(command.mock.calls.some(([type]) => type === "worktree.create")).toBe(false);
        const sendButton = screen.getByRole("button", { name: "Send" });
        const tray = document.querySelector<HTMLElement>(".new-tray-row")!;
        const trayText = tray.textContent;
        fireEvent.click(sendButton);
        if (releaseCreation) {
          expect(sendButton.hasAttribute("disabled")).toBe(true);
          expect(sendButton.getAttribute("aria-busy")).toBe("true");
          expect(sendButton.querySelector(".send-progress")).toBeNull();
          const status = await screen.findByText("Creating worktree…");
          expect(status.matches('.sr-only[role="status"]')).toBe(true);
          expect(sendButton.querySelector('.send-progress [data-ic="branch"]')).toBeTruthy();
          expect(sendButton.hasAttribute("data-tip")).toBe(false);
          expect(document.querySelector(".draft-wt-status, .dock .spin")).toBeNull();
          expect(tray.textContent).toBe(trayText);
          releaseCreation();
        }
        await waitFor(() =>
          expect(command.mock.calls.find(([type]) => type === "worktree.create")?.[1]).toMatchObject({
            sourceWorkspaceId: "w-renderer",
            baseRef: baseRef ?? "origin/main",
            branch:
              scenario === "auto name collision"
                ? expect.stringMatching(/^feat\/check-branch-[a-f0-9]{6}$/)
                : "feat/check",
            createBranch: true,
            carryChanges: scenario === "text only" ? "copy" : "none",
          }),
        );
        if (scenario === "lost request") {
          await screen.findByText(/Worktree unconfirmed/);
          expect(sendButton.hasAttribute("aria-busy")).toBe(false);
          expect(ui.getState().drafts[tabKey]).toBe("Check branch");
          expect(command.mock.calls.some(([type]) => type === "agent.create")).toBe(false);
          fireEvent.click(screen.getByRole("button", { name: "Send" }));
        }
        if (scenario === "retry") {
          await screen.findByText(/Not sent/);
          expect(command.mock.calls.some(([type]) => type === "agent.create")).toBe(false);
          expect(ui.getState().drafts[tabKey]).toBe("Check branch");
          expect(ui.getState().draftMaterials[tabKey]).toHaveLength(2);
          fireEvent.click(screen.getByRole("button", { name: "Send" }));
        }
        await waitFor(() =>
          expect(command.mock.calls.find(([type]) => type === "agent.create")?.[1]).toMatchObject({
            workspaceId: expect.stringMatching(/^w-wt/),
          }),
        );
        await waitFor(() => {
          const { groups, ws } = ui.getState();
          const group = groups[`workbench@${ws}`];
          expect(group && activeKey(group)).toMatch(/^agent:/);
        });
        const creates = command.mock.calls.filter(([type]) => type === "worktree.create");
        expect(document.querySelector(".send-progress")).toBeNull();
        expect(creates).toHaveLength(scenario === "lost request" ? 2 : 1);
        if (scenario.startsWith("lost")) {
          expect(recover).toHaveBeenCalledWith(creates[0]![2], undefined);
          if (scenario === "lost request") expect(creates[1]).toEqual(creates[0]);
        }
        const sent = command.mock.calls.find(([type]) => type === "agent.create")?.[1];
        if (refs.length) {
          const destination = upload.mock.calls.at(-1)![0];
          expect(upload.mock.calls.every(([id]) => id === destination)).toBe(true);
          expect(read.mock.calls.every(([id, options]) => id === refs[1]!.id && options?.variant === "full")).toBe(
            true,
          );
          const uploaded = await Promise.all(upload.mock.results.slice(-2).map((result) => result.value));
          expect(sent).toMatchObject({ workspaceId: destination, attachments: uploaded });
          expect(uploaded.map((ref) => ref.name)).toEqual(["notes.txt", "capture.png"]);
          expect(uploaded.map((ref) => ref.id)).not.toEqual(refs.map((ref) => ref.id));
        } else {
          expect(upload).not.toHaveBeenCalled();
        }
      } finally {
        await draftBlobStore.remove(blobKey);
        ui.dispose();
        host.stop();
        client.dispose();
      }
    },
  );
});
