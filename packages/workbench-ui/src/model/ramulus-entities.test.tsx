// @vitest-environment happy-dom
import type { HostState, HostStore } from "@ramulus/client";
import { formatNativeSessionUri, type HistorySessionSummary } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHistoryUi } from "../destinations/history/store.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { Markdown, openEntityChipContextMenu, sanitizeMarkdownHtml } from "../markdown.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext, TabVisibilityContext } from "../shell/context.ts";
import { EntityIdChip, SessionIdBadge } from "../workbench/EntityIdChip.tsx";
import { UserMessageContent } from "../workbench/UserMessageContent.tsx";
import { agentMatchesNativeSession, agentNativeSessions } from "./native-sessions.ts";
import {
  buildRamulusEntityIndex,
  createEntityCandidateScanner,
  extractRamulusEntityCandidates,
  resolveInlineRamulusIdentifier,
  resolveRamulusUriTarget,
  useScopedRamulusEntityIndex,
} from "./ramulus-entities.ts";
import { openRamulusUri } from "./ramulus-navigation.ts";

const sampleState = {
  host: { id: "h-local", name: "This Mac", kind: "local" as const, status: "online" as const, version: "0.1.0" },
  executors: [
    { id: "claude", name: "Claude Code", kind: "external" as const },
    { id: "codex", name: "Codex", kind: "external" as const },
  ],
  projects: [{ id: "p-1", name: "Ramulus", personal: false, createdAt: 1 }],
  workspaces: [
    {
      id: "w-main",
      projectId: "p-1",
      hostId: "h-local",
      name: "ramulus",
      path: "/repo",
      branch: "main",
      primary: true,
      worktree: false,
      role: null,
      unavailable: null,
      archived: false,
      createdAt: 1,
    },
  ],
  agents: [
    {
      id: "a-wiki",
      workspaceId: "w-main",
      title: "Auth Architecture Audit",
      executor: "claude",
      model: "claude-sonnet-4-6",
      effort: null,
      permissionMode: "ask" as const,
      parentId: null,
      forkOf: null,
      coordinationId: "cord-alpha",
      state: "running" as const,
      attention: null,
      unread: false,
      archived: false,
      pinned: false,
      nativeRef: { executor: "claude", nativeId: "814a2bd7-4699-43a0-9984-66a23eba223f" },
      nativeSessions: [
        {
          executor: "codex",
          nativeId: "thread_prior_99",
          lastSyncedTurnIndex: 2,
          resumable: true,
          updatedAt: 10,
        },
      ],
      createdAt: 1,
      updatedAt: 2,
    },
  ],
  assignments: [
    {
      id: "asgn-77",
      coordinationId: "cord-alpha",
      suiteName: null,
      suiteDigest: null,
      rootAgent: { hostId: "h-local", dataEpoch: "ep-1", agentId: "a-wiki", workspaceId: "w-main" },
      parentAssignmentId: null,
      fromAgent: { hostId: "h-local", dataEpoch: "ep-1", agentId: "a-wiki", workspaceId: "w-main" },
      toAgent: { hostId: "h-local", dataEpoch: "ep-1", agentId: "a-wiki", workspaceId: "w-main" },
      targetHostId: "h-local",
      targetWorkspaceId: "w-main",
      scope: "same-workspace" as const,
      depth: 1,
      title: "Verify token boundary",
      profile: "reviewer",
      executor: "claude",
      model: null,
      effort: null,
      dependsOn: [],
      gate: "auto" as const,
      context: {
        objective: "Verify",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      status: "completed" as const,
      runId: null,
      latestReportId: null,
      hasExplicitReport: false,
      dispatchCommandId: null,
      reason: null,
      createdAt: 1,
      updatedAt: 2,
      completedAt: 2,
    },
  ],
  schedules: [],
  companions: [],
  allCompanions: [],
  reports: [],
  crossQuestions: [],
  worktreeOps: [],
  specs: [],
  computerSessions: [],
} as unknown as Parameters<typeof buildRamulusEntityIndex>[0];

afterEach(cleanup);

function wrap(ui: React.ReactNode) {
  return <I18nProvider i18n={createI18n("en")}>{ui}</I18nProvider>;
}

describe("Ramulus unified entity & Native Session rendering", () => {
  it("finds references adjacent to long unbroken output with and without a Host scope", () => {
    const log = `Output: ${"aB012345".repeat(1_024)}`;
    const scoped = `${encodeURIComponent(JSON.stringify(["h-local", "ep-1", "g-phone"]))}~a-wiki`;
    expect(extractRamulusEntityCandidates(`${log} see a-wiki.`)).toEqual(["a-wiki"]);
    expect(extractRamulusEntityCandidates(`${log} ~12 · @${scoped}，${scoped}。`)).toEqual([`@${scoped}`, scoped]);
    expect(extractRamulusEntityCandidates(`codex:session-1${scoped}`)).toEqual(["codex:session-1", scoped]);
    expect(extractRamulusEntityCandidates("a-desk~a-wiki ramulus://agent/a-desk~a-wiki")).toEqual([
      "a-desk~a-wiki",
      "ramulus://agent/a-desk~a-wiki",
    ]);
    const idx = buildRamulusEntityIndex(sampleState);
    const { container } = render(wrap(<Markdown text={`${log} · a-wiki`} entityIndex={idx} />));
    expect(container.querySelector('a[data-ramulus-id="a-wiki"]')).toBeTruthy();
  });

  it("forgets incomplete IDs and rescans edits while keeping references on earlier lines", () => {
    const scan = createEntityCandidateScanner();
    const source = "See a-wiki.\n@desk~a-discussion and `local-file.ts`\nramulus://agent/a-test";
    for (let n = 1; n <= source.length; n++) {
      const part = source.slice(0, n);
      expect(new Set(scan(part))).toEqual(new Set(extractRamulusEntityCandidates(part)));
    }
    const refs = scan(source);
    expect(scan(`${source} more text`)).toBe(refs);
    expect(scan("a-wiki\na-wiki")).toEqual(["a-wiki"]);
    expect(scan("a-other\na-wiki")).toEqual(["a-other", "a-wiki"]);
    expect(scan("a-other\na-wiki\na-third\na-wiki")).toEqual(["a-other", "a-wiki", "a-third"]);
    expect(scan("plain text")).toEqual([]);
  });

  it("leaves plain history asleep on tab switches and subscribes when a reference appears", () => {
    const renders = vi.fn();
    const listeners = new Set<() => void>();
    const store = {
      getState: () => sampleState,
      subscribeTree: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    } as unknown as HostStore;
    function Row({ text }: { text: string }) {
      const index = useScopedRamulusEntityIndex(text);
      renders(index.tag);
      return null;
    }
    const view = (hidden: boolean, row: React.ReactNode) => (
      <HostProvider store={store}>
        <TabVisibilityContext.Provider value={hidden}>{row}</TabVisibilityContext.Provider>
      </HostProvider>
    );
    const plain = <Row text="plain text" />;
    const linked = <Row text="a-wiki" />;
    const { rerender } = render(view(false, plain));
    rerender(view(true, plain));
    rerender(view(false, plain));
    expect(renders).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
    rerender(view(false, linked));
    expect(listeners.size).toBe(1);
    rerender(view(true, linked));
    expect(listeners.size).toBe(0);
    rerender(view(false, linked));
    expect(listeners.size).toBe(1);
    rerender(view(false, plain));
    expect(listeners.size).toBe(0);
  });

  it.each([false, true])("skips plain Markdown during tab switches after streaming=%s", (streaming) => {
    const commits = vi.fn();
    const messages = (live: boolean) =>
      wrap(
        Array.from({ length: 12 }, (_, index) => {
          const text = `Completed paragraph **${index}** without references.`;
          return (
            <Profiler key={text} id={text} onRender={commits}>
              <Markdown text={text} streaming={live} />
            </Profiler>
          );
        }),
      );
    const settled = messages(false);
    const view = (hidden: boolean) => (
      <TabVisibilityContext.Provider value={hidden}>{settled}</TabVisibilityContext.Provider>
    );
    const { rerender } = render(
      <TabVisibilityContext.Provider value={false}>{messages(streaming)}</TabVisibilityContext.Provider>,
    );
    rerender(view(false));
    commits.mockClear();
    rerender(view(true));
    rerender(view(false));
    expect(commits).not.toHaveBeenCalled();
  });

  it("keeps escaped query separators and file positions inside one chip in both message directions", () => {
    const text =
      "查阅 ramulus://terminal/term-1?workspace=w-main&host=h-local 和 ramulus://file/w-main/docs/%E8%AE%BE%E8%AE%A1.md#L18C7-L26。";
    const { container } = render(
      wrap(
        <>
          <Markdown text={text} />
          <UserMessageContent text={text} />
        </>,
      ),
    );
    const chips = [...container.querySelectorAll("a[data-ramulus-href]")];
    expect(chips.map((el) => el.getAttribute("data-ramulus-href"))).toEqual([
      "ramulus://terminal/term-1?workspace=w-main&host=h-local",
      "ramulus://file/w-main/docs/%E8%AE%BE%E8%AE%A1.md#L18C7-L26",
      "ramulus://terminal/term-1?workspace=w-main&host=h-local",
      "ramulus://file/w-main/docs/%E8%AE%BE%E8%AE%A1.md#L18C7-L26",
    ]);
    expect(container.textContent).not.toContain("host=h-local");
    expect(container.querySelector(".im-tail")?.textContent).toBe("设计.md:18:7-26。");
  });
  it("resolves managed active, prior, and unimported Native Session IDs with zero false positives", () => {
    const idx = buildRamulusEntityIndex(sampleState);

    // 1. Active managed nativeRef (both explicit key and bare UUID)
    const activeByKey = resolveInlineRamulusIdentifier("native:claude:814a2bd7-4699-43a0-9984-66a23eba223f", idx);
    expect(activeByKey?.found).toBe(true);
    expect(activeByKey?.kind).toBe("agent");
    expect(activeByKey?.label).toBe("Auth Architecture Audit");
    expect(activeByKey?.statusTone).toBe("run");

    const activeBare = resolveInlineRamulusIdentifier("814a2bd7-4699-43a0-9984-66a23eba223f", idx);
    expect(activeBare?.found).toBe(true);
    expect(activeBare?.label).toBe("Auth Architecture Audit");

    // 2. Historical prior native session after mid-conversation executor switch
    const prior = resolveInlineRamulusIdentifier("codex:thread_prior_99", idx);
    expect(prior?.found).toBe(true);
    expect(prior?.isPriorNativeSession).toBe(true);
    expect(prior?.label).toBe("Auth Architecture Audit");
    expect(prior?.badge).toContain("prior");

    // 3. Unimported external native session (explicit key -> calm native session chip)
    const external = resolveInlineRamulusIdentifier("native:codex:thread_ext_42", idx);
    expect(external?.kind).toBe("session");
    expect(external?.isNativeOnly).toBe(true);
    expect(external?.badge).toBe("Codex");
    expect(external?.uri).toBe("ramulus://session/native/codex/thread_ext_42");

    // 4. Random unrelated UUID & hyphenated English words NEVER false-positive
    expect(resolveInlineRamulusIdentifier("11111111-2222-3333-4444-555555555555", idx)).toBeNull();
    expect(resolveInlineRamulusIdentifier("a-lot", idx)).toBeNull();
    expect(resolveInlineRamulusIdentifier("p-value", idx)).toBeNull();
    expect(resolveInlineRamulusIdentifier("w-unknown", idx)).toBeNull();
  });

  it("renders ramulus:// links, bare entity/native IDs, and protocol envelopes inside Markdown while protecting code fences", () => {
    const idx = buildRamulusEntityIndex(sampleState);
    const clicked: string[] = [];
    const md = [
      "<ramulus-env-reminder>Internal hidden guidance</ramulus-env-reminder>",
      "",
      "Check [Audit Thread](ramulus://agent/a-wiki), worktree `w-main`, task `asgn-77`,",
      "active native `814a2bd7-4699-43a0-9984-66a23eba223f`, prior `codex:thread_prior_99`,",
      "external `native:codex:thread_ext_42`, and unrelated `11111111-2222-3333-4444-555555555555` or `a-lot`.",
      "",
      "<system-reminder>",
      "Verify clean diff before merge.",
      "</system-reminder>",
      "",
      "<!-- ramulus:human:start:ops -->",
      "Human authored guidance stays visible.",
      "<!-- ramulus:human:end -->",
      "",
      "```ts",
      'const literal = "a-wiki";',
      "```",
    ].join("\n");

    expect(sanitizeMarkdownHtml('<p>Check <a href="ramulus://agent/a-wiki">Audit Thread</a></p>')).toContain(
      'data-ramulus-href="ramulus://agent/a-wiki"',
    );
    const { container } = render(
      wrap(<Markdown text={md} entityIndex={idx} onRamulusLink={(href) => clicked.push(href)} />),
    );

    // Hidden envelope is absent
    expect(container.textContent).not.toContain("Internal hidden guidance");

    // Entity chips rendered with live titles & icons
    const chips = Array.from(container.querySelectorAll<HTMLAnchorElement>("a.inline-material.is-entity"));
    expect(chips.map((c) => c.querySelector(".im-lbl")?.textContent)).toEqual([
      "Audit Thread",
      "ramulus (main)",
      "Verify token boundary",
      "Auth Architecture Audit",
      "Auth Architecture Audit",
      "thread_ext_42",
    ]);
    expect(chips.length).toBe(6);

    // Unrelated UUID & hyphenated word stay literal inline code
    const literalCodes = Array.from(container.querySelectorAll("code"))
      .filter((el) => !el.closest("pre, a"))
      .map((el) => el.textContent);
    expect(literalCodes).toContain("11111111-2222-3333-4444-555555555555");
    expect(literalCodes).toContain("a-lot");

    // Clicking a chip dispatches the canonical URI
    fireEvent.click(chips[0]!);
    expect(clicked).toEqual(["ramulus://agent/a-wiki"]);

    // Collapsed protocol envelope uses Ramulus <Disclosure> (.rm-disc.rm-envelope-disc)
    const disc = container.querySelector("details.rm-disc.rm-envelope-disc");
    expect(disc).not.toBeNull();
    expect(disc?.textContent).toContain("System Reminder");

    // Protected human callout renders cleanly
    const callout = container.querySelector(".rm-envelope-callout");
    expect(callout?.textContent).toContain("Human Note · ops");
    expect(callout?.textContent).toContain("Human authored guidance stays visible.");

    // Fenced code block was never rewritten
    expect(container.querySelectorAll("pre a.inline-material").length).toBe(0);
  });

  it("routes managed native sessions to their Agent tab and unimported native sessions to History preview", () => {
    useHistoryUi.getState().resetForTest();
    const openTab = vi.fn();
    const go = vi.fn();
    const fakeApi = {
      host: { getState: () => sampleState },
      openTab,
      go,
      ui: { getState: () => ({ selectedCompanionRef: null, set: vi.fn() }) },
      actions: { newAgent: vi.fn() },
      openSettings: vi.fn(),
      setRight: vi.fn(),
    } as unknown as ShellApi;

    // 1. Managed native session (prior executor switch) -> opens owning Agent tab
    expect(openRamulusUri(fakeApi, "ramulus://session/native/codex/thread_prior_99")).toBe(true);
    expect(openTab).toHaveBeenCalledWith("agent:a-wiki", expect.objectContaining({ dest: "workbench" }));

    // 2. Unlinked external native session -> opens History destination searching by nativeId
    expect(openRamulusUri(fakeApi, "ramulus://session/native/codex/thread_ext_42")).toBe(true);
    expect(go).toHaveBeenCalledWith("history");
    expect(useHistoryUi.getState().submittedQuery).toBe("thread_ext_42");
  });

  it("uses the full scoped executor and opaque ID for current, subagent and prior rows", () => {
    const current = { executor: "one~codex", nativeId: "thread/1" };
    const prior = { executor: "one~custom%3Areview", nativeId: current.nativeId };
    const other = { executor: current.executor, nativeId: "thread/2" };
    const nativeSessions = [current, prior, prior, other].map((ref) => ({
      ...ref,
      updatedAt: 1,
      lastSyncedTurnIndex: 1,
    }));
    const agent = { ...sampleState!.agents![0]!, executor: current.executor, nativeRef: current, nativeSessions };
    const target = {
      kind: "native" as const,
      executor: "custom:review",
      nativeId: current.nativeId,
      hostId: "host-one",
    };
    expect(agentMatchesNativeSession(agent, "host-one", target)).toBe(true);
    expect(agentMatchesNativeSession(agent, "host-two", target)).toBe(false);
    expect(agentMatchesNativeSession(agent, "host-one", { ...target, executor: "two~codex" })).toBe(false);
    expect(agentMatchesNativeSession(agent, "host-one", { ...target, nativeId: "Thread/1" })).toBe(false);
    expect(agentNativeSessions(agent).prior).toEqual([nativeSessions[1], nativeSessions[3]]);
    const child = {
      ...agent,
      nativeRef: null,
      nativeSubagent: {
        nativeId: current.nativeId,
        ownerAgentId: "one~parent",
        parentToolCallId: "tool",
        role: "reviewer",
      },
    };
    expect(agentNativeSessions(child)).toEqual({
      current,
      role: "reviewer",
      prior: [nativeSessions[1], nativeSessions[3]],
    });
    expect(agentNativeSessions({ ...agent, nativeRef: null }).prior).toHaveLength(3);
  });

  it("resolves and opens the same scoped owner without guessing across Hosts or executors", () => {
    useHistoryUi.getState().resetForTest();
    const nativeId = "thread_42";
    const state = {
      ...sampleState,
      workspaces: ["one", "two"].map((source) => ({
        ...sampleState!.workspaces![0]!,
        id: `${source}~w`,
        hostId: source,
      })),
      agents: ["one", "two"].map((source) => ({
        ...sampleState!.agents![0]!,
        id: `${source}~a`,
        workspaceId: `${source}~w`,
        executor: `${source}~codex`,
        nativeRef: { executor: `${source}~codex`, nativeId },
        nativeSessions: [
          { executor: `${source}~custom%3Areview`, nativeId: "old/42", lastSyncedTurnIndex: 1, updatedAt: 1 },
        ],
      })),
    } as HostState;
    const index = buildRamulusEntityIndex(state);
    const openTab = vi.fn();
    const go = vi.fn();
    const api = { host: { getState: () => state }, ui: { getState: () => ({}) }, openTab, go } as unknown as ShellApi;
    for (const link of [
      formatNativeSessionUri("codex", nativeId, "two"),
      formatNativeSessionUri("two~custom%3Areview", "old/42"),
      "native:two~codex%3Athread_42",
    ]) {
      const entity = resolveInlineRamulusIdentifier(link, index);
      expect(entity?.target).toEqual({ kind: "agent", agentId: "two~a" });
      openRamulusUri(api, link.startsWith("native:") ? entity!.target : link);
      expect(openTab).toHaveBeenLastCalledWith("agent:two~a", expect.anything());
    }
    expect(openTab).toHaveBeenCalledTimes(3);
    expect(resolveInlineRamulusIdentifier(nativeId, index)).toBeNull();
    for (const link of [
      formatNativeSessionUri("codex", nativeId),
      formatNativeSessionUri("claude", nativeId, "one"),
      formatNativeSessionUri("two~codex", nativeId, "one"),
      formatNativeSessionUri("codex", nativeId, "missing"),
    ]) {
      expect(resolveInlineRamulusIdentifier(link, index)?.found).toBe(false);
      openRamulusUri(api, link);
      expect(go).toHaveBeenLastCalledWith("history");
    }
    expect(openTab).toHaveBeenCalledTimes(3);
    const single = { ...state, agents: state.agents.slice(0, 1) };
    api.host.getState = () => single;
    openRamulusUri(api, formatNativeSessionUri("codex", nativeId));
    expect(openTab).toHaveBeenLastCalledWith("agent:one~a", expect.anything());
    useHistoryUi.getState().resetForTest();
  });

  it("keeps History preview on the selected Host and invalidates changed native references", () => {
    const history = useHistoryUi.getState();
    history.resetForTest();
    const first = {
      key: "ramulus:one~a",
      hostId: "one",
      nativeRef: { executor: "codex", nativeId: "same" },
    } as HistorySessionSummary;
    const second = { ...first, key: "ramulus:two~a", hostId: "two" };
    history.selectPreview(first);
    history.syncSelectedSession(second);
    expect(useHistoryUi.getState().selectedKey).toBe(first.key);
    history.cacheSessions([first]);
    history.cacheSessions([{ ...first, nativeRef: null }]);
    expect(useHistoryUi.getState().knownSessions[first.key]?.nativeRef).toBeNull();
    history.resetForTest();
  });

  it("renders SessionIdBadge with the complete ID, executor name, and copy button", () => {
    const { container } = render(
      wrap(
        <SessionIdBadge
          executor="claude"
          executorName="Claude Code"
          nativeId="814a2bd7-4699-43a0-9984-66a23eba223f"
          active
          tag="Native"
        />,
      ),
    );
    expect(container.querySelector(".rm-session-badge.is-active")).not.toBeNull();
    expect(container.querySelector(".rm-session-badge-id")?.textContent).toBe("814a2bd7-4699-43a0-9984-66a23eba223f");
    expect(container.querySelector(".rm-session-badge-exec")?.textContent).toBe("Claude Code");
    expect(container.querySelector(".rm-session-badge-tag")?.textContent).toBe("Native");
    expect(container.querySelector(".rm-session-badge-copy")).not.toBeNull();
  });

  it("renders SessionIdBadge row variant with full executor name, tag, readable ID, and clickable History jump", () => {
    const onOpen = vi.fn();
    const { container } = render(
      wrap(
        <SessionIdBadge
          variant="row"
          executor="antigravity"
          executorName="Antigravity"
          nativeId="7200eb2a-4699-43a0-9984-66a23eba223f"
          tag="Resumable"
          tagTone="accent"
          onOpen={onOpen}
        />,
      ),
    );
    expect(container.querySelector(".rm-session-badge.is-row.is-clickable")).not.toBeNull();
    expect(container.querySelector(".rm-session-badge-exec")?.textContent).toBe("Antigravity");
    expect(container.querySelector(".rm-session-badge-tag")?.textContent).toBe("Resumable");
    expect(container.querySelector(".rm-session-badge-id")?.textContent).toBe("7200eb2a-4699-43a0-9984-66a23eba223f");
    const mainBtn = container.querySelector<HTMLButtonElement>("button.rm-session-badge-main");
    expect(mainBtn).not.toBeNull();
    fireEvent.click(mainBtn!);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("resolves document preview links against the document directory for all four copy actions", () => {
    const menu = vi.fn();
    const api = {
      t: createI18n("en").t,
      host: { getState: () => sampleState },
      overlays: { menu },
    } as unknown as ShellApi;
    const target = document.createElement("a");
    target.href = "#";
    const event = { target, preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as Parameters<
      typeof openEntityChipContextMenu
    >[0];
    const open = (href: string) => {
      target.dataset.previewLink = href;
      return openEntityChipContextMenu(event, api, "w-main", api.t, "docs/readme.md");
    };
    expect(open("#topic")).toBe(false);
    expect(open("https://example.org")).toBe(false);
    expect(open("../app.ts#L3C4-L5")).toBe(true);
    expect(menu.mock.lastCall?.[1].slice(3).map((item: { preview: string }) => item.preview)).toEqual([
      "app.ts",
      "/repo/app.ts",
      "app.ts:3:4-5",
      "ramulus://file/w-main/app.ts#L3C4-L5",
    ]);
  });

  it("renders clickable entity & native session chips in UserMessageContent and routes plan/run URIs", () => {
    const openTab = vi.fn();
    const go = vi.fn();
    const fakeApi = {
      host: { getState: () => sampleState },
      openTab,
      go,
      ui: { getState: () => ({ selectedCompanionRef: null, set: vi.fn() }) },
      actions: { newAgent: vi.fn() },
      openSettings: vi.fn(),
      setRight: vi.fn(),
      overlays: { menu: vi.fn(), toast: vi.fn() },
    } as unknown as ShellApi;

    expect(openRamulusUri(fakeApi, "ramulus://plan/s-nightly")).toBe(true);
    expect(openTab).toHaveBeenCalledWith("schedule:s-nightly", expect.objectContaining({ dest: "plans" }));
    expect(openRamulusUri(fakeApi, "ramulus://run/r-7")).toBe(true);
    expect(openTab).toHaveBeenCalledWith("run:r-7", expect.objectContaining({ dest: "plans" }));

    const { container } = render(
      wrap(
        <ShellContext.Provider value={fakeApi}>
          <UserMessageContent
            text="Please inspect [Audit](ramulus://agent/a-wiki) and `native:codex:thread_ext_42`."
            foldable={false}
          />
          <EntityIdChip icon="agent" executor="claude" label="Auth Audit" rawId="a-wiki" copyable />
        </ShellContext.Provider>,
      ),
    );

    const links = Array.from(container.querySelectorAll<HTMLAnchorElement>("a[data-ramulus-href]"));
    expect(links.length).toBe(2);
    fireEvent.click(links[0]!);
    expect(openTab).toHaveBeenCalledWith("agent:a-wiki", expect.objectContaining({ dest: "workbench" }));

    // Executor-branded inline chip rendered for claude/codex
    expect(container.querySelector(".inline-material .im-exec-img")).not.toBeNull();
  });

  it("unscopes multi-Host executor display names and preserves unimported native session IDs", () => {
    const scopedState = {
      ...sampleState,
      executors: [{ id: "local~codex", name: "Codex" }],
    } as unknown as HostState;
    const rawUuid = "01a24fa3-e877-7a60-91a5-b629651874ca";
    const idx = buildRamulusEntityIndex(scopedState);
    const unresolved = resolveRamulusUriTarget(
      { kind: "session", session: { kind: "native", executor: "codex", nativeId: rawUuid } },
      idx,
      rawUuid,
    );
    expect(unresolved.label).toBe(rawUuid);
    expect(unresolved.badge).toBe("Codex");

    // Once History caches a Ramulus session linked to that nativeRef, raw-UUID label upgrades to real title
    const hydratedIdx = buildRamulusEntityIndex(scopedState, [
      {
        key: "ramulus:a-linked-disk",
        origin: "ramulus",
        hostId: "local",
        hostName: "This Mac",
        projectId: "p1",
        projectName: "Ramulus",
        workspaceId: "w1",
        workspaceName: "main",
        workspacePath: "/tmp/ramulus",
        branch: "main",
        repoKey: null,
        agentId: "a-linked-disk",
        nativeRef: { executor: "codex", nativeId: rawUuid },
        title: "Hydrated Disk Audit",
        preview: "",
        executor: "codex",
        model: "auto/gpt-6-luna",
        state: null,
        attention: null,
        archived: false,
        archivedAt: null,
        pinned: false,
        parentId: null,
        forkOf: null,
        forkMode: null,
        scheduleId: null,
        coordinationId: null,
        profile: null,
        turnCount: 1,
        inputTokens: null,
        outputTokens: null,
        costUsd: null,
        modifiedFiles: [],
        flags: [],
        createdAt: 1,
        updatedAt: 1,
      },
    ]);
    const hydrated = resolveRamulusUriTarget(
      { kind: "session", session: { kind: "native", executor: "codex", nativeId: rawUuid } },
      hydratedIdx,
      rawUuid,
    );
    expect(hydrated.label).toBe("Hydrated Disk Audit");
    expect(hydrated.badge).toBe("Codex");
  });

  it("does not re-render Markdown when unrelated HostState slices, volatile agent metrics, or sibling entities update", () => {
    const baseAgent = sampleState?.agents?.[0];
    if (!sampleState || !baseAgent) throw new Error("Expected sampleState with at least one agent");
    const listeners = new Set<() => void>();
    const makeOtherAgent = (state: "idle" | "running", title = "Other Thread") => ({
      ...baseAgent,
      id: "a-other",
      title,
      state,
      nativeRef: null,
      nativeSessions: [],
      coordinationId: null,
    });
    let currentState = {
      ...sampleState,
      agents: [baseAgent, makeOtherAgent("idle")],
      terminals: [
        { id: "term-1", workspaceId: "w-main", title: "zsh", oscTitle: "idle", running: true, exitCode: null },
      ],
      changesByWorkspace: {},
    } as unknown as HostState;

    const fakeStore = {
      getState: () => currentState,
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      subscribeTree: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    } as unknown as HostStore;

    const emitState = (next: HostState) => {
      currentState = next;
      act(() => {
        for (const fn of listeners) fn();
      });
    };

    let plainCommits = 0;
    let codeCommits = 0;
    let entityCommits = 0;

    const { container } = render(
      wrap(
        <HostProvider store={fakeStore}>
          <Profiler
            id="plain"
            onRender={() => {
              plainCommits++;
            }}
          >
            <Markdown text="Plain prose paragraph with no entity references at all." />
          </Profiler>
          <Profiler
            id="code"
            onRender={() => {
              codeCommits++;
            }}
          >
            <Markdown text="Inspect `src/app.ts` and `const value = 42` for details." />
          </Profiler>
          <Profiler
            id="entity"
            onRender={() => {
              entityCommits++;
            }}
          >
            <Markdown text={"Check `a-wiki`.\n\nUnrelated paragraph without any entities."} />
          </Profiler>
        </HostProvider>,
      ),
    );

    expect(plainCommits).toBe(1);
    expect(codeCommits).toBe(1);
    expect(entityCommits).toBe(1);
    expect(container.querySelector('a[data-ramulus-id="a-wiki"] .im-status-dot')?.getAttribute("data-tone")).toBe(
      "run",
    );

    // 1. Unrelated non-entity slice change (`changesByWorkspace` 5s/15s poll) -> ZERO re-renders!
    emitState({ ...currentState, changesByWorkspace: { "w-main": { refreshing: true } } } as unknown as HostState);
    expect(plainCommits).toBe(1);
    expect(codeCommits).toBe(1);
    expect(entityCommits).toBe(1);

    // 2. Volatile agent fields (`updatedAt`, `unread`, `usage`) on referenced agent -> ZERO re-renders!
    emitState({
      ...currentState,
      agents: [{ ...currentState.agents[0]!, updatedAt: 999, unread: true }, currentState.agents[1]!],
    } as unknown as HostState);
    expect(plainCommits).toBe(1);
    expect(codeCommits).toBe(1);
    expect(entityCommits).toBe(1);

    // 3. Sibling unrelated agent state/title change & terminal oscTitle churn -> ZERO re-renders!
    emitState({
      ...currentState,
      agents: [currentState.agents[0]!, makeOtherAgent("running", "Busy Sibling")],
      terminals: [
        { id: "term-1", workspaceId: "w-main", title: "zsh", oscTitle: "pnpm test", running: true, exitCode: null },
      ],
    } as unknown as HostState);
    expect(plainCommits).toBe(1);
    expect(codeCommits).toBe(1);
    expect(entityCommits).toBe(1);

    // 4. Referenced agent `a-wiki` itself changes state (`running -> done`) -> ONLY entity Markdown updates!
    emitState({
      ...currentState,
      agents: [{ ...currentState.agents[0]!, state: "done" }, currentState.agents[1]!],
    } as unknown as HostState);
    expect(plainCommits).toBe(1);
    expect(codeCommits).toBe(1);
    expect(entityCommits).toBe(2);
    expect(container.querySelector('a[data-ramulus-id="a-wiki"] .im-status-dot')?.getAttribute("data-tone")).toBe("ok");
  });

  it("handles HostDirectory JSON-tuple IDs, CJK boundaries, colon prefixes, spaced inline code, and clean chip copy", () => {
    const scopeKey = encodeURIComponent(JSON.stringify(["h-local", "ep-1", "g-phone"]));
    const scopedAgentId = `${scopeKey}~a-wiki`;
    const scopedState = {
      ...sampleState,
      agents: [{ ...sampleState!.agents![0]!, id: scopedAgentId }],
    } as unknown as Parameters<typeof buildRamulusEntityIndex>[0];
    const idx = buildRamulusEntityIndex(scopedState);

    const md = [
      `请查看 ${scopedAgentId}！另外 Agent:a-wiki、\` a-wiki \` 和 [报表](artifact:q4.pdf) 都应该渲染。`,
    ].join("\n");
    const { container } = render(wrap(<Markdown text={md} entityIndex={idx} />));

    // Must never leave raw `%5B%22...` leaked next to an entity chip
    expect(container.textContent).not.toContain("%5B");
    expect(container.textContent).not.toContain("%22");

    const chips = Array.from(container.querySelectorAll<HTMLAnchorElement>("a.inline-material.is-entity"));
    expect(chips.length).toBe(4);
    expect(chips[0]?.getAttribute("data-ramulus-href")).toBe("ramulus://agent/a-wiki");
    expect(chips[1]?.getAttribute("data-ramulus-href")).toBe("ramulus://agent/a-wiki");
    expect(chips[2]?.getAttribute("data-ramulus-href")).toBe("ramulus://agent/a-wiki");
    expect(chips[3]?.getAttribute("data-ramulus-href")).toBe("artifact:q4.pdf");

    // Delegated copy serializes entity chips without `TitleBadge` mashup or `href="#"`
    const mdRoot = container.querySelector<HTMLElement>(".md")!;
    const range = document.createRange();
    range.selectNodeContents(mdRoot);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    const setData = vi.fn();
    fireEvent.copy(mdRoot, { clipboardData: { setData } });
    expect(setData).toHaveBeenCalledWith(
      "text/plain",
      expect.stringContaining("[Auth Architecture Audit](ramulus://agent/a-wiki)"),
    );
    const plainArg = setData.mock.calls.find((c) => c[0] === "text/plain")?.[1] as string;
    const htmlArg = setData.mock.calls.find((c) => c[0] === "text/html")?.[1] as string;
    expect(plainArg).not.toContain("AuditClaude Code");
    expect(htmlArg).toContain('href="ramulus://agent/a-wiki"');
    expect(htmlArg).not.toContain('href="#"');
    expect(htmlArg).not.toContain("<img");
    sel?.removeAllRanges();
  });

  it("never leaks PUA mention sentinels inside UserMessageContent protocol envelopes or multi-line inline code", () => {
    const text = [
      "Check @a-wiki and multi-line code `@a-wiki",
      "still code`.",
      "",
      "<system-reminder>",
      "Do not leak @a-wiki here.",
      "</system-reminder>",
      "",
      "<!-- ramulus:human:start:review -->",
      "Human note referencing @a-wiki.",
      "<!-- ramulus:human:end -->",
    ].join("\n");
    const mentions = [{ kind: "agent" as const, ref: "a-wiki", label: "Auth Architecture Audit" }];
    const { container } = render(wrap(<UserMessageContent text={text} mentions={mentions} />));

    // Zero Private-Use-Area sentinel leaks (`\uE010` / `\uE011`) anywhere in DOM
    expect(container.innerHTML).not.toContain("\uE010");
    expect(container.innerHTML).not.toContain("\uE011");

    // Multi-line inline code stays literal <code>
    const inlineCode = container.querySelector("code");
    expect(inlineCode?.textContent).toContain("@a-wiki");
    expect(inlineCode?.querySelector(".inline-material")).toBeNull();

    // Collapsed envelope preserves literal `@a-wiki` instead of PUA tofu
    const envPre = container.querySelector(".rm-envelope-body");
    expect(envPre?.textContent).toContain("@a-wiki");

    // Human callout hydrates `@a-wiki` into a real mention chip
    const calloutChip = container.querySelector(".rm-envelope-callout-body [data-mention-token='@a-wiki']");
    expect(calloutChip).not.toBeNull();
  });
});
