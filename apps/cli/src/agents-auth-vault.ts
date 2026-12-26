import { parseArgs } from "node:util";
import { HostRequestError } from "@ramulus/client/errors";
import type { HostClient } from "@ramulus/client/host-client";
import { type AccountReadback, type AuthSessionView, ExecutorId, HostCredentialKind } from "@ramulus/core";
import { cliList, cliText } from "./i18n.ts";
import { terminalText } from "./terminal-text.ts";

export interface CliIo {
  log: (line: string) => void;
  error: (line: string) => void;
  readStdin: () => Promise<string>;
  setExitCode: (code: number) => void;
}

export async function readStdinText(maxBytes = 16_384): Promise<string> {
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += part.length;
    if (bytes > maxBytes) throw new Error(cliText("Standard input exceeds size limit", "标准输入内容过长"));
    parts.push(part);
  }
  return Buffer.concat(parts)
    .toString("utf8")
    .replace(/[\r\n]+$/, "");
}

export async function runAgentsAccountsCommand(args: string[], client: HostClient, io: CliIo): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { json: { type: "boolean" } },
  });
  const filterExecutor = positionals[0];
  if (positionals.length > 1) {
    throw new Error(
      cliText(
        "Usage: ramulus agents accounts [executor] [--json]",
        "用法：ramulus agents accounts [executor] [--json]",
      ),
    );
  }
  const snap = await client.snapshot(AbortSignal.timeout(20_000));
  const list = filterExecutor ? snap.executors.filter((e) => e.id === filterExecutor) : snap.executors;
  if (filterExecutor && list.length === 0) {
    throw new Error(cliText(`Executor not found: ${filterExecutor}`, `找不到执行器：${filterExecutor}`));
  }
  if (values.json) {
    const payload = list.map((e) => ({
      executor: e.id,
      name: e.name,
      readinessStatus: e.readiness.status,
      authState: e.auth?.state ?? "unknown",
      accounts: e.auth?.accounts ?? [],
    }));
    io.log(JSON.stringify(payload, null, 2));
    return;
  }
  for (const e of list) {
    const accounts = e.auth?.accounts ?? [];
    const active = accounts.find((a) => a.isActive) ?? accounts[0];
    const acctDesc = active
      ? `${active.displayName ?? active.email ?? active.provider}${active.plan ? ` (${active.plan})` : ""}`
      : cliText("Not signed in", "未登录");
    const windows = active?.rateLimits?.windows ?? [];
    const rlText = windows.length
      ? ` · ${cliText("Quota", "配额")} ${windows.map((w) => `${w.label} ${Math.round(w.usedPercent)}%`).join(" / ")}`
      : "";
    io.log(
      terminalText(
        `${e.id.padEnd(16)} · ${e.name.padEnd(16)} · ${e.auth?.state ?? e.readiness.status} · ${acctDesc}${rlText}`,
      ),
    );
    if (accounts.length > 1) {
      for (const extra of accounts) {
        if (extra === active) continue;
        io.log(
          terminalText(
            `  ${cliText("Alternate account: ", "备选账号：")}${extra.displayName ?? extra.email ?? extra.provider}${extra.plan ? ` (${extra.plan})` : ""}`,
          ),
        );
      }
    }
  }
}

export async function runAgentsLoginCommand(args: string[], client: HostClient, io: CliIo): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      method: { type: "string" },
      resume: { type: "string" },
      profile: { type: "string" },
      provider: { type: "string" },
      email: { type: "string" },
      host: { type: "string" },
      region: { type: "string" },
      "base-url": { type: "string" },
      label: { type: "string" },
      "secret-stdin": { type: "boolean" },
    },
  });
  const rawExecutor = positionals[0];
  if (!rawExecutor || positionals.length > 1) {
    throw new Error(
      cliText(
        "Usage: ramulus agents login <executor> [--resume <sessionId> | --method <id>] [--profile <id>] [--provider <p>] [--email <e>] [--host <h>] [--region <r>] [--base-url <url>] [--secret-stdin]",
        "用法：ramulus agents login <executor> [--resume <sessionId> | --method <id>] [--profile <id>] [--provider <p>] [--email <e>] [--host <h>] [--region <r>] [--base-url <url>] [--secret-stdin]",
      ),
    );
  }
  const execParsed = ExecutorId.safeParse(rawExecutor);
  if (!execParsed.success) throw new Error(cliText(`Unknown executor: ${rawExecutor}`, `未知的执行器：${rawExecutor}`));
  const executor = execParsed.data;
  if (!client.agentAuth) {
    throw new Error(
      cliText(
        "Account sign-in requires the local Host or a device grant with manage_auth",
        "账号登录需要本机 Host 或具备 manage_auth 权限的设备授权",
      ),
    );
  }

  if (values.resume !== undefined) {
    if (!values.resume || Object.keys(values).some((key) => key !== "resume"))
      throw new Error(cliText("Resume with only an executor and a session ID.", "继续登录时只能提供执行器与会话 ID。"));
    const previous = await client.agentAuth.get(values.resume, AbortSignal.timeout(15000));
    if (previous.executor !== executor || previous.id !== values.resume)
      throw new Error(cliText("This sign-in belongs to another executor.", "该登录请求属于其他执行器。"));
    return followLogin(executor, previous, client.agentAuth, io);
  }
  const snap = await client.snapshot(AbortSignal.timeout(20_000));
  const execInfo = snap.executors.find((e) => e.id === executor);
  const methods = execInfo?.auth?.methods ?? [];
  const remote = snap.host.kind === "remote";
  const chosenMethod = values.method
    ? methods.find((m) => m.id === values.method)
    : (methods.find((m) => (remote ? m.recommendedForRemote : m.recommendedForLocal)) ?? methods[0]);
  const methodId = values.method ?? chosenMethod?.id;
  if (!methodId) {
    throw new Error(
      cliText(`Executor ${executor} declares no sign-in methods`, `执行器 ${executor} 未声明可用的登录方式`),
    );
  }

  const inputs: Record<string, string> = {};
  const localMagpie = chosenMethod?.id === "magpie_gateway" && chosenMethod.provider === "magpie";
  if (localMagpie) {
    const baseUrl = values["base-url"] ?? chosenMethod.fields.find((f) => f.key === "baseUrl")?.defaultValue;
    if (baseUrl) inputs.baseUrl = baseUrl;
  }
  if ((chosenMethod?.channel === "api_key" && !localMagpie) || values["secret-stdin"]) {
    if (!values["secret-stdin"]) {
      throw new Error(
        cliText(
          "This method requires passing the secret via --secret-stdin (never as a plaintext CLI flag)",
          "该方式需要通过 --secret-stdin 从标准输入提供密钥（不能在命令行参数中传递明文）",
        ),
      );
    }
    const secret = (await io.readStdin()).trim();
    if (!secret) throw new Error(cliText("No secret was read from stdin", "从标准输入未读取到有效密钥"));
    const firstSecretField = chosenMethod?.fields.find((f) => f.kind === "secret")?.key ?? "apiKey";
    inputs[firstSecretField] = secret;
  }
  if (values["base-url"]) inputs.baseUrl = values["base-url"];
  if (values.provider) inputs.provider = values.provider;
  if (values.email) inputs.email = values.email;
  if (values.host) inputs.host = values.host;
  if (values.region) inputs.region = values.region;

  const session = await client.agentAuth.start({
    executor,
    methodId,
    ...(localMagpie ? { verify: true } : {}),
    ...(values.profile ? { profileId: values.profile } : {}),
    ...(values.provider ? { provider: values.provider } : {}),
    ...(Object.keys(inputs).length ? { inputs } : {}),
    ...(values.label ? { vaultLabel: values.label } : {}),
    clientContext: { platform: "desktop", remoteHost: remote },
  });

  await followLogin(executor, session, client.agentAuth, io);
}

async function followLogin(
  executor: string,
  session: AuthSessionView,
  auth: NonNullable<HostClient["agentAuth"]>,
  io: CliIo,
) {
  const terminal = (s: AuthSessionView) => ["succeeded", "failed", "cancelled", "expired"].includes(s.state);
  const printState = (s: AuthSessionView, printed: Set<string>) => {
    if (terminal(s)) return;
    if (s.browserUrl && !printed.has(`url:${s.browserUrl}`)) {
      printed.add(`url:${s.browserUrl}`);
      io.log(
        terminalText(
          cliText(
            `Open the authorization link in your browser:\n  ${s.browserUrl}`,
            `请在浏览器打开授权链接：\n  ${s.browserUrl}`,
          ),
        ),
      );
    }
    if (s.deviceCode && !printed.has(`dc:${s.deviceCode.userCode}`)) {
      printed.add(`dc:${s.deviceCode.userCode}`);
      io.log(
        terminalText(
          cliText(
            `Open ${s.deviceCode.verificationUrl} in your browser and enter device code: ${s.deviceCode.userCode}`,
            `请在浏览器打开 ${s.deviceCode.verificationUrl} 并输入设备码：${s.deviceCode.userCode}`,
          ),
        ),
      );
    }
    if (s.detectedAssist?.url && !printed.has(`assist:${s.detectedAssist.url}`)) {
      printed.add(`assist:${s.detectedAssist.url}`);
      io.log(terminalText(`${cliText("Detected sign-in link: ", "检测到登录链接：")}${s.detectedAssist.url}`));
    }
    if (s.detectedAssist?.code && !printed.has(`assistCode:${s.detectedAssist.code}`)) {
      printed.add(`assistCode:${s.detectedAssist.code}`);
      io.log(terminalText(`${cliText("Detected device code: ", "检测到设备码：")}${s.detectedAssist.code}`));
    }
  };

  const printed = new Set<string>();
  printState(session, printed);
  if (terminal(session)) {
    finishLoginReport(executor, session, io);
    return;
  }

  io.log(
    terminalText(
      cliText(
        `Sign-in session ${session.id}. Check with executors login-status or cancel with executors login-cancel.`,
        `登录会话 ${session.id}。使用 executors login-status 查询，或用 executors login-cancel 取消。`,
      ),
    ),
  );
  const controller = new AbortController();
  const onSigint = () => {
    void auth.cancel(session.id).catch(() => {});
    controller.abort();
  };
  process.once("SIGINT", onSigint);
  let finalSession = session;
  try {
    for await (const ev of auth.events(session.id, controller.signal)) {
      if (ev.type === "auth.state") {
        finalSession = ev.session;
        printState(ev.session, printed);
        if (terminal(ev.session)) break;
      } else if (ev.type === "auth.pty.data" && ev.data) {
        const line = terminalText(ev.data).trim();
        if (line) io.log(line);
      }
    }
  } catch {
    // An interrupted observer does not determine the outcome of the native login.
  } finally {
    process.off("SIGINT", onSigint);
  }
  if (!terminal(finalSession)) {
    const latest = await auth.get(session.id, AbortSignal.timeout(10000)).catch(() => null);
    if (!latest || !terminal(latest)) {
      io.error(
        terminalText(
          cliText(
            `Sign-in outcome unconfirmed. Check executors login-status ${session.id} or continue with executors login ${executor} --resume ${session.id}.`,
            `登录结果尚未确认。请用 executors login-status ${session.id} 核对，或用 executors login ${executor} --resume ${session.id} 继续。`,
          ),
        ),
      );
      io.setExitCode(1);
      return;
    }
    finalSession = latest;
  }
  finishLoginReport(executor, finalSession, io);
}

function finishLoginReport(executor: string, session: AuthSessionView, io: CliIo): void {
  if (session.state === "succeeded") {
    if (executor === "factory-droid" && session.requiresLogin) {
      io.log(
        terminalText(
          cliText(
            `Factory Droid requires sign-in. Configured models: ${session.modelCount ?? 0}.`,
            `Factory Droid 仍需登录，已配置 ${session.modelCount ?? 0} 个模型。`,
          ),
        ),
      );
      return;
    }
    if (session.methodId === "magpie_gateway") {
      io.log(
        terminalText(
          cliText(
            `Magpie connected for ${executor}. Configured models: ${session.modelCount ?? 0}.`,
            `${executor} 已连接 Magpie，已配置 ${session.modelCount ?? 0} 个模型。`,
          ),
        ),
      );
      return;
    }
    const acct = session.account?.displayName ?? session.account?.email ?? session.account?.provider ?? "";
    const models =
      session.modelCount != null
        ? cliText(
            ` · ${session.modelCount} ${session.modelCount === 1 ? "model" : "models"} available`,
            ` · ${session.modelCount} 个模型可用`,
          )
        : "";
    io.log(
      terminalText(
        cliText(
          `✓ ${executor} signed in${acct ? ` (${acct})` : ""}${models}`,
          `✓ ${executor} 登录成功${acct ? `（${acct}）` : ""}${models}`,
        ),
      ),
    );
    return;
  }
  io.error(
    terminalText(
      cliText(
        `✗ ${executor} sign-in did not complete (${session.state})${session.error ? `: ${session.error}` : ""}`,
        `✗ ${executor} 登录未完成（${session.state}）${session.error ? `：${session.error}` : ""}`,
      ),
    ),
  );
  io.setExitCode(1);
}

function reportAccountAction(
  io: CliIo,
  json: boolean,
  res: { ok: boolean; readback?: AccountReadback },
  observed: string,
) {
  const readback = res.readback ?? "unknown";
  const mismatch = !res.ok || readback === "mismatch";
  if (json) io.log(JSON.stringify({ ...res, readback }, null, 2));
  else if (mismatch)
    io.error(
      cliText(
        "The native account does not match the requested change. Check the active account.",
        "原生账号与请求结果不符，请核对当前账号。",
      ),
    );
  else if (readback === "observed") io.log(terminalText(observed));
  else
    io.log(
      cliText(
        "The executor accepted the request. Verify the account in the native client before retrying.",
        "执行器已接收请求，结果尚未确认。请先在原生客户端核对账号再重试。",
      ),
    );
  if (mismatch) io.setExitCode(1);
}

export async function runAgentsLogoutCommand(args: string[], client: HostClient, io: CliIo): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      provider: { type: "string" },
      "account-id": { type: "string" },
      profile: { type: "string" },
      json: { type: "boolean" },
    },
  });
  const [rawExecutor, positionalProvider] = positionals;
  if (!rawExecutor || positionals.length > 2) {
    throw new Error(
      cliText(
        "Usage: ramulus agents logout <executor> [provider] [--provider <p>] [--account-id <id>] [--profile <id>]",
        "用法：ramulus agents logout <executor> [provider] [--provider <p>] [--account-id <id>] [--profile <id>]",
      ),
    );
  }
  const execParsed = ExecutorId.safeParse(rawExecutor);
  if (!execParsed.success) throw new Error(cliText(`Unknown executor: ${rawExecutor}`, `未知的执行器：${rawExecutor}`));
  if (!client.agentAuth) {
    throw new Error(
      cliText(
        "Account management requires the local Host or a device grant with manage_auth",
        "账号管理需要本机 Host 或具备 manage_auth 权限的设备授权",
      ),
    );
  }

  const provider = values.provider ?? positionalProvider ?? null;
  const accountId = values["account-id"] ?? null;
  const profileId = values.profile ?? null;
  const res = await client.agentAuth.logout(execParsed.data, provider, accountId, profileId);
  reportAccountAction(
    io,
    !!values.json,
    res,
    cliText(
      `Signed out of ${execParsed.data}${profileId ? ` (profile ${profileId})` : ""}`,
      `已断开 ${execParsed.data}${profileId ? `（档案 ${profileId}）` : ""}`,
    ),
  );
}

export async function runAgentsSwitchAccountCommand(args: string[], client: HostClient, io: CliIo): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      provider: { type: "string" },
      "workspace-account": { type: "string" },
      profile: { type: "string" },
      json: { type: "boolean" },
    },
  });
  const [rawExecutor, accountId] = positionals;
  if (!rawExecutor || !accountId?.trim() || positionals.length > 2) {
    throw new Error(
      cliText(
        "Usage: ramulus agents switch-account <executor> <accountId> [--provider <p>] [--workspace-account <id>] [--profile <id>]",
        "用法：ramulus agents switch-account <executor> <accountId> [--provider <p>] [--workspace-account <id>] [--profile <id>]",
      ),
    );
  }
  const execParsed = ExecutorId.safeParse(rawExecutor);
  if (!execParsed.success) throw new Error(cliText(`Unknown executor: ${rawExecutor}`, `未知的执行器：${rawExecutor}`));
  if (!client.agentAuth) {
    throw new Error(
      cliText(
        "Account management requires the local Host or a device grant with manage_auth",
        "账号管理需要本机 Host 或具备 manage_auth 权限的设备授权",
      ),
    );
  }

  const res = await client.agentAuth.switchAccount(execParsed.data, {
    accountId: accountId.trim(),
    ...(values.provider ? { provider: values.provider } : {}),
    ...(values["workspace-account"] ? { workspaceAccountId: values["workspace-account"] } : {}),
    ...(values.profile ? { profileId: values.profile } : {}),
  });
  reportAccountAction(
    io,
    !!values.json,
    res,
    cliText(
      `✓ Switched ${execParsed.data} to account ${accountId.trim()}`,
      `✓ 已将 ${execParsed.data} 切换至账号 ${accountId.trim()}`,
    ),
  );
}

function parseProfileEnvPairs(pairs: readonly string[] | undefined): Record<string, string> | undefined {
  if (!pairs?.length) return undefined;
  const out: Record<string, string> = {};
  for (const pair of pairs) {
    const idx = pair.indexOf("=");
    if (idx <= 0) {
      throw new Error(
        cliText(`Invalid --env argument (expected KEY=VALUE): ${pair}`, `无效的 --env 参数（应为 KEY=VALUE）：${pair}`),
      );
    }
    const key = pair.slice(0, idx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(cliText(`Invalid environment variable name: ${key}`, `无效的环境变量名：${key}`));
    }
    out[key] = pair.slice(idx + 1);
  }
  return out;
}

export async function runAgentsProfilesCommand(args: string[], client: HostClient, io: CliIo): Promise<void> {
  if (!client.profiles) {
    throw new Error(
      cliText(
        "Isolated profile management requires the local Host or a device grant with manage_auth",
        "隔离档案管理需要本机 Host 或具备 manage_auth 权限的设备授权",
      ),
    );
  }
  const first = args[0];
  const isKnownSub =
    first === "list" || first === "create" || first === "probe" || first === "delete" || first === "remove";
  const action = isKnownSub ? first : "list";
  const rest = isKnownSub ? args.slice(1) : args;

  if (action === "list") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { json: { type: "boolean" } },
    });
    if (positionals.length > 1) {
      throw new Error(
        cliText(
          "Usage: ramulus agents profiles [list] [executor] [--json]",
          "用法：ramulus agents profiles [list] [executor] [--json]",
        ),
      );
    }
    const filterExecutor = positionals[0];
    const list = await client.profiles.list(filterExecutor);
    if (values.json) {
      io.log(JSON.stringify(list, null, 2));
      return;
    }
    if (!list.length) {
      io.log(cliText("No isolated account profiles yet", "尚未创建任何隔离账号档案"));
      return;
    }
    for (const p of list) {
      io.log(
        terminalText(
          `${p.id} · ${p.executor} · ${p.name} · ${p.mode === "managed" ? cliText("managed", "托管目录") : cliText("external", "外部挂载")} · ${p.directory}`,
        ),
      );
    }
    return;
  }

  if (action === "create") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        executor: { type: "string" },
        name: { type: "string" },
        mode: { type: "string" },
        directory: { type: "string" },
        "no-clone": { type: "boolean" },
        env: { type: "string", multiple: true },
        json: { type: "boolean" },
      },
    });
    const rawExecutor = values.executor ?? positionals[0];
    const name = (values.name ?? (values.executor ? positionals[0] : positionals[1]))?.trim();
    if (!rawExecutor || !name) {
      throw new Error(
        cliText(
          "Usage: ramulus agents profiles create <executor> <name> [--mode managed|external] [--directory <dir>] [--no-clone] [--env KEY=VALUE]",
          "用法：ramulus agents profiles create <executor> <name> [--mode managed|external] [--directory <dir>] [--no-clone] [--env KEY=VALUE]",
        ),
      );
    }
    const execParsed = ExecutorId.safeParse(rawExecutor);
    if (!execParsed.success)
      throw new Error(cliText(`Unknown executor: ${rawExecutor}`, `未知的执行器：${rawExecutor}`));
    const mode = values.mode ?? (values.directory ? "external" : "managed");
    if (mode !== "managed" && mode !== "external") {
      throw new Error(
        cliText(
          `Invalid profile mode: ${mode} (expected managed | external)`,
          `无效的档案模式：${mode}（支持 managed | external）`,
        ),
      );
    }
    const envOverrides = parseProfileEnvPairs(values.env);
    const created =
      mode === "external"
        ? (() => {
            if (!values.directory?.trim()) {
              throw new Error(
                cliText("External profiles require --directory <dir>", "外部挂载档案必须提供 --directory <dir>"),
              );
            }
            return client.profiles.create({
              mode: "external",
              executor: execParsed.data,
              name,
              directory: values.directory.trim(),
              ...(envOverrides ? { envOverrides } : {}),
            });
          })()
        : client.profiles.create({
            mode: "managed",
            executor: execParsed.data,
            name,
            cloneBaseConfig: !values["no-clone"],
            ...(envOverrides ? { envOverrides } : {}),
          });
    const profile = await created;
    if (values.json) {
      io.log(JSON.stringify(profile, null, 2));
      return;
    }
    io.log(
      terminalText(
        `${cliText("✓ Created isolated profile ", "✓ 已创建隔离档案 ")}${profile.id} · ${profile.executor} · ${profile.name} · ${profile.directory}`,
      ),
    );
    return;
  }

  if (action === "probe") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { json: { type: "boolean" } },
    });
    const profileId = positionals[0]?.trim();
    if (!profileId || positionals.length > 1) {
      throw new Error(
        cliText(
          "Usage: ramulus agents profiles probe <profileId> [--json]",
          "用法：ramulus agents profiles probe <profileId> [--json]",
        ),
      );
    }
    const res = await client.profiles.probe(profileId);
    if (values.json) {
      io.log(JSON.stringify(res, null, 2));
      return;
    }
    const acct = res.account
      ? (res.account.displayName ?? res.account.email ?? res.account.provider)
      : cliText("Not signed in", "未登录");
    io.log(terminalText(`${profileId} · ${res.state} · ${acct}`));
    return;
  }

  if (action === "delete" || action === "remove") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { json: { type: "boolean" } },
    });
    const profileId = positionals[0]?.trim();
    if (!profileId || positionals.length > 1) {
      throw new Error(
        cliText(
          "Usage: ramulus agents profiles delete <profileId>",
          "用法：ramulus agents profiles delete <profileId>",
        ),
      );
    }
    await client.profiles.remove(profileId);
    if (values.json) {
      io.log(JSON.stringify({ deleted: true, id: profileId }, null, 2));
      return;
    }
    io.log(terminalText(`${cliText("Deleted isolated profile ", "已删除隔离档案 ")}${profileId}`));
    return;
  }
}

export async function runVaultCommand(args: string[], client: HostClient, io: CliIo): Promise<unknown> {
  const vault = client.vault;
  if (!vault) {
    throw new Error(
      cliText(
        "Credential Vault requires the local Host or a device grant with manage_auth",
        "凭据保险库需要本机 Host 或具备 manage_auth 权限的设备授权",
      ),
    );
  }
  const [action, ...rest] = args;
  if (!action || action === "list") {
    if (rest.length) throw new Error(cliText("Expected vault list", "请使用 vault list"));
    const list = await vault.list();
    if (!list.length) {
      io.log(cliText("No credentials stored in Vault", "凭据保险库中暂无凭据"));
      return list;
    }
    for (const c of list) {
      io.log(
        terminalText(
          `${c.id} · ${c.label} · ${c.provider} (${c.kind}) · ${c.hint} · ${c.verifyStatus}${c.baseUrl ? ` · ${c.baseUrl}` : ""}`,
        ),
      );
    }
    return list;
  }
  if (action === "status") {
    if (rest.length) throw new Error(cliText("Expected vault status", "请使用 vault status"));
    const st = await vault.status();
    io.log(
      cliText(
        `Vault security: ${st.securityLevel} · Stored credentials: ${st.credentialCount}`,
        `保险库安全等级：${st.securityLevel} · 已存储凭据：${st.credentialCount} 项`,
      ),
    );
    for (const svc of st.localServices) {
      io.log(terminalText(`  ${cliText("Local service: ", "本机服务：")}${svc.name} · ${svc.baseUrl} · ${svc.detail}`));
    }
    return st;
  }
  if (action === "add") {
    if (
      rest.some(
        (arg) =>
          arg === "--secret" || arg === "--api-key" || arg.startsWith("--secret=") || arg.startsWith("--api-key="),
      )
    ) {
      throw new Error(
        cliText(
          "For security, secrets must be passed via --secret-stdin rather than CLI arguments",
          "出于安全原因，密钥只能通过 --secret-stdin 从标准输入读取，不能放在命令行参数中",
        ),
      );
    }
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        label: { type: "string" },
        provider: { type: "string" },
        kind: { type: "string" },
        "base-url": { type: "string" },
        region: { type: "string" },
        "secret-stdin": { type: "boolean" },
      },
    });
    if (positionals.length || !values.label?.trim() || !values.provider?.trim() || !values["secret-stdin"]) {
      throw new Error(
        cliText(
          "Usage: ramulus vault add --label <name> --provider <provider> [--kind api_key|custom_gateway|cloud_iam|mcp_secret] [--base-url <url>] [--region <region>] --secret-stdin",
          "用法：ramulus vault add --label <名称> --provider <服务商> [--kind api_key|custom_gateway|cloud_iam|mcp_secret] [--base-url <地址>] [--region <区域>] --secret-stdin",
        ),
      );
    }
    const kindParsed = HostCredentialKind.safeParse(values.kind ?? "api_key");
    if (!kindParsed.success) {
      throw new Error(cliText(`Invalid credential kind: ${values.kind}`, `无效的凭据类型：${values.kind}`));
    }
    const secret = (await io.readStdin()).trim();
    if (!secret) throw new Error(cliText("No secret was read from stdin", "从标准输入未读取到有效密钥"));
    const created = await vault.create({
      label: values.label.trim(),
      provider: values.provider.trim(),
      kind: kindParsed.data,
      secrets: { apiKey: secret },
      ...(values["base-url"] ? { baseUrl: values["base-url"].trim() } : {}),
      ...(values.region ? { region: values.region.trim() } : {}),
    });
    io.log(
      terminalText(
        `${cliText("✓ Saved credential ", "✓ 已保存凭据 ")}${created.id} · ${created.label} · ${created.provider} · ${created.hint}`,
      ),
    );
    return created;
  }
  if (action === "verify" && rest.length === 1 && rest[0]) {
    const res = await vault.verify(rest[0]);
    const modelSuffix = res.models.length
      ? cliText(
          ` (${res.models.length} ${res.models.length === 1 ? "model" : "models"})`,
          ` (${res.models.length} 个模型)`,
        )
      : "";
    io.log(terminalText(`${res.ok ? "✓" : "✗"} ${res.message}${modelSuffix}`));
    if (!res.ok) io.setExitCode(1);
    return { ok: res.ok, modelCount: res.models.length };
  }
  if (action === "remove" && rest[0]) {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { force: { type: "boolean" } },
    });
    const id = positionals[0];
    if (!id || positionals.length !== 1)
      throw new Error(
        cliText("Usage: ramulus vault remove <id> [--force]", "用法：ramulus vault remove <id> [--force]"),
      );
    try {
      await vault.remove(id, values.force ? { force: true } : undefined);
      io.log(terminalText(`${cliText("Deleted credential ", "已删除凭据 ")}${id}`));
      return { id, deleted: true };
    } catch (err) {
      if (err instanceof HostRequestError && err.code === "credential_in_use") {
        const refs = cliList(err.usedBy?.map((r) => r.label) ?? []) || cliText("existing bindings", "已有绑定");
        io.error(
          terminalText(
            cliText(
              `Credential ${id} is still in use (${refs}). Unbind references first or pass --force to unbind and delete.`,
              `凭据 ${id} 仍被使用（${refs}）。请先解除引用，或追加 --force 强制解绑并删除。`,
            ),
          ),
        );
        io.setExitCode(1);
        return;
      }
      throw err;
    }
  }
  io.error(
    cliText(
      "Usage: ramulus vault status | list | add ... --secret-stdin | verify <id> | remove <id> [--force]",
      "用法：ramulus vault status | list | add ... --secret-stdin | verify <id> | remove <id> [--force]",
    ),
  );
  io.setExitCode(2);
}
