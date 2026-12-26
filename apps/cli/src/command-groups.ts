import type { CommandGroup } from "./framework/registry.ts";

export const commandGroups: readonly CommandGroup[] = [
  {
    families: [
      {
        name: "version",
        category: "introspection",
        summary: "Show CLI version and protocol revision",
      },
      {
        name: "commands",
        category: "introspection",
        summary: "List all CLI commands (supports --json & --schema)",
      },
      {
        name: "schema",
        category: "introspection",
        summary: "Emit JSON Schema for a command family or subcommand",
      },
      {
        name: "context",
        category: "introspection",
        summary: "Inspect current actor, Host, workspace, worktree, and access scope",
      },
      {
        name: "receipt",
        category: "introspection",
        summary: "Recover original receipt by commandId (exit code 6 recovery)",
      },
      {
        name: "status",
        category: "introspection",
        summary: "Show Host status, executors, projects, and workspaces",
      },
      {
        name: "doctor",
        category: "introspection",
        summary: "Check CLI, Host connectivity, auth mode, and environment health",
      },
      {
        name: "resolve",
        category: "introspection",
        summary: "Parse and resolve any Ramulus ID, Native Session ID, or ramulus:// URI",
      },
      {
        name: "completion",
        category: "introspection",
        summary: "Generate shell completion script (zsh, bash, fish)",
      },
    ],
    load: async () => (await import("./commands/introspection.ts")).registerIntrospectionCommands,
  },
  {
    families: [
      {
        name: "skills",
        category: "packages",
        summary: "List, read, validate, export, and import Skill packages",
      },
      {
        name: "profile",
        category: "packages",
        summary: "List, inspect, validate, export, and import Role Profile packages",
      },
      {
        name: "suite",
        category: "packages",
        summary: "List, inspect, validate, export, and import Orchestration Suite packages",
      },
    ],
    load: async () => (await import("./commands/packages.ts")).registerPackageCommands,
  },
  {
    families: [
      {
        name: "project",
        aliases: ["projects"],
        category: "workspace",
        summary: "Create, group, list, and manage Projects (supports --all-hosts)",
      },
      {
        name: "workspace",
        category: "workspace",
        summary: "Locate, create, inspect files/changes/diffs, and manage Workspaces",
      },
      {
        name: "worktree",
        category: "workspace",
        summary: "Git Worktree topology, create, diff, conflict checks, sync, merge, remove, ops, reconcile",
      },
      {
        name: "git",
        category: "workspace",
        summary: "Git branches, remote fetch/push, and Pull Request status/creation",
      },
    ],
    load: async () => (await import("./commands/projects-workspaces.ts")).registerProjectWorkspaceCommands,
  },
  {
    families: [
      {
        name: "agent",
        category: "orchestration",
        summary:
          "Create, message, observe, wait (SSE), delegate, report, ask/reply, fork, search, compact or hand off Agent sessions",
      },
      {
        name: "assignment",
        category: "orchestration",
        summary: "Manage recursive delegation Assignments and staged task DAGs",
      },
      {
        name: "graph",
        category: "orchestration",
        summary: "Query recursive Agent trees, coordination DAGs, lineage, and archive impact",
      },
    ],
    load: async () => (await import("./commands/agents-orchestration.ts")).registerAgentOrchestrationCommands,
  },
  {
    families: [
      {
        name: "computer",
        category: "domains",
        summary:
          "Native windows and displays, AX actions, scripts, waits, handoff and MP4 screen recording (macOS up to 120 FPS)",
      },
    ],
    load: async () => (await import("./commands/computer.ts")).registerComputerCommands,
  },
  {
    families: [
      {
        name: "browser",
        category: "domains",
        summary:
          "Host-managed Browser automation: open, navigate, @e1 DOM/AX snapshot, act, eval, console/network, wait & handoff",
      },
    ],
    load: async () => (await import("./commands/browser.ts")).registerBrowserCommands,
  },
  {
    families: [
      {
        name: "genui",
        category: "domains",
        summary: "Publish, list, and inspect inline GenUI surfaces (ramulus-genui)",
      },
    ],
    load: async () => (await import("./commands/genui.ts")).registerGenuiCommands,
  },
  {
    families: [
      {
        name: "plan",
        category: "domains",
        summary: "Inspect, create, remove, trigger, and forecast scheduled Plans",
      },
      {
        name: "run",
        category: "domains",
        summary: "List, cancel, and release WorkRuns",
      },
    ],
    load: async () => (await import("./commands/plans.ts")).registerPlanRunCommands,
  },
  {
    families: [
      {
        name: "terminal",
        category: "domains",
        summary: "List, open, send, read, SSE-wait, and close Host-managed Terminals",
      },
    ],
    load: async () => (await import("./commands/terminal.ts")).registerTerminalCommands,
  },
  {
    families: [
      { name: "settings", category: "domains", summary: "Discover settings and configure a connected workbench" },
    ],
    load: async () => (await import("./commands/settings.ts")).registerSettings,
  },
  {
    families: [
      {
        name: "library",
        category: "domains",
        summary: "Manage Workspace Library entries and explicit Agent files",
      },
    ],
    load: async () => (await import("./commands/library.ts")).registerLibraryCommands,
  },
  {
    families: [
      {
        name: "vault",
        category: "host",
        summary: "Manage operator credentials and verify configured services",
      },
      {
        name: "executors",
        aliases: ["agents"],
        category: "host",
        summary: "Executor readiness, refresh, and managed Agent software lifecycle",
      },
    ],
    load: async () => (await import("./commands/executors.ts")).registerExecutorCommands,
  },
  {
    families: [
      {
        name: "extensions",
        category: "host",
        summary: "List Host-registered Agent and Computer extensions",
      },
    ],
    load: async () => (await import("./commands/extensions.ts")).registerExtensionCommands,
  },
  {
    families: [
      {
        name: "host",
        category: "host",
        summary: "Host pairing, capacity, scheduling recommendation, Peer Hosts, and local service control",
      },
    ],
    load: async () => (await import("./commands/host.ts")).registerHostCommands,
  },
  {
    families: [
      {
        name: "cloud",
        category: "host",
        summary: "Optional Ramulus Cloud Account binding, headless device login, and Host directory",
      },
    ],
    load: async () => (await import("./commands/cloud.ts")).registerCloudCommands,
  },
  {
    families: [
      {
        name: "usage",
        category: "host",
        summary: "Aggregate token usage, estimated spend, cache savings, live quotas, and monthly budget alerts",
      },
    ],
    load: async () => (await import("./commands/usage.ts")).registerUsageCommands,
  },
  {
    families: [
      {
        name: "voice",
        category: "host",
        summary: "Inspect and maintain Host speech recognition vocabulary",
      },
    ],
    load: async () => (await import("./commands/voice.ts")).registerVoiceCommands,
  },
  {
    families: [
      {
        name: "companion",
        category: "domains",
        summary:
          "Multi-Companion control: turns, dual-plane publish, workers, delegation, matters, memory, watches & triggers",
      },
    ],
    load: async () => (await import("./commands/companion.ts")).registerCompanionCommands,
  },
  {
    families: [
      {
        name: "spec",
        category: "domains",
        summary:
          "Lightweight generic + enhanced Spec workflow, inline review comments, tasks, archive, and Git history",
      },
    ],
    load: async () => (await import("./commands/spec.ts")).registerSpecCommands,
  },
  {
    families: [
      {
        name: "history",
        category: "domains",
        summary: "Browse, search, inspect, and export Ramulus Agent conversation history",
      },
    ],
    load: async () => (await import("./commands/history.ts")).registerHistoryCommands,
  },
];
