import fs from "node:fs";
import path from "node:path";
import {
  finalizeCompilation,
  prepareCompilation,
  recordState,
} from "./compiler.js";
import type { ArticleRegistry } from "./types.js";

interface ParsedArgs {
  command: string;
  positional: string[];
  flags: Record<string, string>;
}

function main(): void {
  try {
    const parsed = parseArgs(process.argv.slice(2));
    switch (parsed.command) {
      case "prepare":
        respond(
          prepareCompilation(
            requiredArg(parsed, "wiki-root", 0),
            requiredArg(parsed, "source", 1),
          ),
        );
        return;

      case "finalize":
        respond(
          finalizeCompilation(
            requiredArg(parsed, "llm-output", 2),
            requiredArg(parsed, "wiki-root", 0),
            requiredArg(parsed, "source", 1),
          ),
        );
        return;

      case "record":
        respond(runRecord(parsed));
        return;

      case "help":
      case "--help":
      case "-h":
      default:
        printUsage();
        process.exit(parsed.command === "help" ? 0 : 1);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    respondError(message, suggestForCommand(process.argv[2] ?? ""));
  }
}

function runRecord(parsed: ParsedArgs) {
  const wikiRoot = requiredArg(parsed, "wiki-root", 0);
  const sourcePath = requiredArg(parsed, "source", 1);
  const finalizeFile = parsed.flags["finalize-file"] ?? parsed.positional[2];
  const acceptedPathsFile = parsed.flags["accepted-paths-file"];
  const registryFile = parsed.flags["registry-file"];

  let acceptedPaths: string[];
  let updatedRegistry: ArticleRegistry;

  if (finalizeFile) {
    const payload = readJsonFile(resolveCliPath(finalizeFile));
    acceptedPaths = extractAcceptedPaths(payload);
    updatedRegistry = extractUpdatedRegistry(payload);
  } else if (acceptedPathsFile && registryFile) {
    const acceptedPayload = readJsonFile(resolveCliPath(acceptedPathsFile));
    acceptedPaths = extractAcceptedPaths(acceptedPayload);
    updatedRegistry = extractUpdatedRegistry(readJsonFile(resolveCliPath(registryFile)));
  } else {
    throw new Error("record requires --finalize-file or both --accepted-paths-file and --registry-file");
  }

  return recordState(wikiRoot, sourcePath, acceptedPaths, updatedRegistry);
}

function parseArgs(argv: string[]): ParsedArgs {
  const [command = "help", ...rest] = argv;
  const positional: string[] = [];
  const flags: Record<string, string> = {};

  for (let index = 0; index < rest.length; index++) {
    const token = rest[index];
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }

    const key = token.slice(2);
    const value = rest[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`Missing value for --${key}`);
    }
    flags[key] = value;
    index++;
  }

  return { command, positional, flags };
}

function requiredArg(parsed: ParsedArgs, flag: string, positionalIndex: number): string {
  const value = parsed.flags[flag] ?? parsed.positional[positionalIndex];
  if (!value) {
    throw new Error(`Missing required argument: ${flag}`);
  }
  return value;
}

function readJsonFile(filePath: string): unknown {
  if (!fs.existsSync(filePath)) {
    throw new Error(`JSON file not found: ${filePath}`);
  }

  return JSON.parse(fs.readFileSync(filePath, "utf-8"));
}

function extractAcceptedPaths(payload: unknown): string[] {
  if (Array.isArray(payload) && payload.every((value) => typeof value === "string")) {
    return payload;
  }

  if (!isObject(payload)) {
    throw new Error("Could not parse accepted paths payload");
  }

  if (Array.isArray(payload.acceptedPaths) && payload.acceptedPaths.every((value) => typeof value === "string")) {
    return payload.acceptedPaths as string[];
  }

  if (Array.isArray(payload.accepted)) {
    const paths = payload.accepted
      .map((entry) => (isObject(entry) && typeof entry.path === "string" ? entry.path : null))
      .filter((entry): entry is string => entry !== null);
    if (paths.length === payload.accepted.length) {
      return paths;
    }
  }

  throw new Error("Could not parse accepted paths payload");
}

function extractUpdatedRegistry(payload: unknown): ArticleRegistry {
  if (isArticleRegistry(payload)) {
    return payload;
  }

  if (isObject(payload) && isArticleRegistry(payload.updatedRegistry)) {
    return payload.updatedRegistry;
  }

  throw new Error("Could not parse updated registry payload");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isArticleRegistry(value: unknown): value is ArticleRegistry {
  return (
    isObject(value) &&
    isObject(value.slugs) &&
    isObject(value.aliases)
  );
}

function resolveCliPath(filePath: string): string {
  return path.isAbsolute(filePath) ? filePath : path.resolve(process.cwd(), filePath);
}

function respond(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

function respondError(error: string, suggestion: string): void {
  process.stdout.write(`${JSON.stringify({ error, suggestion }, null, 2)}\n`);
  process.exit(1);
}

function suggestForCommand(command: string): string {
  switch (command) {
    case "prepare":
      return "Verify the wiki root and source path, then rerun prepare.";
    case "finalize":
      return "Write the raw LLM response to a temp file and pass that file path to finalize.";
    case "record":
      return "Write the accepted articles to disk first, then rerun record with the saved finalize JSON.";
    default:
      return "Run the command with --help for usage.";
  }
}

function printUsage(): void {
  process.stdout.write(`Usage:
  dreamwiki-core.mjs prepare <wikiRoot> <sourcePath>
  dreamwiki-core.mjs finalize <wikiRoot> <sourcePath> <llmOutputPath>
  dreamwiki-core.mjs record <wikiRoot> <sourcePath> <finalizeResultPath>

Flags:
  --wiki-root <path>
  --source <path>
  --llm-output <path>
  --finalize-file <path>
  --accepted-paths-file <path>
  --registry-file <path>
`);
}

main();
