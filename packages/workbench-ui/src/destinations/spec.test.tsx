// Component tests for the simplified Spec destination (1 table, 2 states, FileView reuse, 4-rule checks, Verify).
import { createHostStore } from "@ramulus/client";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { FormTierContext, ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { useSpecUi } from "./spec/store.ts";
import { specDestination } from "./spec.tsx";

const i18n = createI18n("en");

const disposers: (() => void)[] = [];
afterEach(() => {
  cleanup();
  while (disposers.length) disposers.pop()?.();
  useSpecUi.setState({
    specId: null,
    fileRelPath: null,
    workingCopyWorkspaceId: null,
    scopeFilter: "all",
    statusFilter: "active",
    query: "",
  });
});

async function mountSpecDestination(
  initialRightTab: string | null,
  fixture = createFixtureClient({ script: false, latencyMs: 0 }),
  mobile = false,
) {
  const host = createHostStore(fixture);
  host.start();
  disposers.push(() => {
    host.stop();
    fixture.dispose();
  });
  await waitFor(() => expect(host.getState().connection).toBe("live"));
  const ui = createUiStore(null);
  const openTab = vi.fn();
  const setRtab = vi.fn();
  const setRight = vi.fn();
  const go = vi.fn();

  const SidebarTop = specDestination.SidebarTop!;
  const SidebarBody = specDestination.SidebarBody!;
  const StageRender = specDestination.Single!;
  const RightRender = specDestination.right!.Render;

  function Inner({ rightTab }: { rightTab: string | null }) {
    const overlays = useOverlays();
    const api = {
      host,
      ui,
      overlays,
      t: (key: never, values?: never) => translate(i18n, key, values),
      platform: { kind: "web" },
      actions: {
        newAgent: vi.fn(),
        addWorkspace: vi.fn(),
        createProject: vi.fn(),
        newTerminal: vi.fn(),
        newBrowser: vi.fn(),
      },
      go,
      openTab,
      setRtab,
      setRight,
      activeKey: () => "spec:home",
      dests: {},
    } as unknown as ShellApi;

    return (
      <ShellContext.Provider value={api}>
        <FormTierContext.Provider value={mobile ? "mobile" : "wide"}>
          <div className="test-grid">
            <aside data-testid="sidebar">
              <SidebarTop />
              <SidebarBody />
            </aside>
            <main data-testid="stage">
              <StageRender />
            </main>
            <aside data-testid="right">
              {rightTab && <RightRender tab={rightTab} activeKey={null} seat="dock" visible />}
            </aside>
          </div>
          <OverlayLayer />
        </FormTierContext.Provider>
      </ShellContext.Provider>
    );
  }

  const tree = (rightTab: string | null) => (
    <I18nProvider i18n={i18n}>
      <HostProvider store={host}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Inner rightTab={rightTab} />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>
  );
  const utils = render(tree(initialRightTab));

  await waitFor(() => expect(utils.getByTestId("stage").querySelector(':scope > [aria-busy="true"]')).toBeNull(), {
    timeout: 15_000,
  });
  return {
    ...utils,
    host,
    openTab,
    setRtab,
    setRight,
    go,
    showInspector: (tab: string | null) => utils.rerender(tree(tab)),
  };
}

describe("Spec destination (Plan B minimal model + FileView)", () => {
  it("shows one illustrated empty state and opens the creation wizard from the stage", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const snapshot = await fixture.snapshot();
    vi.spyOn(fixture, "snapshot").mockResolvedValue({ ...snapshot, specs: [] });
    await mountSpecDestination(null, fixture);
    const stage = within(screen.getByTestId("stage"));
    expect(screen.getAllByText(translate(i18n, "spec.none"))).toHaveLength(1);
    expect(screen.getAllByText(translate(i18n, "spec.noneHint"))).toHaveLength(1);
    fireEvent.click(stage.getByRole("button", { name: "New Spec" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });

  it("stops the validation indicator on failure and lets the user retry", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    let fail!: (reason: Error) => void;
    const validation = vi.spyOn(fixture.specs!, "validate").mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    await mountSpecDestination("checks", fixture);
    const right = within(screen.getByTestId("right"));
    await waitFor(() => expect(validation).toHaveBeenCalled());
    expect(right.getByRole("progressbar")).toBeTruthy();
    fail(new Error("Cannot run checks"));
    await right.findByRole("alert");
    expect(right.queryByRole("progressbar")).toBeNull();
    fireEvent.click(right.getByRole("button", { name: "Retry" }));
    await right.findByText("All checks clear");
    expect(right.queryByRole("alert")).toBeNull();
  });

  it("recovers from a failed file list and offers to add the first Markdown file", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const specs = fixture.specs!;
    const empty = await specs.files("spc-auth-refresh");
    vi.spyOn(specs, "files")
      .mockRejectedValueOnce(new Error("Cannot load files"))
      .mockResolvedValueOnce({ ...empty, files: [] });
    await mountSpecDestination(null, fixture);
    const stage = within(screen.getByTestId("stage"));
    fireEvent.click(await stage.findByRole("button", { name: translate(i18n, "common.retry") }));
    expect(await stage.findByText(translate(i18n, "spec.noFiles"))).toBeTruthy();
    fireEvent.click(stage.getByRole("button", { name: "Add Markdown file" }));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "notes" } });
    fireEvent.click(dialog.getByRole("button", { name: "Add Markdown file" }));
    expect(await stage.findByRole("tab", { name: "notes.md" })).toBeTruthy();
  });

  it("provides a phone list when nothing is selected, with filter recovery and switching from the title", async () => {
    await mountSpecDestination(null, undefined, true);
    const stage = within(screen.getByTestId("stage"));
    fireEvent.click(stage.getByRole("button", { name: "Archived" }));
    fireEvent.click(stage.getByRole("button", { name: translate(i18n, "sidebar.clearFilter") }));
    fireEvent.click(stage.getByRole("treeitem", { name: /Unified Token Refresh/ }));
    await stage.findByText("Problem & Motivation");
    fireEvent.click(stage.getByRole("button", { name: "Choose a Spec" }));
    const picker = within(await screen.findByRole("dialog", { name: "Choose a Spec" }));
    fireEvent.click(picker.getByRole("treeitem", { name: /Workbench Generous-Radius/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await stage.findByText("Objective")).toBeTruthy();
  });

  it("lists Project & Global Specs, mounts Markdown files inside FileView, and switches files cleanly", async () => {
    const view = await mountSpecDestination("checks");
    const sidebar = within(screen.getByTestId("sidebar"));
    const stage = within(screen.getByTestId("stage"));

    expect(sidebar.getByText("Unified Token Refresh & Session Continuity")).toBeTruthy();
    expect(sidebar.getByText("Workbench Generous-Radius Design System")).toBeTruthy();

    await waitFor(() => {
      expect(stage.getByRole("heading", { level: 1, name: "Unified Token Refresh & Session Continuity" })).toBeTruthy();
      expect(stage.getByRole("tab", { name: "proposal.md" })).toBeTruthy();
      expect(stage.getByRole("tab", { name: "design.md" })).toBeTruthy();
      expect(stage.getByRole("tab", { name: "tasks.md" })).toBeTruthy();
    });

    // Embedded FileView exposes Preview / Source switch without duplicating a second file path header.
    await waitFor(() => {
      expect(stage.getByRole("button", { name: "Preview" })).toBeTruthy();
      expect(stage.getByRole("button", { name: "Source" })).toBeTruthy();
    });

    // Switch to design.md tab
    fireEvent.click(stage.getByRole("tab", { name: "design.md" }));
    await waitFor(() => expect(useSpecUi.getState().fileRelPath).toBe("design.md"));

    // Right inspector shows validation checks and independent verification panel.
    const right = within(screen.getByTestId("right"));
    await waitFor(() => {
      expect(right.getByText("All checks clear")).toBeTruthy();
      expect(right.getByRole("button", { name: /Verify with Reviewer/i })).toBeTruthy();
    });

    // Switching to Agents tab lists linked Agents.
    view.showInspector("agents");
    await waitFor(() => {
      expect(right.getByText("Linked Agents")).toBeTruthy();
    });
  });

  it("creates a new Spec via the guided wizard and supports 2-state Active/Archived toggle", async () => {
    const view = await mountSpecDestination(null);
    const sidebar = within(screen.getByTestId("sidebar"));

    fireEvent.click(sidebar.getByRole("button", { name: /New Spec/i }));
    const dialog = await screen.findByRole("dialog");
    const titleInput = within(dialog).getByLabelText("Spec title");
    fireEvent.change(titleInput, { target: { value: "Cache Pruning Policy" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "New Spec" }));

    await waitFor(() => {
      expect(sidebar.getByText("Cache Pruning Policy")).toBeTruthy();
      expect(
        within(screen.getByTestId("stage")).getByRole("heading", { level: 1, name: "Cache Pruning Policy" }),
      ).toBeTruthy();
    });

    // Toggle Active -> Archived
    const stage = within(screen.getByTestId("stage"));
    const statusPill = await stage.findByRole("button", { name: "Active" });
    fireEvent.click(statusPill);
    await waitFor(() => {
      expect(view.host.getState().specs?.find((s) => s.title === "Cache Pruning Policy")?.status).toBe("archived");
    });
  });

  it("opens Verify and Implement wizards cleanly", async () => {
    await mountSpecDestination(null);
    const stage = within(screen.getByTestId("stage"));

    fireEvent.click(await stage.findByRole("button", { name: /^Verify$/i }));
    const verifyDialog = await screen.findByRole("dialog");
    expect(within(verifyDialog).getByRole("button", { name: "Start Verification" })).toBeTruthy();
    fireEvent.click(within(verifyDialog).getByRole("button", { name: "Cancel" }));

    fireEvent.click(stage.getByRole("button", { name: /^Implement$/i }));
    const implDialog = await screen.findByRole("dialog");
    expect(within(implDialog).getByRole("button", { name: "Start Implementation" })).toBeTruthy();
  });
});
