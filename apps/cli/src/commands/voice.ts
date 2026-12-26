// Operator CLI commands for inspecting and maintaining Host speech vocabulary.

import type { HostClient } from "@ramulus/client";
import {
  DEFAULT_VOICE_TERMS,
  LocalSttModelId,
  LocalTtsModelId,
  VoiceConfigUpdate,
  VoiceDownloadMirror,
  VoiceTerm,
  VoiceTerms,
} from "@ramulus/core";
import { flagList, flagStr, readJsonInput } from "../framework/args.ts";
import { isAgentMode, requireHostMethod, resolveSingleTarget } from "../framework/client.ts";
import { CliError, EXIT_AUTH, EXIT_NOT_FOUND, EXIT_USAGE } from "../framework/envelope.ts";
import type { CommandRegistry } from "../framework/registry.ts";
import { cliText } from "../i18n.ts";
import { checked, invalid, management, switches, values } from "./manage.ts";

function formatTerm(term: {
  term: string;
  aliases?: readonly string[] | undefined;
  pronunciation?: string | undefined;
}): string {
  const aliases = term.aliases?.length ? ` [${term.aliases.join(", ")}]` : "";
  return `${term.term}${aliases}${term.pronunciation ? ` = ${term.pronunciation}` : ""}`;
}

function termsOf(status: Awaited<ReturnType<NonNullable<HostClient["getVoiceStatus"]>>>) {
  return status.config.terms ?? DEFAULT_VOICE_TERMS.map((term) => ({ ...term }));
}

function requireOperatorMode(env: NodeJS.ProcessEnv): void {
  if (isAgentMode(env)) {
    throw new CliError({
      exitCode: EXIT_AUTH,
      code: "operator_required",
      message: "Voice vocabulary commands require local Host operator mode.",
    });
  }
}

function requireVoiceMethod<Key extends "getVoiceStatus" | "updateVoiceConfig">(
  client: HostClient,
  name: Key,
): NonNullable<HostClient[Key]> {
  const method = client[name];
  if (typeof method !== "function") {
    throw new CliError({
      exitCode: EXIT_NOT_FOUND,
      code: "voice_unavailable",
      message: "Voice vocabulary is unavailable on this Host",
    });
  }
  return method.bind(client) as NonNullable<HostClient[Key]>;
}

async function loadTerms(target: Awaited<ReturnType<typeof resolveSingleTarget>>) {
  const getVoiceStatus = requireVoiceMethod(target.client, "getVoiceStatus");
  return { status: await getVoiceStatus(), target };
}

function parseNewTerm(args: readonly string[], aliases: readonly string[], pronunciation: string | undefined) {
  const term = args.join(" ").trim();
  if (!term) {
    throw new CliError({ exitCode: EXIT_USAGE, code: "missing_term", message: "Provide a term to add" });
  }
  const aliasList = aliases
    .flatMap((value) => value.split(/[,，、]/u))
    .map((value) => value.trim())
    .filter(Boolean);
  const parsed = VoiceTerm.safeParse({
    term,
    ...(aliasList.length ? { aliases: aliasList } : {}),
    ...(pronunciation !== undefined ? { pronunciation } : {}),
  });
  if (!parsed.success) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_term",
      message:
        "Terms may contain letters, numbers, spaces, . _ + # / - and be at most 64 characters, with up to 10 aliases",
    });
  }
  return parsed.data;
}

export function registerVoiceCommands(registry: CommandRegistry): void {
  const add = management(registry, "voice");
  add(
    "config",
    cliText("Inspect or change recognition and playback settings", "查看或调整语音识别与朗读"),
    [...values("input"), ...switches("dry-run")],
    async ({ client, parsed, value, dry }) => {
      const before = (await requireHostMethod(client, "getVoiceStatus")()).config;
      if (!value("input")) return { data: before };
      const patch = checked(VoiceConfigUpdate.strict(), readJsonInput(parsed));
      return {
        data: dry
          ? { before, after: { ...before, ...patch } }
          : await requireHostMethod(client, "updateVoiceConfig")(patch),
      };
    },
    { operatorOnly: true, mutating: true, inputSchema: VoiceConfigUpdate },
  );
  for (const action of ["download", "remove"]) {
    add(
      `models ${action}`,
      cliText("Download or remove a local speech model", "下载或移除本地语音模型"),
      [...values("mirror"), ...switches("dry-run")],
      async ({ client, args, value, dry }) => {
        const [kind, id] = args;
        if (args.length !== 2 || (kind !== "stt" && kind !== "tts")) invalid("stt | tts");
        const mirror = checked(VoiceDownloadMirror, value("mirror") ?? "official");
        if (kind === "stt") {
          const model = checked(LocalSttModelId, id);
          return {
            data: dry
              ? { action, model }
              : action === "download"
                ? await requireHostMethod(client, "downloadVoiceModel")(model, mirror)
                : await requireHostMethod(client, "deleteVoiceModel")(model),
          };
        }
        const model = checked(LocalTtsModelId, id);
        return {
          data: dry
            ? { action, model }
            : action === "download"
              ? await requireHostMethod(client, "downloadTtsModel")(model, mirror)
              : await requireHostMethod(client, "deleteTtsModel")(model),
        };
      },
      { operatorOnly: true, mutating: true },
    );
  }
  registry.register({
    family: "voice",
    subcommand: "status",
    summary: "Show Host speech recognition mode, model, and vocabulary state",
    operatorOnly: true,
    handler: async ({ parsed, env }) => {
      requireOperatorMode(env);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const { status } = await loadTerms(target);
        return {
          data: status,
          renderText: () =>
            [
              "Voice",
              `  Provider: ${status.config.sttProvider}`,
              `  Model:    ${status.config.activeModelId ?? "none"}`,
              `  Language: ${status.config.language}`,
              `  Terms:    ${termsOf(status).length}`,
            ].join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "voice",
    subcommand: "terms",
    summary: "List the Host speech vocabulary",
    operatorOnly: true,
    handler: async ({ parsed, env }) => {
      requireOperatorMode(env);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const { status } = await loadTerms(target);
        const terms = termsOf(status);
        return {
          data: { terms, activeModelId: status.config.activeModelId, sttProvider: status.config.sttProvider },
          renderText: () => terms.map(formatTerm).join("\n") || "No voice terms configured.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "voice",
    subcommand: "terms add",
    flags: [
      { name: "alias", type: "string", description: "Comma-separated dictation aliases (repeatable)" },
      { name: "pronunciation", type: "string", description: "Offline reading pronunciation" },
    ],
    summary: "Add one Host speech term",
    usage: "ramulus voice terms add <term> [--alias <list>] [--pronunciation <text>]",
    operatorOnly: true,
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      requireOperatorMode(env);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const updateVoiceConfig = requireVoiceMethod(target.client, "updateVoiceConfig");
        const { status } = await loadTerms(target);
        const term = parseNewTerm(args, flagList(parsed, "alias"), flagStr(parsed, "pronunciation"));
        const current = termsOf(status);
        if (current.some((item) => item.term.toLowerCase() === term.term.toLowerCase())) {
          throw new CliError({ exitCode: EXIT_USAGE, code: "duplicate_term", message: "That term already exists" });
        }
        const parsedTerms = VoiceTerms.safeParse([...current, term]);
        if (!parsedTerms.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_vocabulary",
            message: "The Host vocabulary limit is 500 unique terms",
          });
        }
        const updated = await updateVoiceConfig({ terms: parsedTerms.data });
        return {
          data: { added: term, terms: updated.terms ?? [] },
          renderText: () => `Added voice term: ${formatTerm(term)}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "voice",
    subcommand: "terms remove",
    summary: "Remove one Host speech term",
    usage: "ramulus voice terms remove <term>",
    operatorOnly: true,
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      requireOperatorMode(env);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const updateVoiceConfig = requireVoiceMethod(target.client, "updateVoiceConfig");
        const { status } = await loadTerms(target);
        const requested = args.join(" ").trim();
        if (!requested)
          throw new CliError({ exitCode: EXIT_USAGE, code: "missing_term", message: "Provide a term to remove" });
        const current = termsOf(status);
        const index = current.findIndex((item) => item.term.toLowerCase() === requested.toLowerCase());
        if (index < 0)
          throw new CliError({ exitCode: EXIT_NOT_FOUND, code: "term_not_found", message: "Voice term not found" });
        const [removed] = current.splice(index, 1);
        await updateVoiceConfig({ terms: current });
        return {
          data: { removed, terms: current },
          renderText: () => `Removed voice term: ${removed?.term ?? requested}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "voice",
    subcommand: "terms clear",
    summary: "Clear the Host speech vocabulary",
    operatorOnly: true,
    mutating: true,
    handler: async ({ parsed, env }) => {
      requireOperatorMode(env);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const updateVoiceConfig = requireVoiceMethod(target.client, "updateVoiceConfig");
        await loadTerms(target);
        await updateVoiceConfig({ terms: [] });
        return { data: { terms: [] }, renderText: () => "Cleared Host voice vocabulary." };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "voice",
    subcommand: "terms reset",
    summary: "Restore the curated Ramulus speech vocabulary",
    operatorOnly: true,
    mutating: true,
    handler: async ({ parsed, env }) => {
      requireOperatorMode(env);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const updateVoiceConfig = requireVoiceMethod(target.client, "updateVoiceConfig");
        await loadTerms(target);
        const terms = DEFAULT_VOICE_TERMS.map((term) => ({ ...term }));
        const updated = await updateVoiceConfig({ terms });
        return { data: { terms: updated.terms ?? terms }, renderText: () => "Restored default Host voice vocabulary." };
      } finally {
        target.close();
      }
    },
  });
}
