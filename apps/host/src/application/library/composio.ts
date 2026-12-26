// Composio Managed Connectors service:
// - Primary path: Zero-API-key one-click OAuth 2.1 + PKCE + DCR via https://connect.composio.dev/mcp
// - Advanced path: BYO Composio API Key stored encrypted in Host SecretVault + Composio v3/v3.1 API
// - Per-app Connect Link initiation & live status tracking for Gmail, Calendar, Drive, Slack, Notion, Linear, GitHub, etc.
import type {
  ComposioApiKeyInput,
  ComposioConnectAppResult,
  ComposioConnectOAuthResult,
  ComposioOAuthInput,
  ComposioStatus,
  ComposioToolkitCategory,
  ComposioToolkitItem,
  ComposioToolkitStatus,
  LibraryEntry,
  LibraryMcp,
  LibraryTarget,
} from "@ramulus/core";
import { connectMcpServer, McpHttpError, type McpServerConnection } from "@ramulus/mcp-client";
import type { SecretVault } from "../../security/vault.ts";
import { newId } from "../../util/ids.ts";
import type { CommandStore } from "../ports.ts";
import type { McpHealthService } from "./mcp-health.ts";
import type { McpOAuthService } from "./mcp-oauth.ts";

export const COMPOSIO_ENTRY_NAME = "composio";
export const COMPOSIO_MCP_URL = "https://connect.composio.dev/mcp";
const COMPOSIO_API_BASE = "https://backend.composio.dev";
export const COMPOSIO_PROXY_ORIGINS: ReadonlySet<string> = new Set([
  new URL(COMPOSIO_MCP_URL).origin,
  "https://login.composio.dev",
  COMPOSIO_API_BASE,
]);
const COMPOSIO_OAUTH_SCOPES = ["openid", "profile", "email", "offline_access"];
const COMPOSIO_VAULT_PROVIDER = "composio";
const COMPOSIO_TOOLKITS_VAULT_NAMESPACE = "composio_toolkits";

function managedUrl(raw: string) {
  const url = URL.parse(raw);
  return (
    !!url &&
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.port &&
    (url.hostname === "composio.dev" || url.hostname.endsWith(".composio.dev"))
  );
}

export interface ComposioCatalogApp {
  slug: string;
  name: string;
  category: ComposioToolkitCategory;
  description: string;
  descriptionZh: string;
  iconRef: string;
  popular: boolean;
}

export const COMPOSIO_POPULAR_TOOLKITS: readonly ComposioCatalogApp[] = [
  {
    slug: "gmail",
    name: "Gmail",
    category: "google",
    description: "Read, search, draft, and send emails across your Gmail inbox",
    descriptionZh: "读取、检索、起草并发送 Gmail 邮件，支持日常收件箱摘要",
    iconRef: "gmail",
    popular: true,
  },
  {
    slug: "googlecalendar",
    name: "Google Calendar",
    category: "google",
    description: "Check availability, read events, and schedule calendar reminders",
    descriptionZh: "查看日程空闲时段、读取会议安排并创建日历提醒",
    iconRef: "google-calendar",
    popular: true,
  },
  {
    slug: "googledrive",
    name: "Google Drive",
    category: "google",
    description: "Search, read, and organize files and folders in Google Drive",
    descriptionZh: "检索、读取并整理 Google Drive 中的文档与文件夹",
    iconRef: "google-drive",
    popular: true,
  },
  {
    slug: "googledocs",
    name: "Google Docs",
    category: "google",
    description: "Create, read, and update collaborative Google Docs",
    descriptionZh: "创建、阅读并编辑 Google Docs 在线文档",
    iconRef: "google-docs",
    popular: false,
  },
  {
    slug: "googlesheets",
    name: "Google Sheets",
    category: "google",
    description: "Read ranges, update rows, and analyze spreadsheets in Google Sheets",
    descriptionZh: "读写表格数据、追加行并分析 Google Sheets 电子表格",
    iconRef: "google-sheets",
    popular: false,
  },
  {
    slug: "slack",
    name: "Slack",
    category: "communication",
    description: "Read channels, summarize threads, and post workspace updates",
    descriptionZh: "读取频道消息、汇总讨论串并发送工作区动态",
    iconRef: "slack",
    popular: true,
  },
  {
    slug: "github",
    name: "GitHub",
    category: "dev",
    description: "Manage issues, pull requests, branches, code search, and Actions",
    descriptionZh: "管理 GitHub Issue、PR、分支、代码检索与 Actions 状态",
    iconRef: "github",
    popular: true,
  },
  {
    slug: "notion",
    name: "Notion",
    category: "productivity",
    description: "Search, read, and update Notion pages, wikis, and databases",
    descriptionZh: "检索、读取并更新 Notion 页面、知识库与数据库",
    iconRef: "notion",
    popular: true,
  },
  {
    slug: "linear",
    name: "Linear",
    category: "productivity",
    description: "Track Linear issues, cycles, projects, and triage comments",
    descriptionZh: "追踪 Linear 需求、迭代周期、项目进度与评论分诊",
    iconRef: "linear",
    popular: true,
  },
  {
    slug: "jira",
    name: "Jira",
    category: "productivity",
    description: "Search, create, and transition Jira tickets and sprint boards",
    descriptionZh: "查询、创建与流转 Jira 工单及迭代看板",
    iconRef: "jira",
    popular: false,
  },
  {
    slug: "figma",
    name: "Figma",
    category: "design",
    description: "Inspect Figma files, components, design tokens, and comments",
    descriptionZh: "查看 Figma 设计稿、组件、设计 Token 与评论反馈",
    iconRef: "figma",
    popular: false,
  },
  {
    slug: "outlook",
    name: "Microsoft Outlook",
    category: "communication",
    description: "Read and send Outlook email and manage Microsoft 365 calendars",
    descriptionZh: "收发 Outlook 邮件并管理 Microsoft 365 日历日程",
    iconRef: "outlook",
    popular: false,
  },
  {
    slug: "discord",
    name: "Discord",
    category: "communication",
    description: "Read server channels and post concise updates to Discord",
    descriptionZh: "查看 Discord 服务器频道消息并发布简要同步",
    iconRef: "discord",
    popular: false,
  },
  {
    slug: "asana",
    name: "Asana",
    category: "productivity",
    description: "Manage Asana tasks, sections, deadlines, and team workloads",
    descriptionZh: "管理 Asana 任务、分组、截止日期与团队排期",
    iconRef: "asana",
    popular: false,
  },
  {
    slug: "hubspot",
    name: "HubSpot",
    category: "crm",
    description: "Query and update HubSpot contacts, deals, companies, and notes",
    descriptionZh: "查询并更新 HubSpot 联系人、商机、客户与跟进记录",
    iconRef: "hubspot",
    popular: false,
  },
  {
    slug: "twitter",
    name: "X (Twitter)",
    category: "communication",
    description: "Search posts, monitor mentions, and draft updates on X",
    descriptionZh: "检索动态、关注提及并起草 X 平台内容",
    iconRef: "twitter",
    popular: false,
  },
  {
    slug: "microsoft_teams",
    name: "Microsoft Teams",
    category: "communication",
    description: "Read Teams channels, summarize chats, and post team updates",
    descriptionZh: "读取 Microsoft Teams 频道与聊天记录，汇总讨论并发送团队同步",
    iconRef: "microsoft-teams",
    popular: false,
  },
  {
    slug: "telegram",
    name: "Telegram",
    category: "communication",
    description: "Send messages, read updates, and automate Telegram chats and channels",
    descriptionZh: "收发 Telegram 消息、读取频道更新并协助群组通知",
    iconRef: "telegram",
    popular: false,
  },
  {
    slug: "whatsapp",
    name: "WhatsApp",
    category: "communication",
    description: "Send messages, manage templates, and follow up on WhatsApp conversations",
    descriptionZh: "发送 WhatsApp 消息、管理模板并跟进客户对话",
    iconRef: "whatsapp",
    popular: false,
  },
  {
    slug: "zoom",
    name: "Zoom",
    category: "communication",
    description: "Create Zoom meetings, inspect schedules, and retrieve recordings",
    descriptionZh: "创建 Zoom 会议、查询日程安排并获取会议录制记录",
    iconRef: "zoom",
    popular: false,
  },
  {
    slug: "confluence",
    name: "Confluence",
    category: "productivity",
    description: "Search, read, and update Confluence spaces, pages, and team docs",
    descriptionZh: "检索、阅读并更新 Confluence 空间、页面与团队知识库",
    iconRef: "confluence",
    popular: false,
  },
  {
    slug: "airtable",
    name: "Airtable",
    category: "productivity",
    description: "Query bases, update records, and manage structured Airtable tables",
    descriptionZh: "查询 Airtable 数据表、创建或更新记录并管理结构化视图",
    iconRef: "airtable",
    popular: false,
  },
  {
    slug: "trello",
    name: "Trello",
    category: "productivity",
    description: "Manage Trello boards, lists, cards, checklists, and labels",
    descriptionZh: "管理 Trello 看板、列表、任务卡片、检查清单与标签",
    iconRef: "trello",
    popular: false,
  },
  {
    slug: "dropbox",
    name: "Dropbox",
    category: "productivity",
    description: "Search, read, upload, and organize files in Dropbox folders",
    descriptionZh: "检索、读取、上传并整理 Dropbox 云端文件与目录",
    iconRef: "dropbox",
    popular: false,
  },
  {
    slug: "onedrive",
    name: "OneDrive",
    category: "productivity",
    description: "Browse, search, and manage Microsoft OneDrive files and shared folders",
    descriptionZh: "浏览、搜索并管理 Microsoft OneDrive 文档与共享文件夹",
    iconRef: "onedrive",
    popular: false,
  },
  {
    slug: "calendly",
    name: "Calendly",
    category: "productivity",
    description: "Inspect scheduled Calendly events, invitees, and booking links",
    descriptionZh: "查看 Calendly 预约日程、受邀者信息与会议预约链接",
    iconRef: "calendly",
    popular: false,
  },
  {
    slug: "loom",
    name: "Loom",
    category: "productivity",
    description: "Search Loom videos, read transcripts, and share async walkthroughs",
    descriptionZh: "检索 Loom 录屏视频、读取转写字幕并分享异步演示",
    iconRef: "loom",
    popular: false,
  },
  {
    slug: "gitlab",
    name: "GitLab",
    category: "dev",
    description: "Manage GitLab projects, merge requests, pipelines, and issues",
    descriptionZh: "管理 GitLab 项目、合并请求、CI/CD 流水线与工单",
    iconRef: "gitlab",
    popular: false,
  },
  {
    slug: "bitbucket",
    name: "Bitbucket",
    category: "dev",
    description: "Inspect Bitbucket repositories, pull requests, branches, and commits",
    descriptionZh: "查看 Bitbucket 代码仓库、Pull Request、分支与提交记录",
    iconRef: "bitbucket",
    popular: false,
  },
  {
    slug: "sentry",
    name: "Sentry",
    category: "dev",
    description: "Query Sentry errors, stack traces, releases, and performance alerts",
    descriptionZh: "查询 Sentry 线上报错、调用栈追踪、发布版本与性能告警",
    iconRef: "sentry",
    popular: false,
  },
  {
    slug: "vercel",
    name: "Vercel",
    category: "dev",
    description: "Inspect Vercel deployments, projects, domains, and build status",
    descriptionZh: "查看 Vercel 部署记录、项目配置、域名与构建状态",
    iconRef: "vercel",
    popular: false,
  },
  {
    slug: "supabase",
    name: "Supabase",
    category: "dev",
    description: "Manage Supabase projects, Postgres databases, auth, and edge functions",
    descriptionZh: "管理 Supabase 项目、Postgres 数据库、鉴权与边缘函数",
    iconRef: "supabase",
    popular: false,
  },
  {
    slug: "posthog",
    name: "PostHog",
    category: "dev",
    description: "Query PostHog product analytics, feature flags, and session insights",
    descriptionZh: "查询 PostHog 产品分析、特性开关与用户行为洞察",
    iconRef: "posthog",
    popular: false,
  },
  {
    slug: "miro",
    name: "Miro",
    category: "design",
    description: "Read and organize Miro boards, sticky notes, frames, and diagrams",
    descriptionZh: "读取并整理 Miro 白板、便签、画框与协作流程图",
    iconRef: "miro",
    popular: false,
  },
  {
    slug: "canva",
    name: "Canva",
    category: "design",
    description: "Browse Canva designs, brand assets, folders, and export drafts",
    descriptionZh: "浏览 Canva 设计稿、品牌素材与文件夹并导出作品",
    iconRef: "canva",
    popular: false,
  },
  {
    slug: "salesforce",
    name: "Salesforce",
    category: "crm",
    description: "Search and update Salesforce leads, accounts, opportunities, and cases",
    descriptionZh: "检索并更新 Salesforce 线索、客户、商机与服务工单",
    iconRef: "salesforce",
    popular: false,
  },
  {
    slug: "zendesk",
    name: "Zendesk",
    category: "crm",
    description: "Triage Zendesk support tickets, customer replies, and help center articles",
    descriptionZh: "处理 Zendesk 客服工单、客户回复与帮助中心文档",
    iconRef: "zendesk",
    popular: false,
  },
  {
    slug: "intercom",
    name: "Intercom",
    category: "crm",
    description: "Search Intercom conversations, customer profiles, and support threads",
    descriptionZh: "检索 Intercom 客户对话、用户画像与在线支持记录",
    iconRef: "intercom",
    popular: false,
  },
  {
    slug: "shopify",
    name: "Shopify",
    category: "crm",
    description: "Inspect Shopify orders, products, inventory, and customer profiles",
    descriptionZh: "查询 Shopify 订单、商品目录、库存与客户资料",
    iconRef: "shopify",
    popular: false,
  },
  {
    slug: "stripe",
    name: "Stripe",
    category: "crm",
    description: "Query Stripe customers, invoices, subscriptions, and payment events",
    descriptionZh: "查询 Stripe 客户、账单、订阅状态与收款记录",
    iconRef: "stripe",
    popular: false,
  },
  {
    slug: "mailchimp",
    name: "Mailchimp",
    category: "crm",
    description: "Manage Mailchimp audiences, subscriber lists, and email campaigns",
    descriptionZh: "管理 Mailchimp 订阅受众、联系人列表与营销邮件活动",
    iconRef: "mailchimp",
    popular: false,
  },
  {
    slug: "youtube",
    name: "YouTube",
    category: "other",
    description: "Search YouTube videos, inspect channels, playlists, and analytics",
    descriptionZh: "搜索 YouTube 视频、查看频道播放列表与数据表现",
    iconRef: "youtube",
    popular: false,
  },
  {
    slug: "reddit",
    name: "Reddit",
    category: "other",
    description: "Browse subreddits, search discussions, and summarize Reddit threads",
    descriptionZh: "浏览 Reddit 版块、检索社区讨论并汇总热门帖文",
    iconRef: "reddit",
    popular: false,
  },
  {
    slug: "linkedin",
    name: "LinkedIn",
    category: "other",
    description: "Read profile updates, company posts, and draft LinkedIn content",
    descriptionZh: "读取 LinkedIn 职业动态与公司主页并起草分享内容",
    iconRef: "linkedin",
    popular: false,
  },
];

interface CachedToolkitState {
  status: ComposioToolkitStatus;
  accountLabel?: string | null;
  updatedAt: number;
}

export interface ComposioServiceDeps {
  repo: CommandStore;
  vault: SecretVault;
  mcpOAuth: McpOAuthService;
  mcpHealth: McpHealthService;
  hostId: string;
  onLibraryChanged?: () => void;
  /** Default Workbench executor targets applied when none are explicitly passed so Composio works everywhere. */
  defaultTargets?: () => LibraryTarget[];
  bindToCompanion?: (entryId: string, companionId: string | null, target: "host_shared" | "companion_scoped") => void;
  fetchImpl?: typeof fetch;
  connectMcpImpl?: typeof connectMcpServer;
  now?: () => number;
}

function normalizeToolkitSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]/g, "");
}

function extractUrlFromText(text: string): string | null {
  const directComposio = /https:\/\/(?:connect|backend|app|platform)\.composio\.dev\/[^\s)"'<>]+/i.exec(text);
  if (directComposio?.[0]) return directComposio[0].replace(/[.,;!?]+$/, "");
  const generic = /https?:\/\/[^\s)"'<>]+/i.exec(text);
  if (generic?.[0]) return generic[0].replace(/[.,;!?]+$/, "");
  return null;
}

function extractToolText(result: { content: readonly { type: string; text?: string | undefined }[] }): string {
  return result.content
    .map((block) => (typeof block.text === "string" ? block.text : ""))
    .filter(Boolean)
    .join("\n");
}

function parseManageConnectionsPayload(rawText: string, slug: string, batch = false) {
  const pending = { status: "pending" as const, redirectUrl: null };
  const connected = { status: "connected" as const, redirectUrl: null };
  let payload: unknown;
  try {
    payload = JSON.parse(rawText);
  } catch {
    // Free text cannot identify individual members of a batch.
    if (batch) return pending;
    const redirectUrl = extractUrlFromText(rawText);
    if (redirectUrl) return { ...pending, redirectUrl };
    return /^(?:active|already connected|connected successfully)[.!]?$/i.test(rawText.trim()) ? connected : pending;
  }
  const record = (value: unknown) => (value && typeof value === "object" ? (value as Record<string, unknown>) : {});
  const root = record(payload);
  const data = record(root.data);
  const candidates = [
    payload,
    root.data,
    root.results,
    root.connections,
    root.items,
    data.results,
    data.connections,
    data.items,
  ];
  for (const candidate of candidates) {
    const group = record(candidate);
    const keyed = group[slug] ?? group[slug.toUpperCase()];
    for (const item of Array.isArray(candidate) ? candidate : [keyed ?? candidate]) {
      const row = record(item);
      const name = String(record(row.toolkit).slug ?? row.toolkit ?? row.app ?? row.slug ?? "").toLowerCase();
      if (name ? name !== slug : !keyed && (batch || (Array.isArray(candidate) && candidate.length > 1))) continue;
      const state = String(row.status ?? "").toUpperCase();
      if (state === "ACTIVE" || state === "CONNECTED") return connected;
      const url = row.redirect_url ?? row.redirectUrl ?? row.connect_link ?? row.auth_url ?? row.url;
      if (typeof url === "string" && /^https?:\/\//i.test(url)) return { ...pending, redirectUrl: url };
    }
  }
  return pending;
}

export class ComposioService {
  readonly #deps: ComposioServiceDeps;
  readonly #fetch: typeof fetch;
  readonly #connectMcp: typeof connectMcpServer;
  readonly #now: () => number;
  readonly #toolkitStates = new Map<string, CachedToolkitState>();
  #lastCheckedAt: number | null = null;
  #attempt = 0;
  #refresh = 0;
  #needsSignIn = false;
  #pending: { entryId: string; flowId: string } | null = null;
  #cacheOwner: string | null = null;

  private nextAttempt() {
    if (this.#pending) this.#deps.mcpOAuth.cancelSignIn(this.#pending.entryId, this.#pending.flowId);
    this.#pending = null;
    return ++this.#attempt;
  }

  private authentication(entry: LibraryEntry | null) {
    if (!entry || entry.resource.kind !== "mcp" || entry.resource.server.transport === "stdio") return null;
    // A missing refresh token or a temporary provider failure must never switch identities.
    const account = this.#deps.mcpOAuth.listAccounts(entry.id).find((a) => a.active);
    if (account || entry.resource.server.oauth) {
      if (!account || account.expired) return null;
      return { mode: "oauth" as const, account, owner: JSON.stringify([entry.id, "oauth", account.id]) };
    }
    const api = this.getApiKeyInfo(entry);
    if (!api.credentialId || !api.apiKey) return null;
    const cred = this.#deps.repo.vaultCredential(api.credentialId);
    return {
      mode: "api_key" as const,
      apiKey: api.apiKey,
      userId: api.userId,
      owner: JSON.stringify([
        entry.id,
        "api_key",
        api.credentialId,
        cred?.configRevision ?? cred?.updatedAt,
        api.userId,
      ]),
    };
  }

  private checkOwner(entry: LibraryEntry | null, auth = this.authentication(entry)) {
    const owner = auth?.owner ?? null;
    if (this.#cacheOwner !== owner) {
      this.#toolkitStates.clear();
      this.#lastCheckedAt = null;
      this.#cacheOwner = owner;
      this.#needsSignIn = false;
    }
    return owner;
  }

  private validateResult(entry: LibraryEntry, owner: string | null) {
    const live = this.findEntry();
    if (
      !owner ||
      live?.id !== entry.id ||
      live.revision !== entry.revision ||
      live.disabled ||
      live.offHere ||
      this.authentication(live)?.owner !== owner
    )
      throw new Error("Connector changed. Check the current account and try again.");
  }

  private async requestWithKey(entryId: string, check: () => void, url: string, init: RequestInit) {
    check();
    const response = await this.#fetch(url, init).catch(() => null);
    check();
    if (!response) throw new Error("Composio did not respond. Check the connection and app status.");
    if (response.status === 401 || response.status === 403) {
      this.#needsSignIn = true;
      this.#toolkitStates.clear();
      this.#lastCheckedAt = this.#now();
      this.#persistToolkitStates();
      this.#deps.mcpHealth.invalidate(entryId);
      await response.body?.cancel().catch(() => undefined);
      throw new Error("Composio rejected the connection. Sign in again.");
    }
    return response;
  }

  private oauthError(error: unknown): Error {
    if (error instanceof McpHttpError) {
      if (error.status === 401) return new Error("Composio rejected the connection. Sign in again.");
      return new Error(`Composio request failed (HTTP ${error.status})`);
    }
    return new Error("Composio could not confirm the app status. Check the connection and try again.");
  }

  constructor(deps: ComposioServiceDeps) {
    this.#deps = deps;
    this.#fetch = deps.fetchImpl ?? fetch;
    this.#connectMcp = deps.connectMcpImpl ?? connectMcpServer;
    this.#now = deps.now ?? (() => Date.now());
    this.#hydrateToolkitStates();
  }

  #hydrateToolkitStates(): void {
    try {
      const raw = this.#deps.vault.readInternalSecret(COMPOSIO_TOOLKITS_VAULT_NAMESPACE, this.#deps.hostId);
      if (!raw) return;
      const parsed = JSON.parse(raw) as {
        owner?: string;
        needsSignIn?: boolean;
        checkedAt?: number | null;
        toolkits?: Record<string, { status?: ComposioToolkitStatus; accountLabel?: string | null; updatedAt?: number }>;
      };
      if (!parsed.owner || this.checkOwner(this.findEntry()) !== parsed.owner) return;
      this.#needsSignIn = parsed.needsSignIn === true;
      if (typeof parsed.checkedAt === "number") this.#lastCheckedAt = parsed.checkedAt;
      if (parsed.toolkits && typeof parsed.toolkits === "object") {
        for (const [slug, state] of Object.entries(parsed.toolkits)) {
          const clean = normalizeToolkitSlug(slug);
          if (!clean || !state?.status) continue;
          this.#toolkitStates.set(clean, {
            status: state.status,
            ...(state.accountLabel ? { accountLabel: state.accountLabel } : {}),
            updatedAt: typeof state.updatedAt === "number" ? state.updatedAt : this.#now(),
          });
        }
      }
    } catch {
      // Corrupt cache — start clean without breaking startup
    }
  }

  #persistToolkitStates(): void {
    try {
      if (!this.#needsSignIn && this.#toolkitStates.size === 0) {
        this.#deps.vault.setInternalSecret(COMPOSIO_TOOLKITS_VAULT_NAMESPACE, this.#deps.hostId, null);
        return;
      }
      const toolkits: Record<string, CachedToolkitState> = {};
      for (const [slug, state] of this.#toolkitStates) {
        toolkits[slug] = state;
      }
      this.#deps.vault.setInternalSecret(
        COMPOSIO_TOOLKITS_VAULT_NAMESPACE,
        this.#deps.hostId,
        JSON.stringify({
          owner: this.#cacheOwner,
          needsSignIn: this.#needsSignIn,
          checkedAt: this.#lastCheckedAt,
          toolkits,
        }),
      );
    } catch {
      // Non-fatal persistence failure
    }
  }

  findEntry(): LibraryEntry | null {
    return (
      this.#deps.repo
        .library()
        .find(
          (e) =>
            e.resource.kind === "mcp" &&
            e.resource.server.transport !== "stdio" &&
            managedUrl(e.resource.server.url) &&
            (e.resource.name === COMPOSIO_ENTRY_NAME ||
              e.resource.server.url === COMPOSIO_MCP_URL ||
              (e.origin?.kind === "market" && e.origin.packageId === "featured:composio")),
        ) ?? null
    );
  }

  private getApiKeyInfo(entry: LibraryEntry | null): {
    apiKey: string | null;
    credentialId: string | null;
    userId: string;
  } {
    const defaultUserId = `ramulus-${this.#deps.hostId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12) || "local"}`;
    if (entry && entry.resource.kind === "mcp" && entry.resource.server.transport !== "stdio") {
      const credentialId =
        entry.resource.server.headers?.find((h) => h.credentialId && /^(x-api-key|x-consumer-api-key)$/i.test(h.name))
          ?.credentialId ?? entry.resource.server.bearerCredentialId;
      if (credentialId) {
        const credential = this.#deps.repo.vaultCredential(credentialId);
        if (credential?.kind === "mcp_secret" && credential.provider === COMPOSIO_VAULT_PROVIDER) {
          const rec = this.#deps.vault.readSecrets(credentialId);
          return {
            apiKey: rec?.secrets.apiKey ?? rec?.secrets.bearerToken ?? null,
            credentialId,
            userId: rec?.metadata?.userId || defaultUserId,
          };
        }
      }
    }
    return { apiKey: null, credentialId: null, userId: defaultUserId };
  }

  private buildToolkitList(active = true): ComposioToolkitItem[] {
    const items: ComposioToolkitItem[] = [];
    const seen = new Set<string>();
    for (const app of COMPOSIO_POPULAR_TOOLKITS) {
      seen.add(app.slug);
      const cached = active ? this.#toolkitStates.get(app.slug) : undefined;
      items.push({
        slug: app.slug,
        name: app.name,
        category: app.category,
        description: app.description,
        descriptionZh: app.descriptionZh,
        iconRef: app.iconRef,
        status: cached?.status ?? "disconnected",
        ...(cached?.accountLabel ? { accountLabel: cached.accountLabel } : {}),
        popular: app.popular,
      });
    }
    if (!active) return items;
    // Include any dynamically connected custom toolkits beyond the popular list
    for (const [slug, state] of this.#toolkitStates) {
      if (seen.has(slug) || state.status === "disconnected") continue;
      items.push({
        slug,
        name: slug.charAt(0).toUpperCase() + slug.slice(1),
        category: "other",
        description: `Connected via Composio (${slug})`,
        descriptionZh: `已通过 Composio 连接 (${slug})`,
        iconRef: slug,
        status: state.status,
        ...(state.accountLabel ? { accountLabel: state.accountLabel } : {}),
        popular: false,
      });
    }
    return items;
  }

  async status(options?: { refresh?: boolean }): Promise<ComposioStatus> {
    const entry = this.findEntry();
    const auth = this.authentication(entry);
    this.checkOwner(entry, auth);
    if (!entry || entry.disabled || entry.offHere) {
      const toolkits = this.buildToolkitList(false);
      return {
        disabled: !!entry?.disabled,
        offHere: !!entry?.offHere,
        connected: false,
        mode: null,
        entryId: entry?.id ?? null,
        accountLabel: null,
        accountEmail: null,
        toolCount: 0,
        healthStatus: "unchecked",
        error: null,
        toolkits,
        connectedCount: 0,
        checkedAt: this.#lastCheckedAt,
      };
    }

    const activeOAuth = auth?.mode === "oauth" ? auth.account : null;
    const mode = auth?.mode ?? null;
    const connected = mode !== null && !this.#needsSignIn;

    if (options?.refresh && connected) return this.refreshApps();

    const health = this.#deps.mcpHealth.getAllHealth().find((h) => h.entryId === entry.id);
    const toolkits = this.buildToolkitList(connected);
    const connectedCount = toolkits.filter((tk) => tk.status === "connected").length;

    return {
      disabled: false,
      offHere: false,
      connected,
      mode,
      entryId: entry.id,
      accountLabel:
        mode === "oauth" ? (activeOAuth?.label ?? "Composio") : mode === "api_key" ? "Composio API Key" : null,
      accountEmail: mode === "oauth" ? (activeOAuth?.email ?? null) : null,
      toolCount: connected ? (health?.enabledToolNames?.length ?? 0) : 0,
      healthStatus: connected ? (health?.status ?? "unchecked") : "needs_auth",
      error: health?.error ?? null,
      toolkits,
      connectedCount,
      checkedAt: this.#lastCheckedAt ?? health?.checkedAt ?? null,
    };
  }

  private prepareEntry(
    server: LibraryMcp,
    options?: {
      targets?: readonly LibraryTarget[] | undefined;
      replaceGlobalTargets?: boolean | undefined;
      note?: string;
    },
  ): LibraryEntry {
    const now = this.#now();
    const existing = this.findEntry();
    const mergedTargets = (prev: readonly LibraryTarget[], incoming?: readonly LibraryTarget[]): LibraryTarget[] => {
      if (options?.replaceGlobalTargets && incoming) {
        const globals = incoming
          .filter((item) => item.workspaceId === null)
          .map(
            (target) =>
              prev.find((t) => t.workspaceId === null && t.executor === target.executor && t.mode !== "disable") ??
              target,
          );
        return [...prev.filter((item) => item.workspaceId !== null), ...globals];
      }
      if (!incoming?.length) return [...prev];
      const out = [...prev];
      for (const t of incoming) {
        const idx = out.findIndex(
          (x) => (x.workspaceId ?? null) === (t.workspaceId ?? null) && x.executor === t.executor,
        );
        if (idx >= 0) out[idx] = t;
        else out.push(t);
      }
      return out;
    };

    if (existing && existing.resource.kind === "mcp") {
      const updated: LibraryEntry = {
        ...existing,
        revision: existing.revision + 1,
        updatedAt: now,
        disabled: false,
        offHere: false,
        note: options?.note ?? existing.note ?? "Connect 1,000+ SaaS apps (Gmail, Calendar, Slack, Notion, GitHub)",
        resource: {
          kind: "mcp",
          name: existing.resource.name,
          server,
        },
        targets: mergedTargets(existing.targets, options?.targets),
      };
      return updated;
    }

    const created: LibraryEntry = {
      id: newId("lib"),
      revision: 1,
      createdAt: now,
      updatedAt: now,
      note: options?.note ?? "Connect 1,000+ SaaS apps (Gmail, Calendar, Slack, Notion, GitHub)",
      origin: { kind: "market", registry: "ramulus-connectors", packageId: "featured:composio", url: COMPOSIO_MCP_URL },
      resource: {
        kind: "mcp",
        name: COMPOSIO_ENTRY_NAME,
        server,
      },
      targets: options?.targets ? [...options.targets] : [],
    };
    return created;
  }

  private checkAssignment(options?: ComposioOAuthInput) {
    for (const target of options?.targets ?? []) {
      if (target.workspaceId !== null && !this.#deps.repo.workspace(target.workspaceId))
        throw new Error("The selected workspace no longer exists");
      if (target.pinnedRevision) {
        const entry = this.findEntry();
        if (
          !entry ||
          (entry.revision !== target.pinnedRevision &&
            !this.#deps.repo.libraryEntryRevision(entry.id, target.pinnedRevision))
        )
          throw new Error("The selected connector revision is unavailable");
      }
    }
    if (options?.companionTarget === "companion_scoped") {
      const companion = options.companionId && this.#deps.repo.companion(options.companionId);
      if (!companion || companion.status === "archived" || !this.#deps.bindToCompanion)
        throw new Error("The selected Companion is unavailable");
    }
  }

  private publishEntry(entry: LibraryEntry, options?: ComposioOAuthInput) {
    this.#deps.repo.write(() => {
      this.checkAssignment(options);
      this.#deps.repo.saveLibraryEntry(entry);
      if (options?.companionTarget !== "none" && this.#deps.bindToCompanion) {
        const target = options?.companionTarget ?? "host_shared";
        this.#deps.bindToCompanion(
          entry.id,
          target === "companion_scoped" ? (options?.companionId ?? null) : null,
          target,
        );
      }
      this.#deps.repo.afterCommit(() => {
        this.#deps.mcpHealth.invalidate(entry.id);
        this.#deps.onLibraryChanged?.();
      });
    });
  }

  /** Zero-config 1-click OAuth connection via https://connect.composio.dev/mcp (PKCE + DCR). */
  async connectOAuth(options?: ComposioOAuthInput): Promise<ComposioConnectOAuthResult> {
    const server: LibraryMcp = {
      transport: "http",
      url: COMPOSIO_MCP_URL,
      bearerTokenEnv: null,
      oauth: { mode: "auto", scopes: [...COMPOSIO_OAUTH_SCOPES] },
    };
    this.checkAssignment(options);
    const effectiveTargets = options?.targets ?? this.#deps.defaultTargets?.();
    const before = this.findEntry();
    const attempt = this.nextAttempt();
    const entry = this.prepareEntry(server, {
      targets: effectiveTargets,
      replaceGlobalTargets: options?.replaceGlobalTargets,
    });
    const current = () => {
      const live = this.findEntry();
      return this.#attempt === attempt && live?.id === before?.id && live?.revision === before?.revision;
    };
    const flow = await this.#deps.mcpOAuth.startSignIn(entry, options?.label, {
      current,
      commit: () => this.publishEntry(entry, options),
    });
    if (!current()) {
      this.#deps.mcpOAuth.cancelSignIn(entry.id, flow.flowId);
      throw new Error("Connector changed during sign-in. Review the current settings.");
    }
    this.#pending = { entryId: entry.id, flowId: flow.flowId };
    return {
      entryId: entry.id,
      ...flow,
    };
  }

  /** Advanced BYO Composio API Key flow: validates key, stores encrypted in Host Vault, configures Tool Router MCP. */
  async connectApiKey(input: ComposioApiKeyInput): Promise<ComposioStatus> {
    this.checkAssignment(input);
    const before = this.findEntry();
    const attempt = this.nextAttempt();
    const apiKey = input.apiKey.trim();
    if (!apiKey) throw new Error("Composio API key is required");
    const defaultUserId = `ramulus-${this.#deps.hostId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12) || "local"}`;
    const userId = input.userId?.trim() || defaultUserId;

    // Try creating a Composio Tool Router session to validate the key and obtain a dedicated MCP endpoint
    let mcpUrl = COMPOSIO_MCP_URL;
    let headerName = "x-consumer-api-key";
    const extraHeaders: Array<{ name: string; value: string; credentialId?: string }> = [];
    let verified = false;
    try {
      const sessionRes = await this.#fetch(`${COMPOSIO_API_BASE}/api/v3.1/tool_router/session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "x-api-key": apiKey,
        },
        body: JSON.stringify({ user_id: userId }),
        signal: AbortSignal.timeout(12_000),
      });
      if (sessionRes.status === 401 || sessionRes.status === 403) {
        throw new Error("Invalid Composio API key — please check the key from app.composio.dev");
      }
      if (sessionRes.ok) {
        const json = (await sessionRes.json().catch(() => ({}))) as {
          mcp?: { url?: string; headers?: Record<string, string> };
        };
        if (json.mcp?.url && managedUrl(json.mcp.url)) {
          verified = true;
          mcpUrl = json.mcp.url;
          headerName = "x-api-key";
          for (const [k, v] of Object.entries(json.mcp.headers ?? {})) {
            if (/^(x-api-key|authorization|x-consumer-api-key)$/i.test(k) || String(v).includes(apiKey)) continue;
            extraHeaders.push({ name: k, value: String(v) });
          }
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("Invalid Composio API key")) throw err;
    }
    if (!verified) {
      // Network hiccup or older API shape — verify with connected_accounts endpoint before proceeding
      const checkRes = await this.#fetch(`${COMPOSIO_API_BASE}/api/v3/connected_accounts?limit=1`, {
        headers: { Accept: "application/json", "x-api-key": apiKey },
        signal: AbortSignal.timeout(10_000),
      }).catch(() => null);
      if (checkRes && (checkRes.status === 401 || checkRes.status === 403)) {
        throw new Error("Invalid Composio API key — please check the key from app.composio.dev");
      }
      if (!checkRes?.ok || !Array.isArray((await checkRes.json().catch(() => null))?.items))
        throw new Error("Composio could not verify this key. Check the connection and retry.");
    }
    const current = this.findEntry();
    if (attempt !== this.#attempt || before?.id !== current?.id || before?.revision !== current?.revision)
      throw new Error("Connector changed during verification. Review the current settings.");

    // The credential, assignment and previous OAuth selection must survive a rejected reconnect together.
    const committed = this.#deps.vault.publishWithSecrets(() => {
      const existingCred = this.#deps.vault
        .list()
        .find(
          (c) =>
            c.kind === "mcp_secret" &&
            c.provider === COMPOSIO_VAULT_PROVIDER &&
            (this.#deps.vault.readSecrets(c.id)?.metadata?.userId ?? defaultUserId) === userId,
        );
      let credentialId: string;
      if (existingCred) {
        this.#deps.vault.update(existingCred.id, {
          label: "Composio API Key",
          secrets: { apiKey },
        });
        credentialId = existingCred.id;
      } else {
        const created = this.#deps.vault.create({
          label: "Composio API Key",
          kind: "mcp_secret",
          provider: COMPOSIO_VAULT_PROVIDER,
          secrets: { apiKey },
          metadata: { userId },
        });
        credentialId = created.id;
      }

      const server: LibraryMcp = {
        transport: "http",
        url: mcpUrl,
        bearerTokenEnv: null,
        headers: [{ name: headerName, value: "", credentialId }, ...extraHeaders],
      };
      const effectiveTargets = input.targets ?? this.#deps.defaultTargets?.();
      const entry = this.prepareEntry(server, {
        targets: effectiveTargets,
        replaceGlobalTargets: input.replaceGlobalTargets,
      });
      this.#deps.mcpOAuth.clearAccounts(entry.id);
      this.publishEntry(entry, input);
      return entry;
    });
    const owner = this.checkOwner(committed);
    this.#needsSignIn = false;
    await this.refreshApps().catch(() => undefined);
    this.validateResult(committed, owner);
    if (this.#needsSignIn) throw new Error("Composio rejected the connection. Sign in again.");
    void this.#deps.mcpHealth.checkOne(committed.id).catch(() => undefined);
    return this.status();
  }

  async disconnect(options?: { removeEntry?: boolean | undefined }): Promise<ComposioStatus> {
    this.nextAttempt();
    const entry = this.findEntry();
    if (entry) {
      this.#deps.vault.publishWithSecrets(() => {
        this.#deps.mcpOAuth.clearAccounts(entry.id);
        if (options?.removeEntry) {
          this.#deps.repo.deleteLibraryEntry(entry.id);
        } else if (entry.resource.kind === "mcp") {
          // Strip API key header references and revert to clean unauthenticated OAuth config so reconnect is 1 click
          const resetEntry: LibraryEntry = {
            ...entry,
            revision: entry.revision + 1,
            updatedAt: this.#now(),
            disabled: true,
            resource: {
              kind: "mcp",
              name: entry.resource.name,
              server: {
                transport: "http",
                url: COMPOSIO_MCP_URL,
                bearerTokenEnv: null,
                oauth: { mode: "auto", scopes: [...COMPOSIO_OAUTH_SCOPES] },
              },
            },
          };
          this.#deps.repo.saveLibraryEntry(resetEntry);
        }
      });
      this.#deps.mcpHealth.invalidate(entry.id);
      this.#deps.onLibraryChanged?.();
    }
    this.#toolkitStates.clear();
    this.#lastCheckedAt = this.#now();
    this.#persistToolkitStates();
    return this.status();
  }

  /** Initiates a per-app Connect Link (e.g. Gmail, Slack, Calendar) through the signed-in Composio account. */
  async connectApp(toolkitRaw: string, options?: { callbackUrl?: string }): Promise<ComposioConnectAppResult> {
    const slug = normalizeToolkitSlug(toolkitRaw);
    if (!slug) throw new Error("Provide a valid Composio app slug (e.g. gmail, slack, googlecalendar)");

    const entry = this.findEntry();
    if (!entry || entry.resource.kind !== "mcp" || entry.resource.server.transport === "stdio") {
      throw new Error("Connect Composio first before linking individual apps");
    }

    const auth = this.authentication(entry);
    const owner = this.checkOwner(entry, auth);
    if (!auth || this.#needsSignIn) throw new Error("Composio sign-in has expired");
    const check = () => this.validateResult(entry, owner);
    if (auth.mode === "api_key") {
      return this.#connectAppViaRest(entry.id, auth.apiKey, auth.userId, slug, check, options?.callbackUrl);
    }
    const oauthToken = await this.#deps.mcpOAuth.getAccessToken(entry.id, false, entry.resource.server.url);
    check();
    if (!oauthToken) throw new Error("Composio authorization refresh is temporarily unavailable.");
    return this.#connectAppViaMcp(entry.id, entry.resource.server.url, oauthToken, slug, check);
  }

  async #connectAppViaMcp(
    entryId: string,
    url: string,
    token: string,
    slug: string,
    check: () => void,
  ): Promise<ComposioConnectAppResult> {
    let conn: McpServerConnection | null = null;
    try {
      conn = await this.#connectMcp(
        COMPOSIO_ENTRY_NAME,
        { transport: "http", url, headers: { Authorization: `Bearer ${token}` } },
        { timeoutMs: 25_000, httpFetch: this.#deps.mcpOAuth.authorizedHttpFetch(entryId, url, token, this.#fetch) },
      );
      const tools = await conn.listTools();
      const manageTool =
        tools.find((t) => t.name === "COMPOSIO_MANAGE_CONNECTIONS") ??
        tools.find((t) => /manage.*connect|initiate.*connect|connect.*account/i.test(t.name));
      if (!manageTool) {
        throw new Error(
          `Composio MCP connected (${tools.length} tools), but no connection manager tool was exposed; open https://connect.composio.dev to link apps`,
        );
      }

      const props = (manageTool.inputSchema?.properties ?? {}) as Record<string, unknown>;
      const args: Record<string, unknown> =
        "toolkits" in props
          ? { toolkits: [slug] }
          : "toolkit" in props
            ? { toolkit: slug }
            : "apps" in props
              ? { apps: [slug] }
              : { toolkits: [slug] };

      check();
      const result = await conn.callTool(manageTool.name, args);
      check();
      if (result.isError) throw new Error("Composio could not connect the app");
      const text = extractToolText(result);
      const parsed = parseManageConnectionsPayload(text, slug);
      this.#toolkitStates.set(slug, {
        status: parsed.status === "connected" ? "connected" : "pending",
        updatedAt: this.#now(),
      });
      this.#lastCheckedAt = this.#now();
      this.#persistToolkitStates();
      return {
        toolkit: slug,
        status: parsed.status,
        redirectUrl: parsed.redirectUrl,
        message: null,
      };
    } catch (error) {
      throw this.oauthError(error);
    } finally {
      await conn?.close().catch(() => undefined);
    }
  }

  async #connectAppViaRest(
    entryId: string,
    apiKey: string,
    userId: string,
    slug: string,
    check: () => void,
    callbackUrl?: string,
  ): Promise<ComposioConnectAppResult> {
    const authHeaders = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "x-api-key": apiKey,
    };

    // 1. Check if an active connected account already exists for this user + toolkit
    const request = (url: string, init: RequestInit) => this.requestWithKey(entryId, check, url, init);
    const existingRes = await request(
      `${COMPOSIO_API_BASE}/api/v3/connected_accounts?user_ids=${encodeURIComponent(userId)}&toolkit_slugs=${encodeURIComponent(slug)}`,
      { headers: authHeaders, signal: AbortSignal.timeout(10_000) },
    );
    if (existingRes.ok) {
      const data = (await existingRes.json().catch(() => ({}))) as {
        items?: Array<{ status?: string; id?: string }>;
      };
      const active = data.items?.find((i) => String(i.status ?? "").toUpperCase() === "ACTIVE");
      if (active) {
        check();
        this.#toolkitStates.set(slug, { status: "connected", updatedAt: this.#now() });
        this.#lastCheckedAt = this.#now();
        this.#persistToolkitStates();
        return { toolkit: slug, status: "connected", redirectUrl: null, message: null };
      }
    }

    // 2. Try Tool Router session link endpoint first (auto-provisions managed auth config!)
    check();
    const sessionRes = await request(`${COMPOSIO_API_BASE}/api/v3.1/tool_router/session`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ user_id: userId, toolkits: { enable: [slug] } }),
      signal: AbortSignal.timeout(12_000),
    });
    if (sessionRes.ok) {
      const sessJson = (await sessionRes.json().catch(() => ({}))) as { session_id?: string };
      if (sessJson.session_id) {
        check();
        const linkRes = await request(
          `${COMPOSIO_API_BASE}/api/v3.1/tool_router/session/${encodeURIComponent(sessJson.session_id)}/link`,
          {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({
              toolkit: slug,
              ...(callbackUrl ? { callback_url: callbackUrl } : {}),
            }),
            signal: AbortSignal.timeout(12_000),
          },
        );
        if (linkRes.ok) {
          const linkJson = (await linkRes.json().catch(() => ({}))) as {
            redirect_url?: string;
            status?: string;
          };
          check();
          if (linkJson.redirect_url) {
            this.#toolkitStates.set(slug, { status: "pending", updatedAt: this.#now() });
            this.#lastCheckedAt = this.#now();
            this.#persistToolkitStates();
            return { toolkit: slug, status: "pending", redirectUrl: linkJson.redirect_url, message: null };
          }
          if (String(linkJson.status ?? "").toUpperCase() === "ACTIVE") {
            this.#toolkitStates.set(slug, { status: "connected", updatedAt: this.#now() });
            this.#lastCheckedAt = this.#now();
            this.#persistToolkitStates();
            return { toolkit: slug, status: "connected", redirectUrl: null, message: null };
          }
        }
      }
    }

    check();
    // 3. Fallback: look up auth_config for toolkit and request /api/v3/connected_accounts/link
    const cfgRes = await request(
      `${COMPOSIO_API_BASE}/api/v3/auth_configs?toolkit_slug=${encodeURIComponent(slug)}&limit=5`,
      { headers: authHeaders, signal: AbortSignal.timeout(10_000) },
    );
    let authConfigId: string | null = null;
    if (cfgRes.ok) {
      const cfgJson = (await cfgRes.json().catch(() => ({}))) as { items?: Array<{ id?: string }> };
      authConfigId = cfgJson.items?.[0]?.id ?? null;
    }
    if (!authConfigId) {
      check();
      const createCfg = await request(`${COMPOSIO_API_BASE}/api/v3/auth_configs`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          toolkit: { slug },
          auth_config: { type: "use_composio_managed_auth" },
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (createCfg.ok) {
        const createdJson = (await createCfg.json().catch(() => ({}))) as {
          auth_config?: { id?: string };
          id?: string;
        };
        authConfigId = createdJson.auth_config?.id ?? createdJson.id ?? null;
      }
    }
    if (!authConfigId) {
      throw new Error(`Unable to initialize Composio auth config for "${slug}"`);
    }

    check();
    const linkRes = await request(`${COMPOSIO_API_BASE}/api/v3/connected_accounts/link`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        auth_config_id: authConfigId,
        user_id: userId,
        ...(callbackUrl ? { callback_url: callbackUrl } : {}),
      }),
      signal: AbortSignal.timeout(12_000),
    });
    const linkJson = (await linkRes.json().catch(() => ({}))) as {
      redirect_url?: string;
      message?: string;
      error?: string;
    };
    check();
    if (!linkRes.ok || !linkJson.redirect_url) {
      throw new Error(`Failed to create Composio Connect Link for "${slug}" (HTTP ${linkRes.status})`);
    }
    this.#toolkitStates.set(slug, { status: "pending", updatedAt: this.#now() });
    this.#lastCheckedAt = this.#now();
    this.#persistToolkitStates();
    return {
      toolkit: slug,
      status: "pending",
      redirectUrl: linkJson.redirect_url,
      message: null,
    };
  }

  /** Refreshes per-app connected status from Composio (REST v3 in API Key mode, MCP check in OAuth mode). */
  async refreshApps(toolkits?: readonly string[]): Promise<ComposioStatus> {
    const entry = this.findEntry();
    if (!entry || entry.resource.kind !== "mcp" || entry.resource.server.transport === "stdio") {
      return this.status();
    }

    const auth = this.authentication(entry);
    const owner = this.checkOwner(entry, auth);
    if (!auth || entry.disabled || entry.offHere) return this.status();
    const generation = ++this.#refresh;
    const check = () => {
      this.validateResult(entry, owner);
      if (this.#refresh !== generation) throw new Error("A newer connector refresh superseded this request.");
    };
    if (auth.mode === "api_key") {
      const res = await this.requestWithKey(
        entry.id,
        check,
        `${COMPOSIO_API_BASE}/api/v3/connected_accounts?user_ids=${encodeURIComponent(auth.userId)}&limit=100`,
        {
          headers: { Accept: "application/json", "x-api-key": auth.apiKey },
          signal: AbortSignal.timeout(10_000),
        },
      );
      check();
      if (!res.ok) throw new Error(`Composio refresh failed (HTTP ${res.status})`);
      if (res.ok) {
        const json = (await res.json().catch(() => ({}))) as {
          items?: Array<{
            status?: string;
            toolkit?: { slug?: string } | string;
            alias?: string | null;
          }>;
        };
        check();
        if (!Array.isArray(json.items)) throw new Error("Invalid Composio account response");
        this.#needsSignIn = false;
        this.#toolkitStates.clear();
        const now = this.#now();
        for (const item of json.items ?? []) {
          const rawSlug = typeof item.toolkit === "string" ? item.toolkit : item.toolkit?.slug;
          const slug = rawSlug ? normalizeToolkitSlug(rawSlug) : "";
          if (!slug) continue;
          const st = String(item.status ?? "").toUpperCase();
          const mapped: ComposioToolkitStatus =
            st === "ACTIVE" ? "connected" : st === "INITIATED" || st === "INITIALIZING" ? "pending" : "disconnected";
          const prev = this.#toolkitStates.get(slug);
          if (!prev || mapped === "connected") {
            this.#toolkitStates.set(slug, {
              status: mapped,
              accountLabel: item.alias ?? null,
              updatedAt: now,
            });
          }
        }
        this.#lastCheckedAt = now;
        this.#persistToolkitStates();
      }
      return this.status();
    }

    const oauthToken = await this.#deps.mcpOAuth.getAccessToken(entry.id, false, entry.resource.server.url);
    check();
    if (oauthToken) {
      // In OAuth mode, re-check requested (or currently pending) toolkits via Composio MCP manage_connections
      const toCheck = toolkits?.length
        ? toolkits.map(normalizeToolkitSlug).filter(Boolean)
        : [...this.#toolkitStates.entries()]
            .filter(([, s]) => s.status === "pending" || s.status === "connected")
            .map(([slug]) => slug);
      if (toCheck.length > 0) {
        let conn: McpServerConnection | null = null;
        try {
          conn = await this.#connectMcp(
            COMPOSIO_ENTRY_NAME,
            { transport: "http", url: entry.resource.server.url, headers: { Authorization: `Bearer ${oauthToken}` } },
            {
              timeoutMs: 20_000,
              httpFetch: this.#deps.mcpOAuth.authorizedHttpFetch(
                entry.id,
                entry.resource.server.url,
                oauthToken,
                this.#fetch,
              ),
            },
          );
          const tools = await conn.listTools();
          check();
          const manageTool =
            tools.find((t) => t.name === "COMPOSIO_MANAGE_CONNECTIONS") ??
            tools.find((t) => /manage.*connect/i.test(t.name));
          if (!manageTool) throw new Error("Composio did not expose a connection manager");
          const props = (manageTool.inputSchema?.properties ?? {}) as Record<string, unknown>;
          const slugs = [...new Set(toCheck)];
          const groups = "toolkits" in props || "apps" in props ? [slugs] : slugs.map((slug) => [slug]);
          const next = new Map<string, CachedToolkitState>();
          for (const group of groups) {
            const args =
              "toolkits" in props ? { toolkits: group } : "apps" in props ? { apps: group } : { toolkit: group[0] };
            check();
            const result = await conn.callTool(manageTool.name, args);
            check();
            if (result.isError) throw new Error("Composio could not check app status");
            const text = extractToolText(result);
            for (const slug of group) {
              const { status } = parseManageConnectionsPayload(text, slug, group.length > 1);
              next.set(slug, { status, updatedAt: this.#now() });
            }
          }
          for (const [slug, state] of next) this.#toolkitStates.set(slug, state);
          this.#lastCheckedAt = this.#now();
          this.#persistToolkitStates();
        } catch (error) {
          throw this.oauthError(error);
        } finally {
          await conn?.close().catch(() => undefined);
        }
        check();
      } else {
        // Probe MCP health so tool count is fresh
        const report = await this.#deps.mcpHealth.checkOne(entry.id);
        if (report.status === "needs_auth") throw new Error("Composio rejected the connection. Sign in again.");
        if (report.status !== "ok") throw new Error("Composio could not confirm the connection.");
        check();
        this.#lastCheckedAt = this.#now();
      }
    } else {
      throw new Error("Composio authorization refresh is temporarily unavailable.");
    }

    return this.status();
  }
}
