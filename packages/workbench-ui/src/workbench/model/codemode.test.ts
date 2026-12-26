import type { ItemOf } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import {
  codemodeOutputHeader,
  extractCodemodeInput,
  extractScriptSummary,
  formatNestedCost,
  formatNestedDuration,
  formatWallTimeSec,
  isCodemodeToolCall,
  parseCodemodeOutput,
  summarizeNestedCallsForHeader,
} from "./codemode.ts";

describe("codemode model helpers", () => {
  it("recognizes Pi codemode, MCP run_code, and any tool with nestedCalls without matching ordinary tools", () => {
    expect(isCodemodeToolCall({ title: "codemode", input: { code: "return 1;" } })).toBe(true);
    expect(isCodemodeToolCall({ title: "mcp__ramulus_router__run_code", input: { code: "return 1;" } })).toBe(true);
    expect(
      isCodemodeToolCall({
        title: "custom_macro",
        input: {},
        nestedCalls: [{ id: "c1/1", name: "read", status: "completed" }],
      }),
    ).toBe(true);
    expect(isCodemodeToolCall({ title: "bash: ls -la", input: { command: "ls -la" } })).toBe(false);
    expect(
      isCodemodeToolCall({ title: "edit: src/app.ts", input: { path: "src/app.ts", oldText: "a", newText: "b" } }),
    ).toBe(false);
  });

  it("extracts script source, @options header, save_as, and concise script preview", () => {
    const parsed = extractCodemodeInput({
      code: '// @options: {"timeout_ms": 60000, "max_output_tokens": 4000}\n\n// Gather repo status\nconst r = await tools.bash({ command: "git status" });\nreturn r;\n',
      save_as: "repo-status",
    });
    expect(parsed.options).toEqual({ timeoutMs: 60000, maxOutputTokens: 4000 });
    expect(parsed.saveAs).toBe("repo-status");
    expect(parsed.code).toBe(
      '// Gather repo status\nconst r = await tools.bash({ command: "git status" });\nreturn r;',
    );
    expect(parsed.extraJson).toBeNull();
    expect(extractScriptSummary(parsed.code)).toBe("Gather repo status");
  });

  it("reads the header independently of the body for CRLF and incomplete streams", () => {
    const header = "Script completed\r\nWall time 0.25 seconds\r\nOutput:\r\n";
    const text = `${header}first\r\nlast`;
    expect(codemodeOutputHeader(text)).toEqual({ statusHeader: "completed", wallTimeSec: 0.25, offset: header.length });
    expect(parseCodemodeOutput(text).mainOutput).toBe("first\nlast");
    expect(codemodeOutputHeader("Script completed\nWall time ")).toEqual({
      statusHeader: null,
      wallTimeSec: null,
      offset: 0,
    });
    expect(extractScriptSummary("\n// @options: {}\n//\n// Find  the file\nreturn 1;")).toBe("Find the file");
  });

  it("parses Pi codemode output envelope, console output, script error, full output path, and saved images", () => {
    const ok = parseCodemodeOutput(
      [
        "Script completed",
        "Wall time 0.4 seconds",
        "Output:",
        " M packages/agents/src/pi.ts",
        "<console_output>",
        "checked 2 files",
        "</console_output>",
        "[Full output: /tmp/pi-codemode-123.txt (read with offset/limit)]",
        "[Image saved to /tmp/pi-codemode-img.png (image/png, 42 KB)]",
      ].join("\n"),
    );
    expect(ok).toEqual({
      statusHeader: "completed",
      wallTimeSec: 0.4,
      mainOutput: "M packages/agents/src/pi.ts",
      consoleOutput: "checked 2 files",
      scriptError: null,
      fullOutputPath: "/tmp/pi-codemode-123.txt",
      savedImages: [{ path: "/tmp/pi-codemode-img.png", meta: "image/png, 42 KB" }],
    });

    const err = parseCodemodeOutput(
      [
        "Script failed",
        "Wall time 1.2 seconds",
        "Output:",
        "partial line",
        "Script error:",
        "ReferenceError: foo is not defined",
        "",
        "Tool calls made before the failure (they are not undone): read (ok)",
      ].join("\n"),
    );
    expect(err.statusHeader).toBe("failed");
    expect(err.wallTimeSec).toBe(1.2);
    expect(err.mainOutput).toBe("partial line");
    expect(err.scriptError).toContain("ReferenceError: foo is not defined");
  });

  it("summarizes nested calls cleanly for single, parallel running, and grouped settled states", () => {
    const calls: NonNullable<ItemOf<"tool_call">["nestedCalls"]> = [
      { id: "c/1", name: "bash", toolKind: "execute", summary: "git status", status: "completed", durationMs: 119 },
      { id: "c/2", name: "read", toolKind: "read", summary: "src/a.ts", status: "completed", durationMs: 5 },
      { id: "c/3", name: "read", toolKind: "read", summary: "src/b.ts", status: "completed", durationMs: 7 },
      {
        id: "c/4",
        name: "mcp__docs__search",
        toolKind: "mcp",
        summary: "codemode",
        status: "running",
        costUsd: 0.0021,
      },
    ];
    expect(summarizeNestedCallsForHeader(calls, true)).toMatchObject({
      primary: "docs.search",
      secondary: "codemode",
      runningCount: 1,
      totalCount: 4,
    });
    expect(
      summarizeNestedCallsForHeader(
        calls.map((c) => ({ ...c, status: "completed" })),
        false,
      ),
    ).toMatchObject({
      primary: "bash · read ×2 · docs.search",
      secondary: null,
      runningCount: 0,
      totalCount: 4,
      modelCostUsd: 0.0021,
    });
    expect(formatNestedDuration(12)).toBe("12ms");
    expect(formatNestedDuration(1460)).toBe("1.5s");
    expect(formatNestedCost(0.0021)).toBe("$0.0021");
    expect(formatNestedCost(0.125)).toBe("$0.13");
    expect(formatWallTimeSec(0.3)).toBe("0.3s");
  });
});
