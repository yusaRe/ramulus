// Read only native session metadata. History and resume continue to use the Agent's protocol.
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type NativeSessionSummary, sanitizeNativeTitle } from "@ramulus/core";
import type { ReadOnlySqliteRunner } from "../native-usage.ts";
import { miniMaxConfigDir } from "./acp-discovery.ts";
import { AgentError } from "./errors.ts";
import { num, obj, redact, str } from "./json.ts";

export type SqliteAcpExecutor = "kilo" | "minimax-code" | "cline";

export function nativeAcpDb(executor: SqliteAcpExecutor, env: NodeJS.ProcessEnv) {
  const home = env.HOME || env.USERPROFILE || homedir();
  if (executor === "cline") return join(env.CLINE_DIR || join(home, ".cline"), "data", "db", "sessions.db");
  if (executor === "kilo")
    return env.KILO_DB?.trim() || join(env.XDG_DATA_HOME || join(home, ".local", "share"), "kilo", "kilo.db");
  return join(miniMaxConfigDir(home, env), "v2", "sqlite", "runtime-state.sqlite");
}

function isLocked(error: unknown) {
  const { code, errcode } = obj(error);
  if (/^SQLITE_(?:BUSY|LOCKED)(?:_|$)/.test(str(code))) return true;
  // node:sqlite exposes the SQLite result in errcode, including extended codes.
  return code === "ERR_SQLITE_ERROR" && typeof errcode === "number" && [5, 6].includes(errcode & 0xff);
}

/** null means that the installed version needs the ACP fallback. Empty results are authoritative. */
export async function listSqliteSessions(
  executor: SqliteAcpExecutor,
  env: NodeJS.ProcessEnv,
  cwd: string | null,
  limit: number,
  query: ReadOnlySqliteRunner,
  signal?: AbortSignal,
): Promise<NativeSessionSummary[] | null> {
  if (signal?.aborted || limit <= 0) return [];
  const sql =
    executor === "cline"
      ? `SELECT session_id AS id, cwd, CAST(strftime('%s',updated_at) AS INTEGER)*1000 AS updated,
      COALESCE(CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json,'$.title') END, substr(prompt,1,240)) AS title
      FROM sessions WHERE is_subagent=0 AND parent_session_id IS NULL ${cwd === null ? "" : "AND cwd = ?"}
      ORDER BY updated_at DESC LIMIT ?`
      : executor === "kilo"
        ? `SELECT id, title, directory AS cwd, time_updated AS updated FROM session
   WHERE time_archived IS NULL AND parent_id IS NULL ${cwd === null ? "" : "AND directory = ?"}
   ORDER BY time_updated DESC, id DESC LIMIT ?`
        : `SELECT session_id AS id, title, workspace_dir AS cwd, updated_at_ms AS updated FROM local_runtime_sessions
   WHERE archived=0 AND visibility <> 'hidden' AND parent_session_id IS NULL AND session_kind NOT IN ('peek','cron')
   ${cwd === null ? "" : "AND workspace_dir = ?"} ORDER BY updated_at_ms DESC, session_id DESC LIMIT ?`;
  const read = async () => {
    const result: NativeSessionSummary[] = [];
    const rows = query(nativeAcpDb(executor, env), sql, [...(cwd === null ? [] : [cwd]), Math.min(500, limit)]);
    for await (const row of rows) {
      if (signal?.aborted) return [];
      const nativeId = str(row.id);
      const dir = str(row.cwd);
      if (!nativeId || (cwd !== null && cwd !== dir)) continue;
      const title = sanitizeNativeTitle(redact(str(row.title)));
      result.push({
        executor,
        nativeId,
        title: title || nativeId.slice(0, 12),
        cwd: dir || null,
        updatedAt: num(row.updated),
        turnCount: null,
        preview: title || null,
      });
      if (result.length >= limit) break;
    }
    return result;
  };

  // A second CLI would open the same busy store. Retry only fast lock failures
  // once, without repeating the Host reader's full synchronous busy timeout.
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) return [];
    try {
      return await read();
    } catch (error) {
      if (signal?.aborted) return [];
      if (!isLocked(error)) return null;
      if (attempt || Date.now() - started >= 250) {
        throw new AgentError("internal", "The native session database is busy. Try again shortly.", true);
      }
      await delay(50, undefined, { signal }).catch(() => {});
    }
  }
}
