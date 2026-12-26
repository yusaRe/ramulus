import { cacheScopeKey, findGitCloneProgress, newCommandId } from "@ramulus/client";
import {
  type ComposioStatus,
  type ExecutorId,
  type HostCredential,
  type LibraryMcp,
  type LibraryPluginProbeResult,
  LibraryResource,
  type MarketMcpItem,
  type MarketMcpRuntime,
  type MarketPluginItem,
  type MarketSkillItem,
  type MarketSkillPreview,
  type McpMarketView,
  type SkillSourceProbeResult,
} from "@ramulus/core";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { copyClientText, openExternalUrl } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { useUi } from "../../state/ui-store.ts";
import { CloneProgressCard } from "../../ui/CloneProgressCard.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { usePanelVisible } from "../../ui/KeepAlivePanels.tsx";
import { LoadMoreButton } from "../../ui/LoadMoreButton.tsx";
import { useOverlays } from "../../ui/overlays.tsx";
import { ServiceBrandIcon } from "../../ui/ServiceBrandIcon.tsx";
import { SurfacePending } from "../../ui/SurfacePending.tsx";
import { WizardDone, WizardOptionCard, WizardOptionGroup } from "../../ui/Wizard.tsx";
import { formatCompactCount } from "./aggregate.ts";
import { extractGitHubOwner, LibraryItemIcon } from "./LibraryItemIcon.tsx";
import { SkillMarkdownDocument } from "./SkillFilesModal.tsx";
import {
  LibraryError,
  LibraryScopeButton,
  type NativeStatusSummary,
  useLibraryMutation,
  useLibraryScope,
} from "./shared.tsx";
import { TargetSelection, useLibraryEntries, useTargetCatalog } from "./TargetSelection.tsx";
import { rawLibraryId, targetEligibility } from "./target-catalog.ts";

function MarketItemIcon({ item, size }: { item: MarketSkillItem | MarketMcpItem; size: number }) {
  return "server" in item ? (
    <LibraryItemIcon
      kind="mcp"
      name={item.composioToolkit ?? item.name}
      title={item.title}
      description={item.description}
      iconUrl={item.iconUrl}
      url={item.server.transport !== "stdio" ? item.server.url : undefined}
      command={item.server.transport === "stdio" ? item.server.command : undefined}
      args={item.server.transport === "stdio" ? item.server.args : undefined}
      homepage={item.homepage}
      repo={item.repository}
      tags={item.tags}
      size={size}
    />
  ) : (
    <LibraryItemIcon
      kind="skill"
      name={item.name}
      description={item.description}
      repo={item.repo}
      homepage={item.homepage}
      domain={item.category}
      size={size}
    />
  );
}

type MarketKind = "skills" | "mcp" | "plugins";
type SkillTab = "popular" | "trending" | "hot" | "official";

const MCP_VIEWS: readonly McpMarketView[] = ["popular", "registry", "community", "remote", "local"];
const SKILL_CATEGORIES = ["all", "workflow", "frontend", "documents", "testing", "security", "dev"] as const;
const MCP_CATEGORIES = ["all", "docs", "search", "database", "dev", "design", "productivity", "cloud"] as const;

const MARKET_SKELETON_KEYS = ["sk1", "sk2", "sk3", "sk4", "sk5", "sk6"] as const;

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const SCOPED_NPM_RE = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*(?:@[a-z0-9._-]+)?$/i;
const UNSCOPED_MCP_NPM_RE = /^(?=.*[-_.])[a-z0-9][a-z0-9._-]*mcp[a-z0-9._-]*(?:@[a-z0-9._-]+)?$/i;
const GENERIC_NON_PACKAGE_QUERIES = new Set(["mcp-server", "mcp-servers", "server-mcp", "my-mcp"]);
const GITHUB_SHORTHAND_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{2,100})$/;

function mcpViewLabelKey(
  view: McpMarketView,
):
  | "library.market.mcpView.popular"
  | "library.market.mcpView.registry"
  | "library.market.mcpViewCommunity"
  | "library.market.mcpView.remote"
  | "library.market.mcpView.local" {
  switch (view) {
    case "community":
      return "library.market.mcpViewCommunity";
    case "registry":
      return "library.market.mcpView.registry";
    case "remote":
      return "library.market.mcpView.remote";
    case "local":
      return "library.market.mcpView.local";
    default:
      return "library.market.mcpView.popular";
  }
}

function mcpSourceLabelKey(
  source: MarketMcpItem["source"],
  includeFeatured = false,
):
  | "library.market.mcpSourceFeatured"
  | "library.market.mcpSourceRegistry"
  | "library.market.mcpSourceNpm"
  | "library.market.mcpSourcePypi"
  | "library.market.mcpSourceGithub"
  | "library.market.mcpSourceCustom"
  | null {
  switch (source) {
    case "featured":
      return includeFeatured ? "library.market.mcpSourceFeatured" : null;
    case "registry":
      return "library.market.mcpSourceRegistry";
    case "npm":
      return "library.market.mcpSourceNpm";
    case "pypi":
      return "library.market.mcpSourcePypi";
    case "github":
      return "library.market.mcpSourceGithub";
    case "custom":
      return "library.market.mcpSourceCustom";
  }
}

function looksLikeRepoOrPathSource(raw: string): boolean {
  const s = raw.trim();
  if (/^(https?:\/\/|git@|ssh:\/\/|file:\/\/)/i.test(s)) return true;
  if (/^(\/|\.\/|\.\.\/|~\/|[A-Za-z]:\\)/.test(s)) return true;
  return !s.includes(" ") && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:[@:/#].*)?$/.test(s);
}

function isStrictMcpPaste(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  if (s.startsWith("{") && s.endsWith("}")) return true;
  if (/^(?:claude|codex)\s+mcp\s+add\b/i.test(s)) return true;
  if (/^https?:\/\/\S+$/i.test(s)) return true;
  if (/^(?:npx|uvx|bunx|pnpm\s+dlx|node|python3?|docker|deno)\s+\S+/i.test(s)) return true;
  return false;
}

function stripPackageVersionTag(rawPkg: string): string {
  const trimmed = rawPkg.trim();
  if (!trimmed) return "";
  return trimmed.replace(/(?!^)@[^/]+$/, "");
}

function slugifyMcpName(raw: string): string {
  const cleaned = stripPackageVersionTag(raw)
    .toLowerCase()
    .replace(/^@[^/]+\//, "")
    .replace(/^server-/, "")
    .replace(/-mcp(?:-server)?$/, "")
    .replace(/^mcp-(?:server-)?/, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "custom-mcp";
}

function splitShellArgs(raw: string): string[] {
  const args: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? "";
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        cur += raw[++i] ?? "";
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < raw.length) {
      cur += raw[++i] ?? "";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        args.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur) args.push(cur);
  return args;
}

function extractEnvVarName(rawVal: unknown, fallbackKey: string): string {
  if (typeof rawVal === "string") {
    const m = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(rawVal.trim());
    if (m?.[1] && ENV_NAME_RE.test(m[1])) return m[1];
  }
  return fallbackKey;
}

function normalizeQuickUrl(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return `${url.origin}${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

function inferQuickRuntime(server: LibraryMcp): MarketMcpRuntime {
  if (server.transport !== "stdio") return "remote";
  const cmd = server.command.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  if (cmd === "npx" || cmd === "bunx" || cmd === "pnpm") return "npx";
  if (cmd === "uvx" || cmd === "uv") return "uvx";
  if (cmd === "docker" || cmd === "podman") return "docker";
  return "binary";
}

function inferQuickAuthKind(server: LibraryMcp, requiredEnv: readonly string[]): "none" | "oauth" | "api_key" | "env" {
  if (server.transport !== "stdio") {
    if (server.oauth) return "oauth";
    if (server.bearerTokenEnv || server.bearerCredentialId || requiredEnv.length > 0) return "api_key";
    if (server.headers?.some((h) => /auth|key|token/i.test(h.name))) return "api_key";
    return "none";
  }
  return requiredEnv.length > 0 || server.env.length > 0 ? "env" : "none";
}

function isServerDefObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.command === "string" ||
    typeof rec.url === "string" ||
    typeof rec.httpUrl === "string" ||
    typeof rec.serverUrl === "string"
  );
}

function buildQuickJsonItem(
  rawName: string,
  def: Record<string, unknown>,
  usedNames: Set<string>,
): MarketMcpItem | null {
  const rawUrl =
    typeof def.url === "string"
      ? def.url.trim()
      : typeof def.httpUrl === "string"
        ? def.httpUrl.trim()
        : typeof def.serverUrl === "string"
          ? def.serverUrl.trim()
          : null;

  let baseName = slugifyMcpName(rawName);
  if (rawUrl && /^https?:\/\//i.test(rawUrl)) {
    const cleanUrl = normalizeQuickUrl(rawUrl);
    if (!cleanUrl) return null;
    if (rawName === "custom-mcp") {
      try {
        const hostSeg = new URL(cleanUrl).hostname.replace(/^(?:mcp|api|connect|www)\./i, "").split(".")[0];
        if (hostSeg) baseName = slugifyMcpName(hostSeg);
      } catch {
        // keep baseName
      }
    }
    let name = baseName;
    let suffix = 2;
    while (usedNames.has(name)) {
      name = `${baseName}-${suffix++}`;
    }
    usedNames.add(name);
    const isSse = def.transport === "sse" || def.type === "sse" || /\/sse\/?$/i.test(cleanUrl);
    const rawHeaders =
      def.headers && typeof def.headers === "object" && !Array.isArray(def.headers)
        ? Object.entries(def.headers as Record<string, unknown>)
            .filter(([k, v]) => HEADER_NAME_RE.test(k.trim()) && typeof v === "string")
            .map(([k, v]) => ({ name: k.trim(), value: String(v) }))
        : [];
    const bearerTokenEnv =
      typeof def.bearerTokenEnv === "string" && ENV_NAME_RE.test(def.bearerTokenEnv.trim())
        ? def.bearerTokenEnv.trim()
        : null;
    const requiredEnv = bearerTokenEnv ? [bearerTokenEnv] : [];
    const server: LibraryMcp = {
      transport: isSse ? "sse" : "http",
      url: cleanUrl,
      bearerTokenEnv,
      ...(rawHeaders.length > 0 ? { headers: rawHeaders } : {}),
    };
    return {
      id: `quick:json:${name}`,
      name,
      title: rawName === "custom-mcp" ? name : rawName.trim() || name,
      description: cleanUrl,
      source: "custom",
      official: false,
      authKind: inferQuickAuthKind(server, requiredEnv),
      runtime: "remote",
      tags: [isSse ? "sse" : "http", "json"],
      requiredEnv,
      server,
    };
  }

  if (typeof def.command === "string" && def.command.trim()) {
    const command = def.command.trim();
    const args = Array.isArray(def.args) ? def.args.filter((a): a is string => typeof a === "string") : [];
    if (rawName === "custom-mcp") {
      const pkgTok = args.find((a) => !a.startsWith("-") && a !== "dlx" && a !== "run") ?? command;
      baseName = slugifyMcpName(pkgTok);
    }
    let name = baseName;
    let suffix = 2;
    while (usedNames.has(name)) {
      name = `${baseName}-${suffix++}`;
    }
    usedNames.add(name);
    const envEntries: Array<{ name: string; variable: string }> = [];
    const requiredEnv: string[] = [];
    if (def.env && typeof def.env === "object" && !Array.isArray(def.env)) {
      for (const [k, v] of Object.entries(def.env as Record<string, unknown>)) {
        const key = k.trim();
        if (!ENV_NAME_RE.test(key)) continue;
        envEntries.push({ name: key, variable: extractEnvVarName(v, key) });
        requiredEnv.push(key);
      }
    }
    const server: LibraryMcp = { transport: "stdio", command, args, env: envEntries };
    return {
      id: `quick:json:${name}`,
      name,
      title: rawName === "custom-mcp" ? name : rawName.trim() || name,
      description: `${command} ${args.join(" ")}`.trim(),
      source: "custom",
      official: false,
      authKind: inferQuickAuthKind(server, requiredEnv),
      runtime: inferQuickRuntime(server),
      tags: ["stdio", "json"],
      requiredEnv,
      server,
    };
  }

  return null;
}

function parseCliMcpAddInput(raw: string): MarketMcpItem[] {
  if (!/^(?:claude|codex)\s+mcp\s+add\b/i.test(raw)) return [];
  const tokens = splitShellArgs(raw);
  if (tokens.length < 4) return [];
  const rest = tokens.slice(3);

  let transport: "http" | "sse" | "stdio" | null = null;
  let flagUrl: string | null = null;
  const envEntries: Array<{ name: string; variable: string }> = [];
  const envSeen = new Set<string>();
  const headers: Array<{ name: string; value: string }> = [];
  const positionals: string[] = [];
  let stdioCmdTokens: string[] = [];

  const pushEnv = (spec: string) => {
    const eq = spec.indexOf("=");
    const rawKey = (eq >= 0 ? spec.slice(0, eq) : spec).trim();
    const rawVal = eq >= 0 ? spec.slice(eq + 1).trim() : "";
    if (!ENV_NAME_RE.test(rawKey) || envSeen.has(rawKey)) return;
    envSeen.add(rawKey);
    envEntries.push({ name: rawKey, variable: extractEnvVarName(rawVal, rawKey) });
  };

  const pushHeader = (spec: string) => {
    const colon = spec.indexOf(":");
    if (colon <= 0) return;
    const hName = spec.slice(0, colon).trim();
    const hVal = spec.slice(colon + 1).trim();
    if (!HEADER_NAME_RE.test(hName)) return;
    headers.push({ name: hName, value: hVal });
  };

  const setTransport = (val: string) => {
    const norm = val.trim().toLowerCase();
    if (norm === "http" || norm === "streamable-http" || norm === "streamable_http") transport = "http";
    else if (norm === "sse") transport = "sse";
    else if (norm === "stdio") transport = "stdio";
  };

  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i] ?? "";
    if (tok === "--") {
      stdioCmdTokens = rest.slice(i + 1);
      break;
    }
    if (tok === "--transport" || tok === "-t") {
      const next = rest[++i];
      if (next) setTransport(next);
      continue;
    }
    if (tok.startsWith("--transport=")) {
      setTransport(tok.slice("--transport=".length));
      continue;
    }
    if (tok === "-e" || tok === "--env") {
      const next = rest[++i];
      if (next) pushEnv(next);
      continue;
    }
    if (tok.startsWith("--env=")) {
      pushEnv(tok.slice("--env=".length));
      continue;
    }
    if (tok === "-H" || tok === "--header") {
      const next = rest[++i];
      if (next) pushHeader(next);
      continue;
    }
    if (tok.startsWith("--header=")) {
      pushHeader(tok.slice("--header=".length));
      continue;
    }
    if (tok === "--scope" || tok === "-s") {
      i++;
      continue;
    }
    if (tok.startsWith("--scope=")) {
      continue;
    }
    if (tok === "--url") {
      const next = rest[++i];
      if (next) flagUrl = next;
      continue;
    }
    if (tok.startsWith("--url=")) {
      flagUrl = tok.slice("--url=".length);
      continue;
    }
    if (tok.startsWith("-")) {
      continue;
    }
    positionals.push(tok);
    if (positionals.length === 2 && !/^https?:\/\//i.test(tok)) {
      stdioCmdTokens = [tok, ...rest.slice(i + 1)];
      positionals.pop();
      break;
    }
  }

  const rawName = positionals[0]?.trim();
  if (!rawName) return [];
  const name = slugifyMcpName(rawName);

  const remoteCandidate = flagUrl ?? (positionals[1] && /^https?:\/\//i.test(positionals[1]) ? positionals[1] : null);
  if (remoteCandidate && transport !== "stdio") {
    const cleanUrl = normalizeQuickUrl(remoteCandidate);
    if (!cleanUrl) return [];
    const isSse = transport === "sse" || /\/sse\/?$/i.test(cleanUrl);
    const server: LibraryMcp = {
      transport: isSse ? "sse" : "http",
      url: cleanUrl,
      bearerTokenEnv: null,
      ...(headers.length > 0 ? { headers } : {}),
    };
    return [
      {
        id: `quick:cli:${name}`,
        name,
        title: rawName,
        description: cleanUrl,
        source: "custom",
        official: false,
        authKind: inferQuickAuthKind(server, []),
        runtime: "remote",
        tags: [isSse ? "sse" : "http", "cli"],
        requiredEnv: [],
        server,
      },
    ];
  }

  const cmdTokens = stdioCmdTokens.length > 0 ? stdioCmdTokens : positionals.slice(1);
  const [command, ...args] = cmdTokens;
  if (!command) return [];
  const requiredEnv = envEntries.map((e) => e.name);
  const server: LibraryMcp = { transport: "stdio", command, args, env: envEntries };
  return [
    {
      id: `quick:cli:${name}`,
      name,
      title: rawName,
      description: `${command} ${args.join(" ")}`.trim(),
      source: "custom",
      official: false,
      authKind: inferQuickAuthKind(server, requiredEnv),
      runtime: inferQuickRuntime(server),
      tags: ["stdio", "cli"],
      requiredEnv,
      server,
    },
  ];
}

function parseQuickMcpInputs(raw: string): MarketMcpItem[] {
  const s = raw.trim();
  if (!s) return [];

  // 1. Multi-server or single-server JSON snippet (`.mcp.json`, `.vscode/mcp.json`, or direct server object)
  if (s.startsWith("{") && s.endsWith("}")) {
    try {
      const parsed = JSON.parse(s) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
      const container =
        parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)
          ? (parsed.mcpServers as Record<string, unknown>)
          : parsed.mcp && typeof parsed.mcp === "object" && !Array.isArray(parsed.mcp)
            ? (parsed.mcp as Record<string, unknown>)
            : parsed.servers && typeof parsed.servers === "object" && !Array.isArray(parsed.servers)
              ? (parsed.servers as Record<string, unknown>)
              : null;

      const usedNames = new Set<string>();
      const out: MarketMcpItem[] = [];
      if (container) {
        for (const [key, def] of Object.entries(container)) {
          if (!isServerDefObject(def)) continue;
          const item = buildQuickJsonItem(key, def, usedNames);
          if (item) out.push(item);
        }
        return out;
      }

      if (isServerDefObject(parsed)) {
        const name = typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : "custom-mcp";
        const item = buildQuickJsonItem(name, parsed, usedNames);
        return item ? [item] : [];
      }

      for (const [key, def] of Object.entries(parsed)) {
        if (!isServerDefObject(def)) continue;
        const item = buildQuickJsonItem(key, def, usedNames);
        if (item) out.push(item);
      }
      return out;
    } catch {
      return [];
    }
  }

  // 2. `claude mcp add ...` / `codex mcp add ...`
  if (/^(?:claude|codex)\s+mcp\s+add\b/i.test(s)) {
    return parseCliMcpAddInput(s);
  }

  // 3. Direct HTTP/SSE URL or GitHub repo URL
  if (/^https?:\/\/\S+$/i.test(s)) {
    try {
      const parsedUrl = new URL(s);
      if (parsedUrl.hostname === "github.com" || parsedUrl.hostname === "www.github.com") {
        const [owner, rawRepo] = parsedUrl.pathname.split("/").filter(Boolean);
        const repo = rawRepo?.replace(/\.git$/i, "");
        if (owner && repo) {
          const finalName = slugifyMcpName(repo);
          const server: LibraryMcp = {
            transport: "stdio",
            command: "npx",
            args: ["-y", `github:${owner}/${repo}`],
            env: [],
          };
          return [
            {
              id: `quick:github:${owner}/${repo}`,
              name: finalName,
              title: `${owner}/${repo}`,
              description: `npx -y github:${owner}/${repo}`,
              source: "custom",
              official: false,
              authKind: "none",
              runtime: "npx",
              repository: `https://github.com/${owner}/${repo}`,
              homepage: `https://github.com/${owner}/${repo}`,
              tags: ["github", "stdio"],
              requiredEnv: [],
              server,
            },
          ];
        }
      }
      const cleanUrl = normalizeQuickUrl(s);
      if (!cleanUrl) return [];
      const transport = /\/sse\/?$/i.test(parsedUrl.pathname) ? "sse" : "http";
      const hostSeg = parsedUrl.hostname.replace(/^(?:mcp|api|connect|www)\./i, "").split(".")[0] ?? "remote-mcp";
      const finalName = slugifyMcpName(hostSeg);
      const server: LibraryMcp = { transport, url: cleanUrl, bearerTokenEnv: null };
      return [
        {
          id: `quick:url:${finalName}`,
          name: finalName,
          title: finalName,
          description: cleanUrl,
          source: "custom",
          official: false,
          authKind: "none",
          runtime: "remote",
          homepage: parsedUrl.origin,
          tags: [transport],
          requiredEnv: [],
          server,
        },
      ];
    } catch {
      return [];
    }
  }

  // 4. Stdio command (`npx -y @org/pkg`, `uvx pkg`, `bunx ...`, `pnpm dlx ...`, `docker ...`, `node ...`, `python ...`)
  if (/^(?:npx|uvx|bunx|pnpm\s+dlx|node|python3?|docker|deno)\s+\S+/i.test(s)) {
    const tokens = splitShellArgs(s);
    const cmd = tokens[0];
    if (!cmd || tokens.length < 2) return [];
    const args = tokens.slice(1);
    const pkgToken = args.find((arg) => !arg.startsWith("-") && arg !== "dlx" && arg !== "run") ?? cmd;
    const finalName = slugifyMcpName(pkgToken);
    const server: LibraryMcp = { transport: "stdio", command: cmd, args, env: [] };
    return [
      {
        id: `quick:cmd:${finalName}`,
        name: finalName,
        title: finalName,
        description: s,
        source: "custom",
        official: false,
        authKind: "none",
        runtime: inferQuickRuntime(server),
        tags: ["stdio"],
        requiredEnv: [],
        server,
      },
    ];
  }

  // 5. Bare npm scoped or MCP package name (`@org/pkg`, `chrome-devtools-mcp`, `mcp-server-*`)
  if (
    !/\s/.test(s) &&
    !GENERIC_NON_PACKAGE_QUERIES.has(s.toLowerCase()) &&
    (SCOPED_NPM_RE.test(s) || UNSCOPED_MCP_NPM_RE.test(s))
  ) {
    const pkgBase = stripPackageVersionTag(s);
    const finalName = slugifyMcpName(pkgBase);
    const server: LibraryMcp = { transport: "stdio", command: "npx", args: ["-y", s], env: [] };
    return [
      {
        id: `quick:npm:${pkgBase}`,
        name: finalName,
        title: pkgBase,
        description: `npx -y ${s}`,
        source: "custom",
        official: false,
        authKind: "none",
        runtime: "npx",
        packageName: pkgBase,
        homepage: `https://www.npmjs.com/package/${pkgBase}`,
        tags: ["npm", "stdio"],
        requiredEnv: [],
        server,
      },
    ];
  }

  // 6. GitHub `owner/repo` shorthand (e.g. `microsoft/playwright-mcp`)
  if (!/\s/.test(s)) {
    const ghMatch = GITHUB_SHORTHAND_RE.exec(s);
    if (ghMatch?.[1] && ghMatch[2]) {
      const owner = ghMatch[1];
      const repo = ghMatch[2].replace(/\.git$/i, "");
      const finalName = slugifyMcpName(repo);
      const server: LibraryMcp = {
        transport: "stdio",
        command: "npx",
        args: ["-y", `github:${owner}/${repo}`],
        env: [],
      };
      return [
        {
          id: `quick:github:${owner}/${repo}`,
          name: finalName,
          title: `${owner}/${repo}`,
          description: `npx -y github:${owner}/${repo}`,
          source: "custom",
          official: false,
          authKind: "none",
          runtime: "npx",
          repository: `https://github.com/${owner}/${repo}`,
          homepage: `https://github.com/${owner}/${repo}`,
          tags: ["github", "stdio"],
          requiredEnv: [],
          server,
        },
      ];
    }
  }

  return [];
}

function MiniSparkline({ values }: { values: readonly number[] }) {
  if (values.length < 2) return null;
  const max = Math.max(...values);
  const min = Math.min(...values);
  if (max <= min) return null;
  const span = max - min;
  const w = 52;
  const h = 16;
  const pts = values
    .map((v, i) => {
      const x = (i / (values.length - 1)) * w;
      const y = h - 2 - ((v - min) / span) * (h - 4);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return (
    <svg className="lib-mkt-spark" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      <polyline
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={pts}
      />
    </svg>
  );
}

function SkillPreviewDialog({
  item,
  executors,
  initialTargets,
  workspaceId,
  scopeLabel,
  nativeStatus,
  onInstall,
  onOpenInstalled,
  close,
}: {
  item: MarketSkillItem;
  executors: readonly ExecutorId[];
  initialTargets: ReadonlySet<ExecutorId>;
  workspaceId: string | null;
  scopeLabel: string;
  nativeStatus?: NativeStatusSummary["full"];
  onInstall: (item: MarketSkillItem, targets: ExecutorId[], resolvedSubpath?: string | null) => Promise<boolean>;
  onOpenInstalled: () => void;
  close: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const api = useShell();
  const host = useHostStore();
  const [preview, setPreview] = useState<MarketSkillPreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [targets, setTargets] = useState<Set<ExecutorId>>(() => new Set(initialTargets));
  const [installing, setInstalling] = useState(false);

  useEffect(() => {
    if (!host.client.librarySkillsMarketPreview) {
      setLoading(false);
      return;
    }
    const ac = new AbortController();
    setLoading(true);
    setError(null);
    host.client
      .librarySkillsMarketPreview(
        {
          repo: item.repo,
          name: item.skillId ?? item.name,
          ref: item.ref,
          ...(item.subpath ? { subpath: item.subpath } : {}),
        },
        ac.signal,
      )
      .then((res) => {
        if (!ac.signal.aborted) setPreview(res);
      })
      .catch((err: unknown) => {
        if (!ac.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [host.client, item.name, item.ref, item.repo, item.skillId, item.subpath]);

  const countLabel = formatCompactCount(item.installs);
  const linkUrl = preview?.homepage ?? item.homepage ?? `https://github.com/${item.repo}`;
  const estTokens = preview?.estimatedTokens ?? item.estimatedTokens ?? null;
  const hasScripts = Boolean(preview?.hasScripts ?? item.hasScripts);

  return (
    <div className="lib-modal-shell">
      <div className="lib-modal-scroll">
        <div className="lib-mkt-detail-head">
          <div className="lib-mkt-detail-meta">
            <LibraryItemIcon
              kind="skill"
              name={item.name}
              description={item.description}
              repo={item.repo}
              homepage={item.homepage}
              domain={item.category}
              size={34}
            />
            <span className="mono dim">{item.repo}</span>
            {item.official ? <span className="orch-pill is-run">{t("library.market.official")}</span> : null}
            {countLabel ? (
              <span className="orch-pill is-muted num">{t("library.market.installsCount", { count: countLabel })}</span>
            ) : null}
            {estTokens ? (
              <span className="orch-pill is-muted num">
                {t("library.market.estimatedTokens", { tokens: formatCompactCount(estTokens) })}
              </span>
            ) : null}
            {hasScripts ? (
              <span className="orch-pill is-warn" title={t("library.market.containsScriptsHint")}>
                <Icon name="shield" cls="xs" />
                <span>{t("library.market.containsScripts")}</span>
              </span>
            ) : null}
            {item.weeklyInstalls?.length ? <MiniSparkline values={item.weeklyInstalls} /> : null}
          </div>
          {linkUrl ? (
            <button type="button" className="btn xs ghost" onClick={() => openExternalUrl(linkUrl, api.platform)}>
              <Icon name="externalLink" cls="xs" />
              <span>GitHub</span>
            </button>
          ) : null}
        </div>

        <p className="lib-mkt-detail-desc">
          {locale === "zh-CN" && item.descriptionZh ? item.descriptionZh : preview?.description || item.description}
        </p>

        {!item.installedEntryId ? (
          <div className="lib-skill-target-picker">
            <span className="dim">
              {scopeLabel} · {targets.size ? t("library.market.enableFor") : t("library.market.unassigned")}
            </span>
            <TargetSelection
              workspaceId={workspaceId}
              executors={executors}
              nativeStatus={nativeStatus}
              label={t("library.market.enableFor")}
              selected={[...targets]}
              onChange={(ids) => setTargets(new Set(ids))}
              resource={{ kind: "skill" }}
            />
          </div>
        ) : null}

        {preview?.files.length ? (
          <div className="lib-effective-chips">
            <span className="dim">{t("library.skill.files")}:</span>
            {preview.files.slice(0, 12).map((f) => (
              <span key={f} className="orch-chip mono">
                {f}
              </span>
            ))}
            {preview.files.length > 12 ? <span className="orch-chip num">+{preview.files.length - 12}</span> : null}
          </div>
        ) : null}

        {loading ? (
          <SurfacePending variant="lines" labelKey="file.loading" />
        ) : error ? (
          <div className="notice">{error}</div>
        ) : preview ? (
          <div className="lib-mkt-md-box">
            <SkillMarkdownDocument text={preview.markdown} />
          </div>
        ) : null}
      </div>

      <div className="dlg-f">
        <span className="sp" />
        <button type="button" className="btn" onClick={close}>
          {t("common.close")}
        </button>
        {item.installedEntryId ? (
          <button
            type="button"
            className="btn primary"
            onClick={() => {
              close();
              onOpenInstalled();
            }}
          >
            <Icon name="check" cls="xs" />
            <span>{t("library.market.manageInstalled")}</span>
          </button>
        ) : (
          <button
            type="button"
            className="btn primary"
            disabled={installing}
            onClick={async () => {
              setInstalling(true);
              try {
                const ok = await onInstall(item, [...targets], preview?.subpath);
                if (ok) close();
              } finally {
                setInstalling(false);
              }
            }}
          >
            {installing ? <span className="spin" /> : <Icon name="download" cls="xs" />}
            <span>{t("library.market.install")}</span>
          </button>
        )}
      </div>
    </div>
  );
}

function PluginPreviewDialog({
  item,
  executors,
  initialTargets,
  workspaceId,
  scopeLabel,
  nativeStatus,
  onInstall,
  onOpenInstalled,
  close,
}: {
  item: MarketPluginItem;
  executors: readonly ExecutorId[];
  initialTargets: ReadonlySet<ExecutorId>;
  workspaceId: string | null;
  scopeLabel: string;
  nativeStatus?: NativeStatusSummary["full"];
  onInstall: (item: MarketPluginItem, targets: ExecutorId[]) => Promise<boolean>;
  onOpenInstalled: () => void;
  close: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const api = useShell();
  const [targets, setTargets] = useState<Set<ExecutorId>>(() => new Set(initialTargets));
  const [installing, setInstalling] = useState(false);

  const ghOwner = extractGitHubOwner(item.source);
  const linkUrl =
    item.homepage ??
    (/^https?:\/\//i.test(item.source)
      ? item.source
      : ghOwner
        ? `https://github.com/${item.source.replace(/^github:/i, "")}`
        : null);

  return (
    <div className="lib-modal-shell">
      <div className="lib-modal-scroll">
        <div className="lib-mkt-detail-head">
          <div className="lib-mkt-detail-meta">
            <LibraryItemIcon
              kind="plugin"
              name={item.name}
              title={item.title}
              description={item.description}
              repo={item.source}
              homepage={item.homepage}
              tags={item.tags}
              size={36}
            />
            <span className="orch-pill is-muted">{item.format}</span>
            <span className="mono dim ell">{item.source}</span>
          </div>
          {linkUrl ? (
            <button type="button" className="btn xs ghost" onClick={() => openExternalUrl(linkUrl, api.platform)}>
              <Icon name="externalLink" cls="xs" />
              <span>{ghOwner ? "GitHub" : t("library.market.docsLink")}</span>
            </button>
          ) : null}
        </div>

        <p className="lib-mkt-detail-desc">
          {locale === "zh-CN" && item.descriptionZh ? item.descriptionZh : item.description}
        </p>

        {item.tags.length > 0 ? (
          <div className="lib-effective-chips">
            {item.tags.map((tag) => (
              <span key={tag} className="orch-chip">
                {tag}
              </span>
            ))}
          </div>
        ) : null}

        <div className="notice">
          <Icon name="shield" cls="xs" />
          <span>{t("library.plugins.hookNote")}</span>
        </div>

        {!item.installed && executors.length > 0 ? (
          <div className="lib-skill-target-picker">
            <span className="dim">{targets.size ? scopeLabel : t("library.market.pluginScope")}</span>
            <TargetSelection
              workspaceId={workspaceId}
              executors={executors}
              nativeStatus={nativeStatus}
              label={t("library.market.enableFor")}
              selected={[...targets]}
              onChange={(ids) => setTargets(new Set(ids))}
            />
          </div>
        ) : null}
      </div>

      <div className="dlg-f">
        <span className="sp" />
        <button type="button" className="btn" onClick={close}>
          {t("common.close")}
        </button>
        {item.installed ? (
          <button
            type="button"
            className="btn primary"
            onClick={() => {
              close();
              onOpenInstalled();
            }}
          >
            <Icon name="check" cls="xs" />
            <span>{t("library.market.manageInstalled")}</span>
          </button>
        ) : (
          <button
            type="button"
            className="btn primary"
            disabled={installing || targets.size === 0 || workspaceId !== null}
            onClick={async () => {
              setInstalling(true);
              try {
                const ok = await onInstall(item, [...targets]);
                if (ok) close();
              } finally {
                setInstalling(false);
              }
            }}
          >
            {installing ? <span className="spin" /> : <Icon name="download" cls="xs" />}
            <span>{t("library.plugins.import")}</span>
          </button>
        )}
      </div>
    </div>
  );
}

type EnvFieldMode = "vault_new" | "vault_existing" | "env_var";

function McpSetupDialog({
  item,
  executors,
  initialTargets,
  workspaceId,
  scopeLabel,
  nativeStatus,
  composioConnected = false,
  composioAppConnected = false,
  onInstall,
  onOpenInstalled,
  onOpenConnectors,
  close,
}: {
  item: MarketMcpItem;
  executors: readonly ExecutorId[];
  initialTargets: ReadonlySet<ExecutorId>;
  workspaceId: string | null;
  scopeLabel: string;
  nativeStatus?: NativeStatusSummary["full"];
  composioConnected?: boolean | undefined;
  composioAppConnected?: boolean | undefined;
  onInstall: (item: MarketMcpItem, server: LibraryMcp, targets: ExecutorId[]) => Promise<string | null>;
  onOpenInstalled: (id: string | null) => void;
  onOpenConnectors?: (() => void) | undefined;
  close: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const api = useShell();
  const host = useHostStore();
  const vaultCredentials = useHostTree((s) => s.vaultCredentials ?? []);
  const oauthSeq = useHostTree((s) => s.mcpOAuthSeq ?? 0);
  const oauthEvent = useHostTree((s) => s.mcpOAuthEvent);

  const [targets, setTargets] = useState<Set<ExecutorId>>(() => new Set(initialTargets));
  const [installing, setInstalling] = useState(false);
  const [installedEntryId, setInstalledEntryId] = useState<string | null>(item.installedEntryId ?? null);
  const [connectMode, setConnectMode] = useState<"direct" | "composio">("direct");
  const [oauthStep, setOauthStep] = useState<"setup" | "sign_in" | "waiting" | "connected">("setup");
  const [oauthUrl, setOauthUrl] = useState<string | null>(null);
  const [oauthInfo, setOauthInfo] = useState<{ label?: string | null; toolCount?: number | null } | null>(null);
  const [oauthBusy, setOauthBusy] = useState(false);
  const [oauthError, setOauthError] = useState<string | null>(null);
  const startSeqRef = useRef(oauthSeq);

  const mcpVaultCreds = useMemo<readonly HostCredential[]>(
    () => vaultCredentials.filter((c) => c.kind === "mcp_secret" || c.kind === "api_key"),
    [vaultCredentials],
  );

  const envSpecs = useMemo<
    readonly {
      name: string;
      label?: string | undefined;
      description?: string | undefined;
      required?: boolean | undefined;
      secret?: boolean | undefined;
      docsUrl?: string | null | undefined;
      placeholder?: string | null | undefined;
    }[]
  >(() => {
    if (item.envSpecs?.length) return item.envSpecs;
    return item.requiredEnv.map((name) => ({ name, required: true, secret: /KEY|TOKEN|SECRET|PASS/i.test(name) }));
  }, [item.envSpecs, item.requiredEnv]);

  const canSaveToVault = Boolean(host.client.vault?.create);
  const [fieldModes, setFieldModes] = useState<Record<string, EnvFieldMode>>(() => {
    const init: Record<string, EnvFieldMode> = {};
    for (const ev of envSpecs) {
      init[ev.name] = ev.secret !== false && canSaveToVault ? "vault_new" : "env_var";
    }
    return init;
  });
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({});
  const [selectedCredIds, setSelectedCredIds] = useState<Record<string, string>>({});
  const [envVarNames, setEnvVarNames] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const ev of envSpecs) init[ev.name] = ev.name;
    return init;
  });

  // Live SSE completion for OAuth MCP sign-in inside the setup wizard
  useEffect(() => {
    if (oauthStep !== "waiting" || !installedEntryId) return;
    if (oauthSeq <= startSeqRef.current || !oauthEvent) return;
    if (oauthEvent.entryId !== installedEntryId && oauthEvent.name.toLowerCase() !== item.name.toLowerCase()) return;
    if (oauthEvent.status === "error") {
      setOauthError(oauthEvent.error || t("library.connectors.oauthFailed"));
      return;
    }
    if (oauthEvent.status === "connected") {
      setOauthInfo({
        label: oauthEvent.accountEmail || oauthEvent.accountLabel || item.title || item.name,
        toolCount: oauthEvent.toolCount ?? null,
      });
      setOauthStep("connected");
      setOauthError(null);
    }
  }, [installedEntryId, item.name, item.title, oauthEvent, oauthSeq, oauthStep, t]);

  const buildConfiguredServer = async (): Promise<LibraryMcp> => {
    const srv = item.server;
    const resolved = new Map<string, { credentialId?: string; envVar?: string }>();
    for (const ev of envSpecs) {
      const mode = fieldModes[ev.name] ?? "env_var";
      if (mode === "vault_new") {
        const rawSecret = (secretInputs[ev.name] ?? "").trim();
        if (rawSecret && host.client.vault?.create) {
          const created = await host.client.vault.create({
            label: `${item.title || item.name} (${ev.name})`,
            kind: "mcp_secret",
            provider: item.name,
            secrets: { apiKey: rawSecret },
          });
          resolved.set(ev.name, { credentialId: created.id });
          continue;
        }
        resolved.set(ev.name, { envVar: ev.name });
      } else if (mode === "vault_existing") {
        const cid = selectedCredIds[ev.name]?.trim();
        if (cid) {
          resolved.set(ev.name, { credentialId: cid });
          continue;
        }
        resolved.set(ev.name, { envVar: ev.name });
      } else {
        const raw = (envVarNames[ev.name] ?? ev.name).trim();
        if (raw.startsWith("vault:")) {
          resolved.set(ev.name, { credentialId: raw.slice("vault:".length) });
        } else {
          resolved.set(ev.name, { envVar: raw || ev.name });
        }
      }
    }

    if (srv.transport === "stdio") {
      if (envSpecs.length === 0) return srv;
      const env = envSpecs.map((ev) => {
        const r = resolved.get(ev.name);
        if (r?.credentialId) {
          return { name: ev.name, variable: ev.name, credentialId: r.credentialId };
        }
        return { name: ev.name, variable: r?.envVar || ev.name };
      });
      return { ...srv, env };
    }
    if (envSpecs.length > 0 && srv.bearerTokenEnv) {
      const r = resolved.get(srv.bearerTokenEnv);
      if (r?.credentialId) {
        return { ...srv, bearerTokenEnv: null, bearerCredentialId: r.credentialId };
      }
      return { ...srv, bearerTokenEnv: r?.envVar || srv.bearerTokenEnv };
    }
    return srv;
  };

  const startOAuthForInstalled = useCallback(
    async (entryId: string) => {
      if (!host.client.libraryMcpOAuthStart) return;
      setOauthBusy(true);
      setOauthError(null);
      startSeqRef.current = oauthSeq;
      try {
        const flow = await host.client.libraryMcpOAuthStart(entryId);
        setOauthUrl(flow.authUrl);
        setOauthStep("waiting");
        openExternalUrl(flow.authUrl, api.platform);
      } catch (err) {
        setOauthError(err instanceof Error ? err.message : String(err));
        setOauthStep("sign_in");
      } finally {
        setOauthBusy(false);
      }
    },
    [api.platform, host.client, oauthSeq],
  );

  const linkUrl = item.repository ?? item.homepage;
  const hasComposioChoice = Boolean(item.composioToolkit && onOpenConnectors && !installedEntryId);
  const isComposioMode = hasComposioChoice && connectMode === "composio";
  const sourceBadgeKey = mcpSourceLabelKey(item.source);

  if (oauthStep === "sign_in" || oauthStep === "waiting" || oauthStep === "connected") {
    return (
      <div className="lib-modal-shell">
        <div className="lib-modal-scroll">
          {oauthStep === "connected" ? (
            <WizardDone
              icon="check"
              title={t("library.market.oauthConnectedTitle", { name: item.title || item.name })}
              sub={
                oauthInfo?.toolCount != null
                  ? t("library.market.oauthConnectedTools", {
                      account: oauthInfo.label || item.title || item.name,
                      count: oauthInfo.toolCount,
                    })
                  : t("library.market.oauthConnectedSub", {
                      account: oauthInfo?.label || item.title || item.name,
                    })
              }
              actions={
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => {
                    close();
                    onOpenInstalled(installedEntryId);
                  }}
                >
                  <span>{t("library.market.manageInstalled")}</span>
                </button>
              }
            />
          ) : (
            <WizardDone
              icon={oauthStep === "waiting" ? "externalLink" : "shield"}
              title={
                oauthStep === "waiting"
                  ? oauthBusy && !oauthUrl
                    ? t("library.connectors.openingBrowser")
                    : t("library.connectors.waitingTitle")
                  : t("library.market.oauthStepTitle", { name: item.title || item.name })
              }
              sub={oauthStep === "waiting" ? t("library.connectors.waitingDesc") : t("library.market.oauthStepSub")}
              detail={oauthError ? <div className="notice err">{oauthError}</div> : null}
              actions={
                <>
                  {oauthStep === "sign_in" && installedEntryId ? (
                    <button
                      type="button"
                      className="btn primary"
                      disabled={oauthBusy}
                      onClick={() => void startOAuthForInstalled(installedEntryId)}
                    >
                      {oauthBusy ? <span className="spin" /> : <Icon name="externalLink" cls="xs" />}
                      <span>{t("library.market.signInOAuth")}</span>
                    </button>
                  ) : null}
                  {oauthStep === "waiting" && oauthUrl ? (
                    <>
                      <button
                        type="button"
                        className="btn primary"
                        onClick={() => openExternalUrl(oauthUrl, api.platform)}
                      >
                        <Icon name="externalLink" cls="xs" />
                        <span>{t("library.connectors.openAgain")}</span>
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={async () => {
                          await copyClientText(oauthUrl, api.platform);
                          api.overlays.toast(t("library.connectors.linkCopied"), { kind: "ok" });
                        }}
                      >
                        <Icon name="copy" cls="xs" />
                        <span>{t("library.connectors.copyLink")}</span>
                      </button>
                    </>
                  ) : null}
                  <button type="button" className="btn ghost" onClick={close}>
                    {t("common.close")}
                  </button>
                </>
              }
            />
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="lib-modal-shell">
      <div className="lib-modal-scroll">
        <div className="lib-mkt-detail-head">
          <div className="lib-mkt-detail-meta">
            <LibraryItemIcon
              kind="mcp"
              name={item.composioToolkit ?? item.name}
              title={item.title}
              description={item.description}
              iconUrl={item.iconUrl}
              url={item.server.transport !== "stdio" ? item.server.url : undefined}
              command={item.server.transport === "stdio" ? item.server.command : undefined}
              args={item.server.transport === "stdio" ? item.server.args : undefined}
              homepage={item.homepage}
              repo={item.repository}
              tags={item.tags}
              size={34}
            />
            <span className="orch-pill is-muted">{item.server.transport.toUpperCase()}</span>
            {sourceBadgeKey ? <span className="lib-mkt-source-pill">{t(sourceBadgeKey)}</span> : null}
            {item.stars != null && item.stars > 0 ? (
              <span className="lib-mkt-stars num">★ {formatCompactCount(item.stars)}</span>
            ) : null}
            {item.official ? <span className="orch-pill is-run">{t("library.market.official")}</span> : null}
            {item.authKind === "oauth" ? <span className="orch-pill is-run">OAuth</span> : null}
            {composioAppConnected ? (
              <span className="orch-pill is-ok">{t("library.market.viaComposioBadge")}</span>
            ) : null}
            {item.version ? <span className="dim mono">v{item.version}</span> : null}
          </div>
          {linkUrl ? (
            <button type="button" className="btn xs ghost" onClick={() => openExternalUrl(linkUrl, api.platform)}>
              <Icon name="externalLink" cls="xs" />
              <span>{item.repository ? "GitHub" : t("library.market.docsLink")}</span>
            </button>
          ) : null}
        </div>

        <p className="lib-mkt-detail-desc">
          {locale === "zh-CN" && item.descriptionZh ? item.descriptionZh : item.description}
        </p>

        {hasComposioChoice ? (
          <div className="lib-mkt-connect-modes">
            <strong className="dsec">{t("library.market.connectModeHeading")}</strong>
            <WizardOptionGroup mode="radio" layout="stack" label={t("library.market.connectModeHeading")}>
              <WizardOptionCard
                mode="radio"
                icon="server"
                title={t("library.market.connectModeDirectTitle")}
                description={t("library.market.connectModeDirectDesc")}
                selected={connectMode === "direct"}
                onSelect={() => setConnectMode("direct")}
              />
              <WizardOptionCard
                mode="radio"
                icon="link"
                title={t("library.market.connectModeComposioTitle")}
                description={t(
                  composioAppConnected
                    ? "library.market.connectModeComposioActiveDesc"
                    : "library.market.connectModeComposioDesc",
                )}
                badge={
                  composioAppConnected ? t("library.market.viaComposioBadge") : t("library.connectors.zeroKeyBadge")
                }
                selected={connectMode === "composio"}
                onSelect={() => setConnectMode("composio")}
              />
            </WizardOptionGroup>
          </div>
        ) : null}

        {isComposioMode ? (
          <div className="lib-mkt-composio-tip">
            <ServiceBrandIcon name="composio" size={28} />
            <div className="lib-mkt-composio-tip-copy">
              <strong>
                {composioAppConnected
                  ? t("library.market.viaComposioBadge")
                  : composioConnected
                    ? t("library.market.connectModeComposioTitle")
                    : t("library.connectors.gatewayBadge")}
              </strong>
              <span>
                {t(
                  composioAppConnected
                    ? "library.market.connectModeComposioActiveDesc"
                    : "library.market.gatewayBannerSub",
                )}
              </span>
            </div>
          </div>
        ) : (
          <>
            {item.authKind === "oauth" && !installedEntryId ? (
              <div className="notice lib-mkt-oauth-hint">
                <Icon name="shield" cls="xs" />
                <span>{t("library.market.oauthReviewHint")}</span>
              </div>
            ) : null}

            {item.runtimeAvailable === false && item.runtime && item.runtime !== "remote" ? (
              <div className="notice">
                <Icon name="info" cls="xs" />
                <span>{t("library.market.missingRuntime", { runtime: item.runtime })}</span>
              </div>
            ) : null}

            <div className="lib-endpoint-row">
              <span className="dim">
                {item.server.transport === "stdio"
                  ? t("library.market.commandLabel")
                  : t("library.market.endpointLabel")}
                :
              </span>
              <code className="mono ell">
                {item.server.transport === "stdio"
                  ? `${item.server.command} ${item.server.args.join(" ")}`
                  : item.server.url}
              </code>
            </div>

            {item.sampleTools?.length ? (
              <div className="lib-effective-chips">
                <span className="dim">{t("library.market.sampleTools")}:</span>
                {item.sampleTools.slice(0, 6).map((tool) => (
                  <span key={tool} className="orch-chip mono">
                    {tool}
                  </span>
                ))}
              </div>
            ) : null}

            {!installedEntryId ? (
              <div className="lib-skill-target-picker">
                <span className="dim">
                  {scopeLabel} · {targets.size ? t("library.market.enableFor") : t("library.market.unassigned")}
                </span>
                <TargetSelection
                  workspaceId={workspaceId}
                  executors={executors}
                  nativeStatus={nativeStatus}
                  label={t("library.market.enableFor")}
                  selected={[...targets]}
                  onChange={(ids) => setTargets(new Set(ids))}
                  resource={{ kind: "mcp", server: item.server }}
                />
              </div>
            ) : null}

            {envSpecs.length > 0 && !installedEntryId ? (
              <div className="lib-mkt-env-box">
                <strong className="dsec">{t("library.market.envVarsTitle")}</strong>
                <p className="dim">{t("library.market.envVarsVaultHint")}</p>
                <div className="lib-sync-stack">
                  {envSpecs.map((ev) => {
                    const mode = fieldModes[ev.name] ?? "env_var";
                    return (
                      <div key={ev.name} className="lib-mkt-env-field">
                        <div className="lib-mkt-env-head">
                          <span className="lbl">
                            {ev.label || ev.name}
                            {ev.required ? " *" : ""}
                          </span>
                          <div className="acts">
                            <div className="lib-seg">
                              {canSaveToVault ? (
                                <button
                                  type="button"
                                  aria-pressed={mode === "vault_new"}
                                  className={`lib-seg-btn${mode === "vault_new" ? " is-active" : ""}`}
                                  onClick={() => setFieldModes((prev) => ({ ...prev, [ev.name]: "vault_new" }))}
                                >
                                  {t("library.market.envModePaste")}
                                </button>
                              ) : null}
                              {mcpVaultCreds.length > 0 ? (
                                <button
                                  type="button"
                                  aria-pressed={mode === "vault_existing"}
                                  className={`lib-seg-btn${mode === "vault_existing" ? " is-active" : ""}`}
                                  onClick={() => setFieldModes((prev) => ({ ...prev, [ev.name]: "vault_existing" }))}
                                >
                                  {t("library.market.envModeVault")}
                                </button>
                              ) : null}
                              <button
                                type="button"
                                aria-pressed={mode === "env_var"}
                                className={`lib-seg-btn${mode === "env_var" ? " is-active" : ""}`}
                                onClick={() => setFieldModes((prev) => ({ ...prev, [ev.name]: "env_var" }))}
                              >
                                {t("library.market.envModeEnvVar")}
                              </button>
                            </div>
                            {ev.docsUrl ? (
                              <button
                                type="button"
                                className="btn xs ghost"
                                onClick={() => {
                                  if (ev.docsUrl) openExternalUrl(ev.docsUrl, api.platform);
                                }}
                              >
                                <Icon name="externalLink" cls="xs" />
                                <span>{t("library.market.getKey")}</span>
                              </button>
                            ) : null}
                          </div>
                        </div>

                        {mode === "vault_new" ? (
                          <input
                            type={ev.secret !== false ? "password" : "text"}
                            autoComplete="off"
                            className="input mono"
                            aria-label={ev.label || ev.name}
                            value={secretInputs[ev.name] ?? ""}
                            placeholder={ev.placeholder || t("library.market.pasteSecretPlaceholder")}
                            onChange={(e) => setSecretInputs((prev) => ({ ...prev, [ev.name]: e.target.value }))}
                          />
                        ) : mode === "vault_existing" ? (
                          mcpVaultCreds.length <= 6 ? (
                            <fieldset className="lib-pill-checks" aria-label={t("library.market.selectVaultKey")}>
                              {mcpVaultCreds.map((c) => {
                                const picked = (selectedCredIds[ev.name] ?? "") === c.id;
                                return (
                                  <button
                                    key={c.id}
                                    type="button"
                                    aria-pressed={picked}
                                    className={`lib-mini-pill${picked ? " is-on" : ""}`}
                                    onClick={() =>
                                      setSelectedCredIds((prev) => ({ ...prev, [ev.name]: picked ? "" : c.id }))
                                    }
                                  >
                                    <Icon name="lock" cls="xs" />
                                    <span>{c.label}</span>
                                  </button>
                                );
                              })}
                            </fieldset>
                          ) : (
                            <select
                              className="input"
                              aria-label={t("library.market.selectVaultKey")}
                              value={selectedCredIds[ev.name] ?? ""}
                              onChange={(e) => setSelectedCredIds((prev) => ({ ...prev, [ev.name]: e.target.value }))}
                            >
                              <option value="">{t("library.market.selectVaultKey")}</option>
                              {mcpVaultCreds.map((c) => (
                                <option key={c.id} value={c.id}>
                                  {c.label}
                                </option>
                              ))}
                            </select>
                          )
                        ) : (
                          <input
                            className="input mono"
                            aria-label={ev.label || ev.name}
                            value={envVarNames[ev.name] ?? ev.name}
                            placeholder={ev.name}
                            onChange={(e) => setEnvVarNames((prev) => ({ ...prev, [ev.name]: e.target.value }))}
                          />
                        )}
                        {ev.description ? <span className="help">{ev.description}</span> : null}
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </>
        )}
      </div>

      <div className="dlg-f">
        <span className="sp" />
        <button type="button" className="btn" onClick={close}>
          {t("common.close")}
        </button>
        {isComposioMode ? (
          <button
            type="button"
            className="btn primary"
            onClick={() => {
              close();
              onOpenConnectors?.();
            }}
          >
            <Icon name="link" cls="xs" />
            <span>
              {composioAppConnected
                ? t("library.market.gatewayOpenConnectors")
                : t("library.market.connectViaComposioCta")}
            </span>
          </button>
        ) : installedEntryId ? (
          <>
            {item.authKind === "oauth" && host.client.libraryMcpOAuthStart ? (
              <button
                type="button"
                className="btn"
                disabled={oauthBusy}
                onClick={() => void startOAuthForInstalled(installedEntryId)}
              >
                <Icon name="externalLink" cls="xs" />
                <span>{t("library.market.signInOAuth")}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="btn primary"
              onClick={() => {
                close();
                onOpenInstalled(installedEntryId);
              }}
            >
              <Icon name="check" cls="xs" />
              <span>{t("library.market.manageInstalled")}</span>
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn primary"
            disabled={installing}
            onClick={async () => {
              setInstalling(true);
              try {
                const srv = await buildConfiguredServer();
                const entryId = await onInstall(item, srv, [...targets]);
                if (entryId) {
                  setInstalledEntryId(entryId);
                  if (item.authKind === "oauth" && host.client.libraryMcpOAuthStart) {
                    await startOAuthForInstalled(entryId);
                  } else {
                    close();
                  }
                }
              } catch (err) {
                api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
              } finally {
                setInstalling(false);
              }
            }}
          >
            {installing ? (
              <span className="spin" />
            ) : (
              <Icon name={item.authKind === "oauth" && envSpecs.length === 0 ? "externalLink" : "plus"} cls="xs" />
            )}
            <span>
              {item.authKind === "oauth" && envSpecs.length === 0
                ? t("library.market.installAndSignIn")
                : t("library.market.install")}
            </span>
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Unified Capability Marketplace inside Library:
 * - Skills (default): live `skills.sh` leaderboards + categories + GitHub SKILL.md preview & token/script inspection
 * - MCP: Official MCP Registry (cursor pagination) + curated first-party servers + Vault secret & OAuth wizard
 * - Plugins: Claude Code / Codex / Pi plugin marketplace + source probe
 */
type MarketProps = { nativeStatus: NativeStatusSummary | null; onAfterInstall: () => void };
type DiscoveryKind = "skills" | "mcp";
type Discovery = { kind: DiscoveryKind; query: string; setQuery: (query: string) => void; openMarket: () => void };
type MarketViewProps = MarketProps & { embedded?: Discovery; searchRequest?: string | null };

export function CategoryDiscovery({
  kind,
  onOpenMarket,
  ...props
}: MarketProps & { kind: DiscoveryKind; onOpenMarket: (kind: DiscoveryKind, query: string) => void }) {
  const t = useT();
  const visible = usePanelVisible();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const id = useId();
  const { client } = useHostStore();
  if (kind === "skills" ? !client.librarySkillsMarket : !client.libraryMcpMarketPage && !client.libraryMcpMarket)
    return null;

  const openMarket = () => onOpenMarket(kind, open ? query.trim() : "");
  return (
    <section className="lib-found-section lib-discovery" aria-label={t("library.market.discover")}>
      <div className="lib-subhead">
        <h2>
          <button
            type="button"
            className="lib-group-toggle"
            aria-expanded={open}
            aria-controls={id}
            onClick={() => setOpen(!open)}
          >
            <span className={open ? "lib-chev is-open" : "lib-chev"} aria-hidden="true">
              <Icon name="chev" cls="xs" />
            </span>
            {t("library.market.discover")}
          </button>
        </h2>
        <button type="button" className="btn sm lib-soft-btn" onClick={openMarket}>
          <Icon name="globe" cls="xs" />
          {t("library.market.open")}
          <Icon name="arrowR" cls="xs" />
        </button>
      </div>
      <div id={id} hidden={!open}>
        {open && visible ? <MarketView {...props} embedded={{ kind, query, setQuery, openMarket }} /> : null}
      </div>
    </section>
  );
}

export function MarketView(props: MarketViewProps) {
  const filter = useUi((s) => s.filter["library:agentFilter"] || "");
  const scope = useLibraryScope();
  const requestedKind = useUi((s) => s.filter["library:marketKind"]);
  const kind =
    props.embedded?.kind ?? (requestedKind === "plugins" || requestedKind === "mcp" ? requestedKind : "skills");
  return (
    <MarketContent
      key={JSON.stringify([scope.scopeWorkspaceId, filter, kind])}
      {...props}
      kind={kind}
      scope={scope}
      filter={filter}
    />
  );
}

function MarketContent({
  nativeStatus,
  onAfterInstall,
  embedded,
  searchRequest,
  kind,
  scope,
  filter,
}: MarketViewProps & {
  kind: MarketKind;
  scope: ReturnType<typeof useLibraryScope>;
  filter: string;
}) {
  const t = useT();
  const locale = useLocale();
  const api = useShell();
  const host = useHostStore();
  const overlays = useOverlays();
  const visible = usePanelVisible();
  const workspaceId = scope.scopeWorkspaceId;
  const scopeLabel = scope.isGlobal ? t("library.scope.global") : (scope.workspace?.name ?? t("lib.selectWorkspace"));
  const mutation = useLibraryMutation(workspaceId);
  const installedLibrary = useLibraryEntries(workspaceId);
  const setMarketKind = (next: MarketKind) => {
    api.ui.getState().set((s) => ({ filter: { ...s.filter, "library:marketKind": next } }));
  };
  const targetCatalog = useTargetCatalog(nativeStatus?.full, workspaceId);
  const targetExecutors = useMemo(() => Array.from(targetCatalog.keys()), [targetCatalog]);
  const pluginScopeBlocked = kind === "plugins" && !scope.isGlobal;
  const [chosen, setChosen] = useState<Set<ExecutorId> | null>(null);
  const selectedTargets = useMemo(() => {
    if (chosen) return chosen;
    if (
      !filter ||
      pluginScopeBlocked ||
      targetEligibility(
        targetCatalog.get(filter),
        kind === "skills" ? { kind: "skill" } : undefined,
        workspaceId,
        nativeStatus?.full,
      )
    )
      return new Set<string>();
    return new Set([filter]);
  }, [chosen, filter, pluginScopeBlocked, targetCatalog, kind, workspaceId, nativeStatus?.full]);
  const [syncToCompanions, setSyncToCompanions] = useState(false);
  const reviewTargets = (ids: readonly ExecutorId[]) => {
    if (
      ids.some((id) =>
        targetEligibility(
          targetCatalog.get(id),
          kind === "skills" ? { kind: "skill" } : undefined,
          workspaceId,
          nativeStatus?.full,
        ),
      )
    ) {
      api.overlays.toast(t("library.delivery.review"), { kind: "err" });
      return false;
    }
    if (kind === "plugins" && (pluginScopeBlocked || !ids.length)) {
      api.overlays.toast(t("library.market.pluginScope"), { kind: "info" });
      return false;
    }
    return true;
  };

  const bindInstalledToCompanions = useCallback(
    async (entryIds: readonly string[]) => {
      if (!scope.isGlobal || !syncToCompanions || entryIds.length === 0) return;
      const existing = host.getState().companionDefaults?.libraryBindings ?? [];
      const next = [...existing];
      let changed = false;
      for (const entryId of entryIds) {
        if (!entryId) continue;
        const idx = next.findIndex((b) => b.entryId === entryId);
        if (idx >= 0) {
          if (next[idx]?.mode !== "enable") {
            next[idx] = { entryId, mode: "enable", pinnedRevision: null };
            changed = true;
          }
        } else {
          next.push({ entryId, mode: "enable", pinnedRevision: null });
          changed = true;
        }
      }
      if (!changed) return;
      await api.host
        .command("companion.defaults.update", { patch: { libraryBindings: next } })
        .catch((err: unknown) => api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" }));
    },
    [api.host, api.overlays, host, scope.isGlobal, syncToCompanions],
  );

  const [marketQuery, setMarketQuery] = useState("");
  const query = embedded?.query ?? marketQuery;
  const setQuery = embedded?.setQuery ?? setMarketQuery;
  const [skillTab, setSkillTab] = useState<SkillTab>("popular");
  const [skillCategory, setSkillCategory] = useState<(typeof SKILL_CATEGORIES)[number]>("all");
  const [nextSkillPage, setNextSkillPage] = useState<number | null>(null);
  const [skillItems, setSkillItems] = useState<MarketSkillItem[]>([]);
  const [loadingSkills, setLoadingSkills] = useState(kind === "skills");
  const [skillsError, setSkillsError] = useState<string | null>(null);

  const [mcpView, setMcpView] = useState<McpMarketView>("popular");
  const [mcpCategory, setMcpCategory] = useState<(typeof MCP_CATEGORIES)[number]>("all");
  const [mcpItems, setMcpItems] = useState<MarketMcpItem[]>([]);
  const [mcpNextCursor, setMcpNextCursor] = useState<string | null>(null);
  const [loadingMcp, setLoadingMcp] = useState(kind === "mcp");
  const [mcpError, setMcpError] = useState<string | null>(null);

  const composioStatusRes = useHostResource<ComposioStatus>(
    host,
    visible && kind === "mcp" && host.client.libraryComposioStatus ? "library:composioStatus" : null,
    (signal) =>
      host.client.libraryComposioStatus
        ? host.client.libraryComposioStatus({ refresh: false, signal })
        : Promise.reject(new Error("libraryComposioStatus unavailable")),
    { staleTimeMs: 30_000, tags: ["library:composioStatus", "library:native"] },
  );
  const composioStatus = kind === "mcp" ? composioStatusRes.data : null;
  const connectedComposioToolkits = useMemo(
    () => (composioStatus?.toolkits ?? []).filter((tk) => tk.status === "connected"),
    [composioStatus],
  );
  const connectedComposioSlugs = useMemo(
    () => new Set(connectedComposioToolkits.map((tk) => tk.slug.toLowerCase())),
    [connectedComposioToolkits],
  );

  const [pluginItems, setPluginItems] = useState<MarketPluginItem[]>([]);
  const [pluginFormatFilter, setPluginFormatFilter] = useState<string>("all");
  const [loadingPlugins, setLoadingPlugins] = useState(false);
  const [pluginsError, setPluginsError] = useState<string | null>(null);
  const [pluginSourceInput, setPluginSourceInput] = useState("");
  const [probingPlugin, setProbingPlugin] = useState(false);
  const [pluginProbe, setPluginProbe] = useState<LibraryPluginProbeResult | null>(null);
  const [selectedPluginNames, setSelectedPluginNames] = useState<Set<string>>(() => new Set());

  const [installingId, setInstallingId] = useState<string | null>(null);
  const gitCloneProgress = useHostTree((s) => s.gitCloneProgress);
  const [activeCloneOp, setActiveCloneOp] = useState<{
    id: string;
    label: string;
    kind: "skills" | "plugins";
    startedAt: number;
  } | null>(null);
  const [cancellingCloneOp, setCancellingCloneOp] = useState(false);
  const activeCloneAbortRef = useRef<AbortController | null>(null);

  useEffect(() => () => activeCloneAbortRef.current?.abort(), []);

  const isLocalSourcePath = (src: string) =>
    src.startsWith("/") ||
    src.startsWith("./") ||
    src.startsWith("../") ||
    src.startsWith("~") ||
    /^[A-Za-z]:\\/.test(src);

  const cancelActiveCloneOp = () => {
    if (!activeCloneOp || cancellingCloneOp) return;
    setCancellingCloneOp(true);
    activeCloneAbortRef.current?.abort();
    void host.client.cancelGitClone?.({ operationId: activeCloneOp.id }).catch(() => {});
  };

  // Custom Git / GitHub / Local folder probe panel for Skills
  const [showSourceBar, setShowSourceBar] = useState(false);
  const [sourceInput, setSourceInput] = useState("");
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<SkillSourceProbeResult | null>(null);
  const [selectedSubpaths, setSelectedSubpaths] = useState<Set<string>>(() => new Set());
  const [linkLocalDir, setLinkLocalDir] = useState(false);

  const marketHeading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (searchRequest == null) return;
    setMarketQuery(searchRequest);
    setSkillItems([]);
    setMcpItems([]);
    setLoadingSkills(kind === "skills");
    setLoadingMcp(kind === "mcp");
    setSkillsError(null);
    setMcpError(null);
    setSkillTab("popular");
    setSkillCategory("all");
    setMcpView("popular");
    setMcpCategory("all");
    setShowSourceBar(false);
    setSourceInput("");
    setProbeResult(null);
    setChosen(null);
    setSyncToCompanions(false);
    marketHeading.current?.focus({ preventScroll: true });
  }, [kind, searchRequest]);

  const installedSkillsMap = useMemo(
    () =>
      new Map(
        installedLibrary.filter((e) => e.resource.kind === "skill").map((e) => [e.resource.name.toLowerCase(), e.id]),
      ),
    [installedLibrary],
  );
  const installedMcpMap = useMemo(
    () =>
      new Map(
        installedLibrary.filter((e) => e.resource.kind === "mcp").map((e) => [e.resource.name.toLowerCase(), e.id]),
      ),
    [installedLibrary],
  );

  // Market pages can outlive an install or removal. Resolve the Host's raw ID against the current Library.
  const installedById = useMemo(
    () => new Map(installedLibrary.map((entry) => [rawLibraryId(entry.id), entry])),
    [installedLibrary],
  );
  const installedEntry = (item: MarketSkillItem | MarketMcpItem) => {
    const entry = item.installedEntryId ? installedById.get(rawLibraryId(item.installedEntryId)) : undefined;
    const isMcp = "server" in item;
    if (entry?.resource.kind === (isMcp ? "mcp" : "skill")) return entry.id;
    return (isMcp ? installedMcpMap : installedSkillsMap).get(item.name.toLowerCase()) ?? null;
  };

  // Smart paste detection across ALL 3 tabs (Skills, MCP, Plugins)
  const quickMcpList = useMemo(() => (kind === "mcp" ? parseQuickMcpInputs(query) : []), [kind, query]);
  const strictMcpPaste = kind === "mcp" && isStrictMcpPaste(query) && quickMcpList.length > 0;
  const installableQuickMcpList = useMemo(
    () => quickMcpList.filter((item) => !installedMcpMap.has(item.name.toLowerCase())),
    [installedMcpMap, quickMcpList],
  );
  const queryLooksLikeSource =
    (kind === "skills" && looksLikeRepoOrPathSource(query)) ||
    (kind === "plugins" && looksLikeRepoOrPathSource(query)) ||
    (kind === "mcp" && quickMcpList.length > 0);

  // Discover and Market share the popular first page. Keep only ordinary searches in the SDK's
  // short-lived, scope-bound memory cache. Never use pasted commands, paths or JSON as cache keys.
  const marketScope = useHostTree((state) => {
    const current = host.scopeForResource?.();
    return current && state.connection !== "unauthorized" ? cacheScopeKey(current) : null;
  });
  const marketKey = useCallback(
    (q: string) =>
      marketScope && /^[\p{L}\p{N} _.-]{0,100}$/u.test(q)
        ? `library:market:${JSON.stringify([marketScope, kind, q])}`
        : null,
    [marketScope, kind],
  );
  const readPage = useCallback(
    <T,>(key: string | null, fetch: (signal?: AbortSignal) => Promise<T>, signal?: AbortSignal) =>
      key && host.resources
        ? host.resources.read(key, fetch, { staleTimeMs: 30_000, gcTimeMs: 60_000, ...(signal ? { signal } : {}) })
        : fetch(signal),
    [host.resources],
  );

  const searchDelay = useCallback(
    (value: string, tab: string) => {
      const key = tab === "popular" && marketKey(value.trim());
      return value.trim() && !(key && host.resources?.peek(key)) ? 260 : 0;
    },
    [marketKey, host.resources],
  );

  // A retry or subsequent page belongs to the same search as the first page.
  const marketSignal = useRef<AbortSignal | undefined>(undefined);

  // Fetch Skills Market
  const loadSkills = useCallback(
    async (q: string, tab: SkillTab, page = 0) => {
      const signal = marketSignal.current;
      const fetchSkills = host.client.librarySkillsMarket?.bind(host.client);
      if (!fetchSkills) {
        setLoadingSkills(false);
        return;
      }
      setLoadingSkills(true);
      setSkillsError(null);
      try {
        const key = tab === "popular" && !page ? marketKey(q) : null;
        const res = await readPage(key, (inner) => fetchSkills(q, inner, { tab, page }), signal);
        if (signal?.aborted) return;
        setNextSkillPage(!q.trim() && res.length >= 25 ? page + 1 : null);
        setSkillItems((prev) => {
          if (!page) return res;
          const seen = new Set(prev.map((x) => x.id));
          return [...prev, ...res.filter((x) => !seen.has(x.id))];
        });
      } catch (err) {
        if (!signal?.aborted) {
          const message = err instanceof Error ? err.message : String(err);
          if (page) api.overlays.toast(message, { kind: "err" });
          else setSkillsError(message);
        }
      } finally {
        if (!signal?.aborted) setLoadingSkills(false);
      }
    },
    [api.overlays, host.client, marketKey, readPage],
  );

  useEffect(() => {
    if (!visible || kind !== "skills" || looksLikeRepoOrPathSource(query)) {
      setLoadingSkills(false);
      return;
    }
    const ac = new AbortController();
    setLoadingSkills(true);
    marketSignal.current = ac.signal;
    setNextSkillPage(null);
    const timer = setTimeout(
      () => {
        void loadSkills(query.trim(), skillTab);
      },
      searchDelay(query, skillTab),
    );
    return () => {
      clearTimeout(timer);
      ac.abort();
    };
  }, [visible, kind, loadSkills, query, skillTab, searchDelay]);

  // Fetch MCP Market (paginated via libraryMcpMarketPage with fallback)
  const loadMcp = useCallback(
    async (q: string, view: McpMarketView, cursor?: string) => {
      const signal = marketSignal.current;
      setLoadingMcp(true);
      setMcpError(null);
      try {
        const fetchMcp = host.client.libraryMcpMarketPage?.bind(host.client);
        if (fetchMcp) {
          const key = view === "popular" && !cursor ? marketKey(q) : null;
          const page = await readPage(
            key,
            (inner) => fetchMcp(q, inner, { view, ...(cursor ? { cursor } : {}) }),
            signal,
          );
          if (signal?.aborted) return;
          setMcpNextCursor(page.nextCursor);
          setMcpItems((prev) => {
            if (!cursor) return page.items;
            const seen = new Set(prev.map((x) => x.id));
            return [...prev, ...page.items.filter((x) => !seen.has(x.id))];
          });
        } else if (host.client.libraryMcpMarket) {
          const res = await host.client.libraryMcpMarket(q, signal, { view });
          if (signal?.aborted) return;
          setMcpNextCursor(null);
          setMcpItems(res);
        }
      } catch (err) {
        if (!signal?.aborted) {
          const message = err instanceof Error ? err.message : String(err);
          if (cursor) api.overlays.toast(message, { kind: "err" });
          else setMcpError(message);
        }
      } finally {
        if (!signal?.aborted) setLoadingMcp(false);
      }
    },
    [api.overlays, host.client, marketKey, readPage],
  );

  useEffect(() => {
    if (!visible || kind !== "mcp" || isStrictMcpPaste(query)) {
      setLoadingMcp(false);
      return;
    }
    const ac = new AbortController();
    marketSignal.current = ac.signal;
    setLoadingMcp(true);
    setMcpNextCursor(null);
    const timer = setTimeout(
      () => {
        void loadMcp(query.trim(), mcpView);
      },
      searchDelay(query, mcpView),
    );
    return () => {
      clearTimeout(timer);
      ac.abort();
    };
  }, [visible, kind, loadMcp, mcpView, query, searchDelay]);

  // Fetch Plugins Market
  const loadPluginsMarket = useCallback(
    async (signal?: AbortSignal) => {
      if (!host.client.libraryPluginsMarket) return;
      setLoadingPlugins(true);
      setPluginsError(null);
      try {
        const list = await host.client.libraryPluginsMarket(signal);
        if (!signal?.aborted) setPluginItems(list);
      } catch (err) {
        if (!signal?.aborted) {
          setPluginsError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!signal?.aborted) setLoadingPlugins(false);
      }
    },
    [host.client],
  );

  useEffect(() => {
    if (!visible || kind !== "plugins") {
      setLoadingPlugins(false);
      return;
    }
    const ac = new AbortController();
    void loadPluginsMarket(ac.signal);
    return () => ac.abort();
  }, [visible, kind, loadPluginsMarket]);

  const toTargetPayload = (execs: readonly ExecutorId[]) =>
    execs.length > 0 ? execs.map((executor) => ({ workspaceId, executor, mode: "enable" as const })) : undefined;

  const installSkill = async (
    item: MarketSkillItem,
    execs: ExecutorId[],
    resolvedSubpath?: string | null,
  ): Promise<boolean> => {
    if (!host.client.librarySkillsInstall || !reviewTargets(execs)) return false;
    const opId = `gitcl-${newCommandId()}`;
    const ac = new AbortController();
    activeCloneAbortRef.current = ac;
    setInstallingId(item.id);
    setCancellingCloneOp(false);
    setActiveCloneOp({ id: opId, label: item.repo, kind: "skills", startedAt: Date.now() });
    try {
      const sub = resolvedSubpath ?? item.subpath;
      const source = sub
        ? `https://github.com/${item.repo}/tree/${item.ref || "main"}/${sub}`
        : `${item.repo}@${item.ref || "main"}`;
      const targets = toTargetPayload(execs);
      const res = await host.client.librarySkillsInstall(
        {
          source,
          ...(sub ? { subpaths: [sub] } : {}),
          skillName: item.skillId ?? item.name,
          ...(targets ? { targets } : {}),
          operationId: opId,
        },
        ac.signal,
      );
      if (res.installed.length > 0) {
        void bindInstalledToCompanions(res.installed.map((i) => i.entryId));
        api.overlays.toast(t("library.market.installedToast", { name: res.installed.map((i) => i.name).join(", ") }), {
          kind: "ok",
        });
        onAfterInstall();
        return true;
      }
      api.overlays.toast(t("library.market.alreadyInstalled", { name: item.name }), { kind: "info" });
      return false;
    } catch (err) {
      if (ac.signal.aborted) {
        api.overlays.toast(t("clone.cancelledNotice"), { kind: "info" });
      } else {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
      return false;
    } finally {
      if (activeCloneAbortRef.current === ac) activeCloneAbortRef.current = null;
      setInstallingId(null);
      setActiveCloneOp(null);
      setCancellingCloneOp(false);
    }
  };

  const installMcp = async (
    item: MarketMcpItem,
    server: LibraryMcp,
    execs: ExecutorId[],
    opts?: { silent?: boolean },
  ): Promise<string | null> => {
    const parsed = LibraryResource.safeParse({ kind: "mcp", name: item.name, server });
    if (!parsed.success) {
      if (!opts?.silent) api.overlays.toast(t("library.invalid.mcp"), { kind: "err" });
      return null;
    }
    if (!opts?.silent) setInstallingId(item.id);
    try {
      const valid = execs.filter(
        (id) => !targetEligibility(targetCatalog.get(id), parsed.data, workspaceId, nativeStatus?.full),
      );
      if (valid.length !== execs.length) {
        if (!opts?.silent) {
          api.overlays.toast(t("library.delivery.review"), { kind: "info" });
          openMcpDetail(item);
        }
        return null;
      }
      const targets = toTargetPayload(valid);
      const ok = await mutation.perform({
        type: "library.add",
        commandId: newCommandId(),
        resource: parsed.data,
        ...(item.description ? { note: item.description.slice(0, 200) } : {}),
        ...(targets ? { targets } : {}),
      });
      if (ok) {
        const found = host
          .getState()
          .library.find((e) => e.resource.kind === "mcp" && e.resource.name.toLowerCase() === item.name.toLowerCase());
        if (found?.id) void bindInstalledToCompanions([found.id]);
        if (!opts?.silent) {
          api.overlays.toast(t("library.market.installedToast", { name: item.title || item.name }), { kind: "ok" });
          onAfterInstall();
        }
        return found?.id ?? item.id;
      }
      return null;
    } finally {
      if (!opts?.silent) setInstallingId(null);
    }
  };

  const installAllQuickMcp = async () => {
    const targets = [...selectedTargets];
    const pending = quickMcpList.filter((item) => !installedMcpMap.has(item.name.toLowerCase()));
    if (pending.length === 0) return;
    if (!reviewTargets(targets)) return;
    if (
      pending.some((item) =>
        targets.some((id) =>
          targetEligibility(
            targetCatalog.get(id),
            { kind: "mcp", server: item.server },
            workspaceId,
            nativeStatus?.full,
          ),
        ),
      )
    ) {
      api.overlays.toast(t("library.delivery.review"), { kind: "err" });
      return;
    }
    const names = targets.map((id) => targetCatalog.get(id)?.name ?? id);
    if (
      !(await overlays.confirm({
        title: t("library.market.batchReview"),
        body: [
          scopeLabel,
          names.length ? names.join(", ") : t("library.market.unassigned"),
          syncToCompanions ? t("companion.scope.targetAllCompanions") : "",
          ...pending.map((i) => i.name),
        ]
          .filter(Boolean)
          .join("\n"),
        ok: t("library.market.mcpInstallAll", { count: pending.length }),
      }))
    )
      return;
    setInstallingId("quick-all");
    let installedCount = 0;
    try {
      for (const item of pending) {
        const entryId = await installMcp(item, item.server, targets, { silent: true });
        if (!entryId) break;
        installedCount += 1;
      }
      if (installedCount > 0) {
        api.overlays.toast(t("library.market.mcpInstalledAll", { count: installedCount }), { kind: "ok" });
        onAfterInstall();
      } else {
        api.overlays.toast(t("library.invalid.mcp"), { kind: "err" });
      }
    } finally {
      setInstallingId(null);
    }
  };

  const runSkillProbe = async (raw: string) => {
    const src = raw.trim();
    if (!src || !host.client.librarySkillsProbe) return;
    const opId = `gitcl-${newCommandId()}`;
    const ac = new AbortController();
    activeCloneAbortRef.current = ac;
    setProbing(true);
    setCancellingCloneOp(false);
    setProbeResult(null);
    if (!isLocalSourcePath(src)) setActiveCloneOp({ id: opId, label: src, kind: "skills", startedAt: Date.now() });
    try {
      const res = await host.client.librarySkillsProbe(src, { operationId: opId, signal: ac.signal });
      setProbeResult(res);
      setSelectedSubpaths(new Set(res.candidates.filter((c) => !c.alreadyInstalledEntryId).map((c) => c.subpath)));
    } catch (err) {
      if (ac.signal.aborted) {
        api.overlays.toast(t("clone.cancelledNotice"), { kind: "info" });
      } else {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
    } finally {
      if (activeCloneAbortRef.current === ac) activeCloneAbortRef.current = null;
      setProbing(false);
      setActiveCloneOp(null);
      setCancellingCloneOp(false);
    }
  };

  const installProbedSkills = async () => {
    if (
      !host.client.librarySkillsInstall ||
      !probeResult ||
      selectedSubpaths.size === 0 ||
      !reviewTargets([...selectedTargets])
    )
      return;
    const src = (sourceInput || query).trim();
    const opId = `gitcl-${newCommandId()}`;
    const ac = new AbortController();
    activeCloneAbortRef.current = ac;
    setInstallingId("probe");
    setCancellingCloneOp(false);
    if (!isLocalSourcePath(src)) {
      setActiveCloneOp({ id: opId, label: probeResult.label || src, kind: "skills", startedAt: Date.now() });
    }
    try {
      const targets = toTargetPayload([...selectedTargets]);
      const res = await host.client.librarySkillsInstall(
        {
          source: src,
          subpaths: [...selectedSubpaths],
          replaceExisting: true,
          coexistOnConflict: true,
          ...(probeResult.sourceKind === "local_dir" && linkLocalDir ? { linkLocal: true } : {}),
          ...(targets ? { targets } : {}),
          operationId: opId,
        },
        ac.signal,
      );
      if (res.installed.length > 0) {
        void bindInstalledToCompanions(res.installed.map((i) => i.entryId));
      }
      api.overlays.toast(t("library.market.installedCount", { count: res.installed.length }), { kind: "ok" });
      setProbeResult(null);
      setSourceInput("");
      setShowSourceBar(false);
      onAfterInstall();
    } catch (err) {
      if (ac.signal.aborted) {
        api.overlays.toast(t("clone.cancelledNotice"), { kind: "info" });
      } else {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
    } finally {
      if (activeCloneAbortRef.current === ac) activeCloneAbortRef.current = null;
      setInstallingId(null);
      setActiveCloneOp(null);
      setCancellingCloneOp(false);
    }
  };

  const runPluginProbe = async (raw: string) => {
    const src = raw.trim();
    if (!src || !host.client.libraryPluginsProbe) return;
    const opId = `gitcl-${newCommandId()}`;
    const ac = new AbortController();
    activeCloneAbortRef.current = ac;
    setProbingPlugin(true);
    setCancellingCloneOp(false);
    setPluginProbe(null);
    if (!isLocalSourcePath(src)) setActiveCloneOp({ id: opId, label: src, kind: "plugins", startedAt: Date.now() });
    try {
      const res = await host.client.libraryPluginsProbe(src, { operationId: opId, signal: ac.signal });
      setPluginProbe(res);
      setSelectedPluginNames(new Set(res.candidates.filter((c) => !c.alreadyInstalled).map((c) => c.name)));
    } catch (err) {
      if (ac.signal.aborted) {
        api.overlays.toast(t("clone.cancelledNotice"), { kind: "info" });
      } else {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
    } finally {
      if (activeCloneAbortRef.current === ac) activeCloneAbortRef.current = null;
      setProbingPlugin(false);
      setActiveCloneOp(null);
      setCancellingCloneOp(false);
    }
  };

  const installPluginItem = async (item: MarketPluginItem, execs?: ExecutorId[]): Promise<boolean> => {
    if (!host.client.libraryPluginsInstall || !reviewTargets(execs ?? [...selectedTargets])) return false;
    const opId = `gitcl-${newCommandId()}`;
    const ac = new AbortController();
    activeCloneAbortRef.current = ac;
    setInstallingId(item.id);
    setCancellingCloneOp(false);
    setActiveCloneOp({ id: opId, label: item.source, kind: "plugins", startedAt: Date.now() });
    try {
      const executors = execs ?? [...selectedTargets];
      const res = await host.client.libraryPluginsInstall(
        {
          source: item.source,
          names: [item.name],
          executors,
          operationId: opId,
        },
        ac.signal,
      );
      api.overlays.toast(t("library.plugins.installed", { name: res.installed[0]?.name ?? item.name }), { kind: "ok" });
      onAfterInstall();
      void loadPluginsMarket();
      return true;
    } catch (err) {
      if (ac.signal.aborted) {
        api.overlays.toast(t("clone.cancelledNotice"), { kind: "info" });
      } else {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
      return false;
    } finally {
      if (activeCloneAbortRef.current === ac) activeCloneAbortRef.current = null;
      setInstallingId(null);
      setActiveCloneOp(null);
      setCancellingCloneOp(false);
    }
  };

  const installProbedPlugins = async () => {
    if (
      !host.client.libraryPluginsInstall ||
      !pluginProbe ||
      selectedPluginNames.size === 0 ||
      !reviewTargets([...selectedTargets])
    )
      return;
    const src = (pluginSourceInput || query).trim();
    const opId = `gitcl-${newCommandId()}`;
    const ac = new AbortController();
    activeCloneAbortRef.current = ac;
    setInstallingId("plugin-probe");
    setCancellingCloneOp(false);
    if (!isLocalSourcePath(src)) {
      setActiveCloneOp({ id: opId, label: pluginProbe.label || src, kind: "plugins", startedAt: Date.now() });
    }
    try {
      const executors = [...selectedTargets];
      const res = await host.client.libraryPluginsInstall(
        {
          source: src,
          names: [...selectedPluginNames],
          executors,
          replaceExisting: true,
          operationId: opId,
        },
        ac.signal,
      );
      api.overlays.toast(
        t("library.plugins.installed", { name: res.installed.map((p) => p.name).join(", ") || pluginProbe.label }),
        { kind: "ok" },
      );
      setPluginProbe(null);
      setPluginSourceInput("");
      setShowSourceBar(false);
      onAfterInstall();
      void loadPluginsMarket();
    } catch (err) {
      if (ac.signal.aborted) {
        api.overlays.toast(t("clone.cancelledNotice"), { kind: "info" });
      } else {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
    } finally {
      if (activeCloneAbortRef.current === ac) activeCloneAbortRef.current = null;
      setInstallingId(null);
      setActiveCloneOp(null);
      setCancellingCloneOp(false);
    }
  };

  const activeMarketCloneProgress = findGitCloneProgress(gitCloneProgress, activeCloneOp?.id);

  const jumpToSection = (sec: MarketKind | "connectors", entryId?: string | null) => {
    api.ui.getState().set((s) => ({
      filter: { ...s.filter, "library:sec": sec, ...(entryId ? { "library:revealEntry": entryId } : {}) },
    }));
  };

  const openSkillDetail = (item: MarketSkillItem) => {
    const liveInstalledId = installedEntry(item);
    overlays.dialog(
      (close) => (
        <SkillPreviewDialog
          item={{ ...item, installedEntryId: liveInstalledId }}
          workspaceId={workspaceId}
          scopeLabel={scopeLabel}
          executors={targetExecutors}
          nativeStatus={nativeStatus?.full}
          initialTargets={selectedTargets}
          onInstall={installSkill}
          onOpenInstalled={() => jumpToSection("skills", liveInstalledId)}
          close={close}
        />
      ),
      { title: item.name, cls: "wide library-editor-dialog" },
    );
  };

  const openMcpDetail = (item: MarketMcpItem) => {
    if (item.id === "featured:composio" || item.name.toLowerCase() === "composio") {
      jumpToSection("connectors");
      return;
    }
    const liveInstalledId = installedEntry(item);
    const composioAppConnected = Boolean(
      item.composioToolkit && connectedComposioSlugs.has(item.composioToolkit.toLowerCase()),
    );
    overlays.dialog(
      (close) => (
        <McpSetupDialog
          item={{ ...item, installedEntryId: liveInstalledId }}
          workspaceId={workspaceId}
          scopeLabel={scopeLabel}
          executors={targetExecutors}
          nativeStatus={nativeStatus?.full}
          initialTargets={
            new Set(
              [...selectedTargets].filter(
                (id) =>
                  !targetEligibility(
                    targetCatalog.get(id),
                    { kind: "mcp", server: item.server },
                    workspaceId,
                    nativeStatus?.full,
                  ),
              ),
            )
          }
          composioConnected={Boolean(composioStatus?.connected)}
          composioAppConnected={composioAppConnected}
          onInstall={installMcp}
          onOpenInstalled={(id) => jumpToSection("mcp", id)}
          onOpenConnectors={() => jumpToSection("connectors")}
          close={close}
        />
      ),
      { title: item.title || item.name, sub: item.name, cls: "wide library-editor-dialog" },
    );
  };

  const openPluginDetail = (item: MarketPluginItem) => {
    if (pluginScopeBlocked && !item.installed) {
      api.overlays.toast(t("library.market.pluginScope"), { kind: "info" });
      return;
    }
    const displayTitle = locale === "zh-CN" && item.titleZh ? item.titleZh : item.title;
    overlays.dialog(
      (close) => (
        <PluginPreviewDialog
          item={item}
          workspaceId={workspaceId}
          scopeLabel={scopeLabel}
          executors={targetExecutors}
          nativeStatus={nativeStatus?.full}
          initialTargets={selectedTargets}
          onInstall={installPluginItem}
          onOpenInstalled={() => jumpToSection("plugins")}
          close={close}
        />
      ),
      { title: displayTitle, sub: t("library.market.pluginPreviewTitle"), cls: "wide library-editor-dialog" },
    );
  };

  const runSmartPaste = () => {
    const trimmed = query.trim();
    if (!trimmed) return;
    if (kind === "skills") {
      setSourceInput(trimmed);
      setShowSourceBar(true);
      void runSkillProbe(trimmed);
      return;
    }
    if (kind === "plugins") {
      setPluginSourceInput(trimmed);
      setShowSourceBar(true);
      void runPluginProbe(trimmed);
      return;
    }
    if (kind === "mcp") {
      if (quickMcpList.length > 1 && !installingId) {
        void installAllQuickMcp();
      } else if (quickMcpList.length === 1 && quickMcpList[0]) {
        openMcpDetail(quickMcpList[0]);
      } else {
        api.overlays.toast(t("library.invalid.mcp"), { kind: "err" });
      }
    }
  };

  const pluginFormats = useMemo(() => {
    const formats = Array.from(new Set(pluginItems.map((p) => p.format)));
    return formats.length > 1 ? ["all", ...formats] : [];
  }, [pluginItems]);

  const visibleSkillItems = useMemo(() => {
    if (skillCategory === "all") return skillItems;
    return skillItems.filter((item) => item.category === skillCategory);
  }, [skillCategory, skillItems]);

  const visibleMcpItems = useMemo(() => {
    const base = mcpItems.filter(
      (item) => item.id !== "featured:composio" && (quickMcpList.length === 0 || item.source !== "custom"),
    );
    if (mcpCategory === "all") return base;
    return base.filter((item) => item.category === mcpCategory || item.tags.includes(mcpCategory));
  }, [mcpCategory, mcpItems, quickMcpList.length]);

  const visiblePluginItems = useMemo(() => {
    const q = queryLooksLikeSource ? "" : query.trim().toLowerCase();
    return pluginItems.filter((p) => {
      if (pluginFormatFilter !== "all" && p.format !== pluginFormatFilter) return false;
      if (!q) return true;
      return `${p.title} ${p.titleZh ?? ""} ${p.name} ${p.description} ${p.descriptionZh ?? ""} ${p.source} ${p.tags.join(" ")}`
        .toLowerCase()
        .includes(q);
    });
  }, [pluginFormatFilter, pluginItems, query, queryLooksLikeSource]);

  const renderTargetStrip = () =>
    pluginScopeBlocked ? (
      <div className="notice" role="status">
        {t("library.market.pluginScope")}{" "}
        <button type="button" className="btn xs" onClick={() => scope.setScope("global")}>
          {t("library.scope.global")}
        </button>
      </div>
    ) : (
      <div className="lib-mkt-targets">
        <LibraryScopeButton scope={scope} />
        <span className="dim">
          {selectedTargets.size
            ? t("library.market.enableFor")
            : kind === "plugins"
              ? t("library.market.pluginScope")
              : t("library.market.unassigned")}
        </span>
        {selectedTargets.size === 1 ? (
          <strong className="lib-market-selected">{targetCatalog.get([...selectedTargets][0] ?? "")?.name}</strong>
        ) : null}
        <div className="lib-mkt-target-chips">
          <TargetSelection
            workspaceId={workspaceId}
            executors={Array.from(new Set([...targetExecutors, ...selectedTargets]))}
            nativeStatus={nativeStatus?.full}
            label={t("library.market.enableFor")}
            selected={[...selectedTargets]}
            onChange={(ids) => setChosen(new Set(ids))}
            resource={kind === "skills" ? { kind: "skill" } : undefined}
          />
        </div>
        {scope.isGlobal && kind !== "plugins" ? (
          <button
            type="button"
            className={`lib-mini-pill${syncToCompanions ? " is-on" : ""}`}
            aria-pressed={syncToCompanions}
            aria-label={t("companion.scope.targetAllCompanions")}
            title={t("companion.scope.targetAllCompanions")}
            onClick={() => setSyncToCompanions((v) => !v)}
          >
            <Icon name="companion" cls="xs" />
            {t("companion.scope.targetAllCompanions")}
          </button>
        ) : null}
      </div>
    );

  const discoveryInput = useRef<HTMLInputElement>(null);
  if (embedded) {
    const skills = embedded.kind === "skills";
    const busy = skills ? loadingSkills : !quickMcpList.length && loadingMcp;
    const error = skills ? skillsError : quickMcpList.length ? null : mcpError;
    const label = [t("library.market.discover"), t(skills ? "library.section.skills" : "library.section.mcp")].join(
      " · ",
    );
    const fromSource = skills && looksLikeRepoOrPathSource(query);
    const choices = skills ? visibleSkillItems : quickMcpList.length ? quickMcpList : visibleMcpItems;
    const retry = () => (skills ? loadSkills(query.trim(), skillTab) : loadMcp(query.trim(), mcpView));
    return (
      <div className="lib-market-page">
        <LibraryError mutation={mutation} />
        <div className="lib-mkt-search-wrap">
          <div className="lib-mkt-search-bar">
            {busy && choices.length ? (
              <span className="spin" role="status" aria-label={t("library.loading")} />
            ) : (
              <Icon name="search" cls="sm" />
            )}
            <input
              type="search"
              className="lib-mkt-search-input"
              ref={discoveryInput}
              aria-label={label}
              placeholder={label}
              enterKeyHint="search"
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  embedded.openMarket();
                }
              }}
              value={query}
              onChange={(e) => setQuery(e.currentTarget.value)}
            />
            {query ? (
              <button
                type="button"
                className="lib-search-clear"
                aria-label={t("right.clearFilter")}
                onClick={() => {
                  setQuery("");
                  discoveryInput.current?.focus();
                }}
              >
                <Icon name="x" cls="xs" />
              </button>
            ) : null}
          </div>
        </div>
        {fromSource ? (
          <button type="button" className="btn sm" onClick={embedded.openMarket}>
            <Icon name="folder" cls="xs" />
            {t("library.market.fromSource")}
            <Icon name="arrowR" cls="xs" />
          </button>
        ) : error ? (
          <div className="notice err lib-mkt-error-bar" role="alert">
            {error}
            <button className="btn xs" type="button" onClick={() => void retry()}>
              {t("common.retry")}
            </button>
          </div>
        ) : busy && !choices.length ? (
          <SurfacePending variant="lines" labelKey="library.loading" />
        ) : choices.length ? (
          <ul className="library-rows lib-discovery-rows" aria-busy={busy} inert={busy}>
            {choices.slice(0, 6).map((item) => {
              const isMcp = "server" in item;
              const installedId = installedEntry(item);
              const name = isMcp ? (locale === "zh-CN" && item.titleZh) || item.title || item.name : item.name;
              const description = (locale === "zh-CN" && item.descriptionZh) || item.description;
              const subtitle = isMcp
                ? description || item.name
                : description && description !== `${item.repo}/${item.name}`
                  ? description
                  : item.repo;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    className="lib-discovery-preview"
                    onClick={() => (isMcp ? openMcpDetail(item) : openSkillDetail(item))}
                  >
                    <MarketItemIcon item={item} size={36} />
                    <span className="library-entry-copy lib-entry-grow">
                      <strong>
                        <span className="ell">{name}</span>
                        {item.official ? (
                          <span className="lib-mkt-verified" title={t("library.market.official")}>
                            <Icon name="check" cls="xs" />
                          </span>
                        ) : null}
                      </strong>
                      <small>{subtitle}</small>
                    </span>
                    {!installedId ? <Icon name="chev" cls="sm" /> : null}
                  </button>
                  {installedId ? (
                    <button
                      type="button"
                      className="lib-mkt-installed-pill"
                      title={t("library.market.manageInstalled")}
                      aria-label={[t("library.market.manageInstalled"), name].join(" · ")}
                      onClick={() => jumpToSection(embedded.kind, installedId)}
                    >
                      <Icon name="check" cls="xs" />
                      {t("library.nativeSync.inLibraryTag")}
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="empty-note" role="status">
            {t("library.noMatches")}
          </p>
        )}
      </div>
    );
  }

  return (
    <section className="doc library-page lib-market-page">
      <div className="head-row">
        <div className="lib-head-title-group">
          <h1 ref={marketHeading} tabIndex={-1}>
            {t("library.section.market")}
          </h1>
          <div className="lib-seg" role="tablist" aria-label={t("library.section.market")}>
            <button
              type="button"
              role="tab"
              aria-selected={kind === "skills"}
              className={`lib-seg-btn${kind === "skills" ? " is-active" : ""}`}
              onClick={() => setMarketKind("skills")}
            >
              {t("library.section.short.skills")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={kind === "mcp"}
              className={`lib-seg-btn${kind === "mcp" ? " is-active" : ""}`}
              onClick={() => setMarketKind("mcp")}
            >
              {t("library.section.short.mcp")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={kind === "plugins"}
              className={`lib-seg-btn${kind === "plugins" ? " is-active" : ""}`}
              onClick={() => setMarketKind("plugins")}
            >
              {t("library.section.short.plugins")}
            </button>
          </div>
        </div>

        <div className="acts">
          {(kind === "skills" && host.client.librarySkillsProbe) ||
          (kind === "plugins" && host.client.libraryPluginsProbe) ? (
            <button
              type="button"
              className={`btn sm${showSourceBar ? " primary" : ""}`}
              onClick={() => {
                setShowSourceBar((v) => !v);
                setProbeResult(null);
                setPluginProbe(null);
              }}
            >
              <Icon name="folder" cls="xs" />
              <span>{t("library.market.fromSource")}</span>
            </button>
          ) : null}
          {kind !== "plugins" ? (
            <button
              type="button"
              className="btn sm ghost"
              onClick={() =>
                openExternalUrl(
                  kind === "skills" ? "https://skills.sh" : "https://registry.modelcontextprotocol.io",
                  api.platform,
                )
              }
            >
              <span>{kind === "skills" ? "skills.sh" : t("library.market.mcpRegistryLink")}</span>
              <Icon name="externalLink" cls="xs" />
            </button>
          ) : null}
        </div>
      </div>

      <LibraryError mutation={mutation} />
      <div className="lib-mkt-controls">{renderTargetStrip()}</div>
      {/* Unified Market Search Bar with Smart Paste across Skills, MCP, and Plugins */}
      <div className="lib-mkt-search-wrap">
        <div className="lib-mkt-search-bar">
          <Icon name="search" cls="sm" />
          <input
            type="search"
            className="lib-mkt-search-input"
            aria-label={
              kind === "skills"
                ? t("library.market.searchSkillsPlaceholder")
                : kind === "plugins"
                  ? t("library.market.searchPluginsPlaceholder")
                  : t("library.market.mcpSearchPlaceholderRich")
            }
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              kind === "skills"
                ? t("library.market.searchSkillsPlaceholder")
                : kind === "plugins"
                  ? t("library.market.searchPluginsPlaceholder")
                  : t("library.market.mcpSearchPlaceholderRich")
            }
            onKeyDown={(e) => {
              if (e.key === "Enter" && queryLooksLikeSource) {
                e.preventDefault();
                runSmartPaste();
              }
            }}
          />
          {query ? (
            <button
              type="button"
              className="lib-search-clear"
              aria-label={t("right.clearFilter")}
              onClick={() => setQuery("")}
            >
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
          {queryLooksLikeSource && !(kind === "mcp" && quickMcpList.length > 1) ? (
            <button
              type="button"
              className="btn xs primary"
              disabled={
                probing ||
                probingPlugin ||
                installingId === "quick-all" ||
                (kind === "mcp" && quickMcpList.length > 1 && installableQuickMcpList.length === 0)
              }
              onClick={runSmartPaste}
            >
              {probing || probingPlugin || installingId === "quick-all" ? (
                <span className="spin" />
              ) : (
                <Icon name={kind === "mcp" ? "plus" : "download"} cls="xs" />
              )}
              <span>
                {kind === "mcp"
                  ? quickMcpList.length > 1
                    ? t("library.market.mcpInstallAll", {
                        count: installableQuickMcpList.length || quickMcpList.length,
                      })
                    : t("library.mcp.parseAdd")
                  : t("library.skill.probe")}
              </span>
            </button>
          ) : null}
        </div>
      </div>

      {/* Supercharged MCP Smart Paste Banner (single-server card or multi-server batch installer) */}
      {kind === "mcp" && quickMcpList.length > 0 ? (
        <section
          className={`lib-mkt-multi-paste${quickMcpList.length === 1 ? " is-single" : ""}`}
          aria-label={t("library.market.mcpMultiPasteTitle", { count: quickMcpList.length })}
        >
          {quickMcpList.length > 1 ? (
            <div className="lib-mkt-multi-paste-head">
              <div className="lib-mkt-multi-paste-title">
                <span className="lib-mkt-source-pill">{t("library.market.mcpSourceCustom")}</span>
                <strong>{t("library.market.mcpMultiPasteTitle", { count: quickMcpList.length })}</strong>
              </div>
              <button
                type="button"
                className="btn sm primary"
                disabled={installingId !== null || mutation.locked || installableQuickMcpList.length === 0}
                onClick={() => void installAllQuickMcp()}
              >
                {installingId === "quick-all" ? <span className="spin" /> : <Icon name="download" cls="xs" />}
                <span>
                  {t("library.market.mcpInstallAll", {
                    count: installableQuickMcpList.length || quickMcpList.length,
                  })}
                </span>
              </button>
            </div>
          ) : null}

          <div className="lib-mkt-multi-paste-list">
            {quickMcpList.map((item) => {
              const installedId = installedMcpMap.get(item.name.toLowerCase()) ?? null;
              const busy = installingId === item.id || installingId === "quick-all";
              const needsConfig = item.requiredEnv.length > 0;
              return (
                <div key={item.id} className="lib-mkt-multi-paste-row">
                  <LibraryItemIcon
                    kind="mcp"
                    name={item.name}
                    title={item.title}
                    description={item.description}
                    url={item.server.transport !== "stdio" ? item.server.url : undefined}
                    command={item.server.transport === "stdio" ? item.server.command : undefined}
                    args={item.server.transport === "stdio" ? item.server.args : undefined}
                    homepage={item.homepage}
                    repo={item.repository}
                    tags={item.tags}
                    size={quickMcpList.length === 1 ? 36 : 30}
                  />
                  <div className="lib-mkt-multi-paste-info">
                    <div className="lib-mkt-card-name-row">
                      <strong className="ell">{item.title || item.name}</strong>
                      {quickMcpList.length === 1 ? (
                        <span className="lib-mkt-source-pill">{t("library.market.mcpSourceCustom")}</span>
                      ) : null}
                      <span className="lib-mkt-stat">
                        {item.server.transport === "stdio"
                          ? item.runtime || "stdio"
                          : item.server.transport.toUpperCase()}
                      </span>
                      {needsConfig ? (
                        <span className="dim lib-mkt-multi-paste-env">
                          {t("library.market.needsEnv", { count: item.requiredEnv.length })}
                        </span>
                      ) : null}
                    </div>
                    <span className="lib-mkt-card-author mono ell">
                      {item.server.transport === "stdio"
                        ? `${item.server.command} ${item.server.args.join(" ")}`
                        : item.server.url}
                    </span>
                  </div>
                  <div className="acts">
                    <button type="button" className="btn xs ghost" onClick={() => openMcpDetail(item)}>
                      <span>{t("library.market.configure")}</span>
                    </button>
                    {installedId ? (
                      <button
                        type="button"
                        className="lib-mkt-installed-pill"
                        title={t("library.market.manageInstalled")}
                        onClick={() => jumpToSection("mcp", installedId)}
                      >
                        <Icon name="check" cls="xs" />
                        <span>{t("library.nativeSync.inLibraryTag")}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={`btn xs${quickMcpList.length === 1 ? " primary" : " lib-soft-btn"}`}
                        disabled={installingId !== null || mutation.locked}
                        onClick={() => {
                          if (needsConfig) {
                            openMcpDetail(item);
                          } else {
                            void installMcp(item, item.server, [...selectedTargets]);
                          }
                        }}
                      >
                        {busy ? <span className="spin" /> : <Icon name="plus" cls="xs" />}
                        <span>{needsConfig ? t("library.market.configure") : t("library.market.install")}</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* Live Git clone progress banner for Skills / Plugins probe & install */}
      {activeCloneOp && activeCloneOp.kind === kind ? (
        <CloneProgressCard
          compact
          progress={activeMarketCloneProgress}
          fallbackLabel={activeCloneOp.label}
          fallbackTitle={t("clone.libraryWorking")}
          startedAt={activeCloneOp.startedAt}
          cancelling={cancellingCloneOp}
          onCancel={cancelActiveCloneOp}
        />
      ) : null}

      {/* Optional inline Git / GitHub / Local Folder probe bar for Skills */}
      {kind === "skills" && showSourceBar ? (
        <div className="lib-mkt-source-panel">
          <form
            className="lib-inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              void runSkillProbe(sourceInput);
            }}
          >
            <input
              className="input mono lib-row-copy"
              aria-label={t("library.skill.sourcePlaceholder")}
              value={sourceInput}
              onChange={(e) => setSourceInput(e.target.value)}
              placeholder={t("library.skill.sourcePlaceholder")}
            />
            {api.platform.pickFolder ? (
              <button
                type="button"
                className="btn sm"
                aria-label={t("library.importDirPick")}
                title={t("library.importDirPick")}
                onClick={async () => {
                  const picked = await api.platform.pickFolder?.();
                  if (picked) {
                    setSourceInput(picked);
                    void runSkillProbe(picked);
                  }
                }}
              >
                <Icon name="folder" cls="xs" />
              </button>
            ) : null}
            <button type="submit" className="btn sm primary" disabled={probing || !sourceInput.trim()}>
              {probing ? <span className="spin" /> : <Icon name="search" cls="xs" />}
              <span>{t("library.skill.probe")}</span>
            </button>
          </form>

          {probeResult ? (
            <div className="lib-sync-stack lib-mkt-probe-stack">
              <div className="lib-subhead">
                <strong className="mono">{probeResult.label}</strong>
                <span className="orch-pill is-muted num">{probeResult.candidates.length}</span>
              </div>
              {probeResult.sourceKind === "local_dir" ? (
                <WizardOptionGroup mode="radio" layout="grid" label={t("library.nativeSync.skillDelivery")}>
                  <WizardOptionCard
                    compact
                    icon="copy"
                    title={t("library.skill.copyLocal")}
                    selected={!linkLocalDir}
                    onSelect={() => setLinkLocalDir(false)}
                  />
                  <WizardOptionCard
                    compact
                    icon="link"
                    title={t("library.skill.linkLocal")}
                    selected={linkLocalDir}
                    onSelect={() => setLinkLocalDir(true)}
                  />
                </WizardOptionGroup>
              ) : null}
              <WizardOptionGroup mode="check" layout="stack" label={t("library.market.candidates")}>
                {probeResult.candidates.map((cand) => {
                  const selected = selectedSubpaths.has(cand.subpath);
                  return (
                    <WizardOptionCard
                      key={cand.subpath}
                      mode="check"
                      compact
                      selected={selected}
                      leading={
                        <LibraryItemIcon
                          kind="skill"
                          name={cand.name}
                          description={cand.description}
                          repo={probeResult.repo}
                          size={32}
                        />
                      }
                      title={cand.name}
                      description={cand.description}
                      badge={cand.alreadyInstalledEntryId ? t("library.nativeSync.inLibraryTag") : undefined}
                      meta={
                        cand.referenceCount > 0
                          ? t("library.market.fileCount", { count: cand.referenceCount + 1 })
                          : undefined
                      }
                      onSelect={() =>
                        setSelectedSubpaths((prev) => {
                          const next = new Set(prev);
                          if (next.has(cand.subpath)) next.delete(cand.subpath);
                          else next.add(cand.subpath);
                          return next;
                        })
                      }
                    />
                  );
                })}
              </WizardOptionGroup>
              <div className="acts lib-acts-end">
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    setProbeResult(null);
                    setShowSourceBar(false);
                  }}
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={selectedSubpaths.size === 0 || installingId !== null}
                  onClick={() => void installProbedSkills()}
                >
                  {installingId === "probe" ? <span className="spin" /> : <Icon name="download" cls="xs" />}
                  <span>{t("library.skill.installSelected", { count: selectedSubpaths.size })}</span>
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Optional inline Plugin source probe bar */}
      {kind === "plugins" && showSourceBar ? (
        <div className="lib-mkt-source-panel">
          <form
            className="lib-inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              void runPluginProbe(pluginSourceInput);
            }}
          >
            <input
              className="input mono lib-row-copy"
              aria-label={t("library.plugins.sourcePlaceholder")}
              value={pluginSourceInput}
              onChange={(e) => setPluginSourceInput(e.target.value)}
              placeholder={t("library.plugins.sourcePlaceholder")}
            />
            {api.platform.pickFolder ? (
              <button
                type="button"
                className="btn sm"
                aria-label={t("library.browseEllipsis")}
                title={t("library.browseEllipsis")}
                onClick={async () => {
                  const picked = await api.platform.pickFolder?.();
                  if (picked) {
                    setPluginSourceInput(picked);
                    void runPluginProbe(picked);
                  }
                }}
              >
                <Icon name="folder" cls="xs" />
              </button>
            ) : null}
            <button type="submit" className="btn sm primary" disabled={probingPlugin || !pluginSourceInput.trim()}>
              {probingPlugin ? <span className="spin" /> : <Icon name="search" cls="xs" />}
              <span>{t("library.skill.probe")}</span>
            </button>
          </form>

          {pluginProbe ? (
            <div className="lib-sync-stack lib-mkt-probe-stack">
              <div className="lib-subhead">
                <strong className="mono">{pluginProbe.label}</strong>
                <span className="orch-pill is-muted num">{pluginProbe.candidates.length}</span>
              </div>
              <WizardOptionGroup mode="check" layout="stack" label={t("library.market.pluginCandidates")}>
                {pluginProbe.candidates.map((cand) => {
                  const total =
                    cand.counts.skills +
                    cand.counts.mcp +
                    cand.counts.hooks +
                    cand.counts.profiles +
                    cand.counts.instructions;
                  const selected = selectedPluginNames.has(cand.name);
                  return (
                    <WizardOptionCard
                      key={cand.name}
                      mode="check"
                      compact
                      selected={selected}
                      leading={
                        <LibraryItemIcon
                          kind="plugin"
                          name={cand.name}
                          title={cand.title}
                          description={cand.description}
                          repo={pluginProbe.repo ?? pluginSourceInput.trim()}
                          size={32}
                        />
                      }
                      title={`${cand.title} (${cand.format})`}
                      description={cand.description || cand.subpath}
                      badge={cand.alreadyInstalled ? t("library.nativeSync.inLibraryTag") : undefined}
                      meta={t("library.plugins.itemsCount", { count: total })}
                      onSelect={() =>
                        setSelectedPluginNames((prev) => {
                          const next = new Set(prev);
                          if (next.has(cand.name)) next.delete(cand.name);
                          else next.add(cand.name);
                          return next;
                        })
                      }
                    />
                  );
                })}
              </WizardOptionGroup>
              <div className="acts lib-acts-end">
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    setPluginProbe(null);
                    setShowSourceBar(false);
                  }}
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={
                    selectedPluginNames.size === 0 ||
                    installingId !== null ||
                    pluginScopeBlocked ||
                    !selectedTargets.size
                  }
                  onClick={() => void installProbedPlugins()}
                >
                  {installingId === "plugin-probe" ? <span className="spin" /> : <Icon name="download" cls="xs" />}
                  <span>{t("library.skill.installSelected", { count: selectedPluginNames.size })}</span>
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Filter Row + Quiet Default Target Strip across ALL 3 tabs */}
      <div className="lib-mkt-controls">
        {kind === "skills" ? (
          <div className="lib-mkt-tabs" role="tablist" aria-label={t("library.section.skills")}>
            {(["popular", "trending", "hot", "official"] as const).map((tabId) => (
              <button
                key={tabId}
                type="button"
                role="tab"
                aria-selected={skillTab === tabId}
                className={`lib-mini-pill${skillTab === tabId ? " is-on" : ""}`}
                onClick={() => {
                  setSkillTab(tabId);
                  setSkillCategory("all");
                }}
              >
                {t(`library.market.tab.${tabId}` as "library.market.tab.popular")}
              </button>
            ))}
          </div>
        ) : kind === "mcp" ? (
          <div className="lib-mkt-tabs" role="tablist" aria-label={t("library.section.mcp")}>
            {MCP_VIEWS.map((viewId) => (
              <button
                key={viewId}
                type="button"
                role="tab"
                aria-selected={mcpView === viewId}
                className={`lib-mini-pill${mcpView === viewId ? " is-on" : ""}`}
                onClick={() => {
                  setMcpView(viewId);
                  setMcpCategory("all");
                }}
              >
                {t(mcpViewLabelKey(viewId))}
              </button>
            ))}
          </div>
        ) : (
          <div className="lib-mkt-tabs" role="tablist" aria-label={t("library.section.plugins")}>
            {pluginFormats.length > 0
              ? pluginFormats.map((fmt) => (
                  <button
                    key={fmt}
                    type="button"
                    role="tab"
                    aria-selected={pluginFormatFilter === fmt}
                    className={`lib-mini-pill${pluginFormatFilter === fmt ? " is-on" : ""}`}
                    onClick={() => setPluginFormatFilter(fmt)}
                  >
                    {fmt === "all" ? t("library.market.skillCat.all") : fmt}
                  </button>
                ))
              : null}
          </div>
        )}
      </div>

      {/* Category sub-pills for Skills */}
      {kind === "skills" ? (
        <div className="lib-mkt-cats">
          {SKILL_CATEGORIES.map((cat) => (
            <button
              key={cat}
              type="button"
              aria-pressed={skillCategory === cat}
              className={`lib-mkt-cat-btn${skillCategory === cat ? " is-active" : ""}`}
              onClick={() => setSkillCategory(cat)}
            >
              {t(`library.market.skillCat.${cat}` as "library.market.skillCat.all")}
            </button>
          ))}
        </div>
      ) : null}

      {/* Category sub-pills for Popular MCP */}
      {kind === "mcp" && mcpView !== "registry" ? (
        <div className="lib-mkt-cats">
          {MCP_CATEGORIES.map((cat) => (
            <button
              key={cat}
              type="button"
              aria-pressed={mcpCategory === cat}
              className={`lib-mkt-cat-btn${mcpCategory === cat ? " is-active" : ""}`}
              onClick={() => setMcpCategory(cat)}
            >
              {t(`library.market.cat.${cat}` as "library.market.cat.all")}
            </button>
          ))}
        </div>
      ) : null}

      {/* Composio Managed Gateway Bridge Banner above the MCP grid */}
      {kind === "mcp" && quickMcpList.length === 0 ? (
        <section
          className={`lib-mkt-gateway-banner${composioStatus?.connected ? " is-connected" : ""}`}
          aria-label={t("library.connectors.gatewayBadge")}
        >
          <div className="lib-mkt-gateway-lead">
            <ServiceBrandIcon name="composio" size={34} />
            <div className="lib-mkt-gateway-copy">
              <strong>
                {composioStatus?.connected
                  ? t("library.market.gatewayBannerConnected", { count: composioStatus.connectedCount })
                  : t("library.market.gatewayBannerTitle")}
              </strong>
              <p>{t("library.market.gatewayBannerSub")}</p>
              {composioStatus?.connected && connectedComposioToolkits.length > 0 ? (
                <div className="lib-mkt-gateway-apps" aria-hidden="true">
                  {connectedComposioToolkits.slice(0, 5).map((tk) => (
                    <ServiceBrandIcon key={tk.slug} name={tk.iconRef || tk.slug} size={20} />
                  ))}
                  {connectedComposioToolkits.length > 5 ? (
                    <span className="lib-mkt-gateway-more num">+{connectedComposioToolkits.length - 5}</span>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
          <button type="button" className="btn sm" onClick={() => jumpToSection("connectors")}>
            <span>{t("library.market.gatewayOpenConnectors")} →</span>
          </button>
        </section>
      ) : null}

      {/* Market Cards Grid */}
      {kind === "skills" ? (
        skillsError && visibleSkillItems.length === 0 ? (
          <EmptyState
            surface="doc"
            scene="error"
            tone="error"
            role="alert"
            title={t("library.market.loadError")}
            body={skillsError}
            actions={
              <button
                type="button"
                className="btn sm primary"
                disabled={loadingSkills}
                onClick={() => void loadSkills(query.trim(), skillTab)}
              >
                {loadingSkills ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                <span>{t("library.market.retry")}</span>
              </button>
            }
          />
        ) : loadingSkills && visibleSkillItems.length === 0 ? (
          <div className="lib-mkt-grid" aria-busy="true">
            {MARKET_SKELETON_KEYS.map((sk) => (
              <div key={sk} className="lib-mkt-card is-skeleton" />
            ))}
          </div>
        ) : visibleSkillItems.length === 0 && !queryLooksLikeSource ? (
          <EmptyState
            surface="doc"
            scene="search"
            title={t("library.noMatches")}
            actions={
              query || skillCategory !== "all" ? (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    setQuery("");
                    setSkillCategory("all");
                  }}
                >
                  {t("right.clearFilter")}
                </button>
              ) : undefined
            }
          />
        ) : (
          <>
            {skillsError ? (
              <div className="notice err lib-mkt-error-bar" role="alert">
                <span>
                  {t("library.market.loadError")} · {skillsError}
                </span>
                <button
                  type="button"
                  className="btn xs"
                  disabled={loadingSkills}
                  onClick={() => void loadSkills(query.trim(), skillTab)}
                >
                  <Icon name="reload" cls="xs" />
                  <span>{t("library.market.retry")}</span>
                </button>
              </div>
            ) : null}
            <div className="lib-mkt-grid">
              {visibleSkillItems.map((item) => {
                const installedId = installedEntry(item);
                const busy = installingId === item.id;
                const countStr = formatCompactCount(item.installs);
                const hasDistinctDesc = Boolean(item.description) && item.description !== `${item.repo}/${item.name}`;
                return (
                  <article key={item.id} className="lib-mkt-card">
                    <button type="button" className="lib-mkt-card-body" onClick={() => openSkillDetail(item)}>
                      <div className="lib-mkt-card-top">
                        <MarketItemIcon item={item} size={38} />
                        <div className="lib-mkt-card-titles">
                          <div className="lib-mkt-card-name-row">
                            <strong className="ell">{item.name}</strong>
                            {item.official ? (
                              <span className="lib-mkt-verified" title={t("library.market.official")}>
                                <Icon name="check" cls="xs" />
                              </span>
                            ) : null}
                          </div>
                          <span className="lib-mkt-card-author mono ell">{item.repo}</span>
                        </div>
                        {skillTab === "hot" && item.change != null && item.change > 0 ? (
                          <span className="lib-mkt-stat is-hot num">+{formatCompactCount(item.change)}</span>
                        ) : countStr ? (
                          <span className="lib-mkt-stat num">{countStr}</span>
                        ) : null}
                      </div>

                      {hasDistinctDesc ? (
                        <p className="lib-mkt-card-desc">
                          {locale === "zh-CN" && item.descriptionZh ? item.descriptionZh : item.description}
                        </p>
                      ) : null}
                    </button>

                    <div className="lib-mkt-card-foot">
                      <span className="lib-mkt-foot-meta">
                        {item.category ? (
                          <span className="lib-mkt-cat-tag">
                            {t(`library.market.skillCat.${item.category}` as "library.market.skillCat.all")}
                          </span>
                        ) : null}
                        {item.weeklyInstalls?.length ? <MiniSparkline values={item.weeklyInstalls} /> : null}
                      </span>
                      <div className="acts">
                        {installedId ? (
                          <button
                            type="button"
                            className="lib-mkt-installed-pill"
                            title={t("library.market.manageInstalled")}
                            onClick={() => jumpToSection("skills", installedId)}
                          >
                            <Icon name="check" cls="xs" />
                            <span>{t("library.nativeSync.inLibraryTag")}</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn xs lib-soft-btn"
                            disabled={installingId !== null}
                            onClick={() => void installSkill(item, [...selectedTargets])}
                          >
                            {busy ? <span className="spin" /> : <Icon name="download" cls="xs" />}
                            <span>{t("library.market.install")}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>

            {nextSkillPage !== null && !query.trim() ? (
              <div className="lib-mkt-load-more">
                <LoadMoreButton
                  className="sm"
                  icon="down"
                  pending={loadingSkills}
                  onClick={() => void loadSkills("", skillTab, nextSkillPage)}
                  label={t("library.market.loadMore")}
                />
              </div>
            ) : null}
          </>
        )
      ) : kind === "plugins" ? (
        pluginsError && visiblePluginItems.length === 0 ? (
          <EmptyState
            surface="doc"
            scene="error"
            tone="error"
            role="alert"
            title={t("library.market.loadError")}
            body={pluginsError}
            actions={
              <button
                type="button"
                className="btn sm primary"
                disabled={loadingPlugins}
                onClick={() => void loadPluginsMarket()}
              >
                {loadingPlugins ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                <span>{t("library.market.retry")}</span>
              </button>
            }
          />
        ) : loadingPlugins && visiblePluginItems.length === 0 ? (
          <div className="lib-mkt-grid" aria-busy="true">
            {MARKET_SKELETON_KEYS.map((sk) => (
              <div key={sk} className="lib-mkt-card is-skeleton" />
            ))}
          </div>
        ) : visiblePluginItems.length === 0 && !queryLooksLikeSource ? (
          <EmptyState
            surface="doc"
            scene="search"
            title={t("library.noMatches")}
            actions={
              query || pluginFormatFilter !== "all" ? (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    setQuery("");
                    setPluginFormatFilter("all");
                  }}
                >
                  {t("right.clearFilter")}
                </button>
              ) : undefined
            }
          />
        ) : (
          <div className="lib-mkt-grid">
            {visiblePluginItems.map((item) => {
              const busy = installingId === item.id;
              return (
                <article key={item.id} className="lib-mkt-card">
                  <button type="button" className="lib-mkt-card-body" onClick={() => openPluginDetail(item)}>
                    <div className="lib-mkt-card-top">
                      <LibraryItemIcon
                        kind="plugin"
                        name={item.name}
                        title={item.title}
                        description={item.description}
                        repo={item.source}
                        homepage={item.homepage}
                        tags={item.tags}
                        size={38}
                      />
                      <div className="lib-mkt-card-titles">
                        <div className="lib-mkt-card-name-row">
                          <strong className="ell">
                            {locale === "zh-CN" && item.titleZh ? item.titleZh : item.title}
                          </strong>
                        </div>
                        <span className="lib-mkt-card-author mono ell">{item.source}</span>
                      </div>
                      <span className="lib-mkt-stat">{item.format}</span>
                    </div>
                    <p className="lib-mkt-card-desc">
                      {locale === "zh-CN" && item.descriptionZh ? item.descriptionZh : item.description}
                    </p>
                  </button>
                  <div className="lib-mkt-card-foot">
                    <span className="lib-mkt-foot-meta dim">{t("library.plugins.hookNoteShort")}</span>
                    <div className="acts">
                      {item.installed ? (
                        <button
                          type="button"
                          className="lib-mkt-installed-pill"
                          onClick={() => jumpToSection("plugins")}
                        >
                          <Icon name="check" cls="xs" />
                          <span>{t("library.nativeSync.inLibraryTag")}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn xs lib-soft-btn"
                          disabled={installingId !== null}
                          onClick={() => {
                            if (!selectedTargets.size) openPluginDetail(item);
                            else void installPluginItem(item);
                          }}
                        >
                          {busy ? <span className="spin" /> : <Icon name="download" cls="xs" />}
                          <span>{t("library.plugins.import")}</span>
                        </button>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )
      ) : strictMcpPaste ? null : mcpError && visibleMcpItems.length === 0 ? (
        <EmptyState
          surface="doc"
          scene="error"
          tone="error"
          role="alert"
          title={t("library.market.loadError")}
          body={mcpError}
          actions={
            <button
              type="button"
              className="btn sm primary"
              disabled={loadingMcp}
              onClick={() => void loadMcp(query.trim(), mcpView)}
            >
              {loadingMcp ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
              <span>{t("library.market.retry")}</span>
            </button>
          }
        />
      ) : loadingMcp && visibleMcpItems.length === 0 ? (
        <div className="lib-mkt-grid" aria-busy="true">
          {MARKET_SKELETON_KEYS.map((sk) => (
            <div key={sk} className="lib-mkt-card is-skeleton" />
          ))}
        </div>
      ) : visibleMcpItems.length === 0 && !queryLooksLikeSource ? (
        <EmptyState
          surface="doc"
          scene="search"
          title={t("library.noMatches")}
          actions={
            query || mcpCategory !== "all" ? (
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  setQuery("");
                  setMcpCategory("all");
                }}
              >
                {t("right.clearFilter")}
              </button>
            ) : undefined
          }
        />
      ) : visibleMcpItems.length === 0 ? null : (
        <>
          {mcpError ? (
            <div className="notice err lib-mkt-error-bar" role="alert">
              <span>
                {t("library.market.loadError")} · {mcpError}
              </span>
              <button
                type="button"
                className="btn xs"
                disabled={loadingMcp}
                onClick={() => void loadMcp(query.trim(), mcpView)}
              >
                <Icon name="reload" cls="xs" />
                <span>{t("library.market.retry")}</span>
              </button>
            </div>
          ) : null}
          <div className="lib-mkt-grid">
            {visibleMcpItems.map((item) => {
              const installedId = installedEntry(item);
              const busy = installingId === item.id;
              const needsConfig = item.requiredEnv.length > 0;
              const sourceBadgeKey = mcpSourceLabelKey(item.source);
              const isViaComposio = Boolean(
                item.composioToolkit && connectedComposioSlugs.has(item.composioToolkit.toLowerCase()),
              );
              const hasStars = item.stars != null && item.stars > 0;
              const hasDownloads = item.downloads != null && item.downloads > 0;
              const authBadge =
                item.authKind === "oauth"
                  ? "OAuth"
                  : item.server.transport === "stdio"
                    ? item.runtime || "stdio"
                    : item.server.transport.toUpperCase();
              return (
                <article key={item.id} className="lib-mkt-card">
                  <button type="button" className="lib-mkt-card-body" onClick={() => openMcpDetail(item)}>
                    <div className="lib-mkt-card-top">
                      <MarketItemIcon item={item} size={38} />
                      <div className="lib-mkt-card-titles">
                        <div className="lib-mkt-card-name-row">
                          <strong className="ell">
                            {(locale === "zh-CN" && item.titleZh ? item.titleZh : item.title) || item.name}
                          </strong>
                          {item.official ? (
                            <span className="lib-mkt-verified" title={t("library.market.official")}>
                              <Icon name="check" cls="xs" />
                            </span>
                          ) : null}
                        </div>
                        <span className="lib-mkt-card-author mono ell">
                          {item.server.transport === "stdio"
                            ? `${item.server.command} ${item.server.args.join(" ")}`
                            : item.server.url}
                        </span>
                      </div>
                      <span className="lib-mkt-stat">{authBadge}</span>
                    </div>

                    <p className="lib-mkt-card-desc">
                      {locale === "zh-CN" && item.descriptionZh ? item.descriptionZh : item.description}
                    </p>

                    {sourceBadgeKey || hasStars || hasDownloads || isViaComposio ? (
                      <div className="lib-mkt-card-badges">
                        {sourceBadgeKey ? <span className="lib-mkt-source-pill">{t(sourceBadgeKey)}</span> : null}
                        {hasStars ? (
                          <span className="lib-mkt-stars num">★ {formatCompactCount(item.stars ?? 0)}</span>
                        ) : null}
                        {!hasStars && hasDownloads ? (
                          <span className="lib-mkt-stars num">↓ {formatCompactCount(item.downloads ?? 0)}</span>
                        ) : null}
                        {isViaComposio ? (
                          <span className="orch-pill is-ok lib-mkt-via-pill">
                            <Icon name="check" cls="xs" />
                            <span>{t("library.market.viaComposioBadge")}</span>
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                  </button>

                  <div className="lib-mkt-card-foot">
                    <span className="lib-mkt-foot-meta dim">
                      <span>
                        {item.runtimeAvailable === false && item.runtime && item.runtime !== "remote" ? (
                          <span className="lib-mkt-runtime-warn">
                            {t("library.market.missingRuntimeShort", { runtime: item.runtime })}
                          </span>
                        ) : needsConfig ? (
                          t("library.market.needsEnv", { count: item.requiredEnv.length })
                        ) : item.authKind === "oauth" ? (
                          t("library.market.oauthReady")
                        ) : (
                          t("library.market.readyToUse")
                        )}
                      </span>
                      {item.composioToolkit && !isViaComposio && !installedId ? (
                        <span className="lib-mkt-composio-note">{t("library.market.composioAltHint")}</span>
                      ) : null}
                    </span>
                    <div className="acts">
                      {installedId ? (
                        <button
                          type="button"
                          className="lib-mkt-installed-pill"
                          title={t("library.market.manageInstalled")}
                          onClick={() => jumpToSection("mcp", installedId)}
                        >
                          <Icon name="check" cls="xs" />
                          <span>{t("library.nativeSync.inLibraryTag")}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn xs lib-soft-btn"
                          disabled={installingId !== null || mutation.locked}
                          onClick={() => {
                            if (needsConfig || item.authKind === "oauth") {
                              openMcpDetail(item);
                            } else {
                              void installMcp(item, item.server, [...selectedTargets]);
                            }
                          }}
                        >
                          {busy ? (
                            <span className="spin" />
                          ) : (
                            <Icon name={item.authKind === "oauth" && !needsConfig ? "link" : "plus"} cls="xs" />
                          )}
                          <span>
                            {needsConfig
                              ? t("library.market.configure")
                              : item.authKind === "oauth"
                                ? t("library.connectors.connectApp")
                                : t("library.market.install")}
                          </span>
                        </button>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>

          {mcpNextCursor ? (
            <div className="lib-mkt-load-more">
              <LoadMoreButton
                className="sm"
                icon="down"
                pending={loadingMcp}
                onClick={() => void loadMcp(query.trim(), mcpView, mcpNextCursor)}
                label={t("library.market.loadMore")}
              />
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
