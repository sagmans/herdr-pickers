// Validator for markdownlint-cli2 options files (.markdownlint-cli2.jsonc and
// .markdownlint-cli2.yaml), used by lib/checks/markdown.sh before the linter
// runs. Copied from the shared hook template.
// Declarative options files can still make markdownlint-cli2 load JavaScript
// (customRules, markdownItPlugins, outputFormatters, modulePaths), which would
// run code from the commit inside the hook, and "fix" would repair the
// temporary copy so findings never show. Only the top-level keys below are
// accepted (deny by default), so a key added by a later release is refused
// until it is reviewed.
// .jsonc files are parsed as JSON with comments and trailing commas; .yaml
// files must use strict JSON syntax (no // or /* comments, which are plain
// YAML scalars rather than comments). Passing --canonicalize rewrites each
// validated disposable copy as strict JSON containing only allowlisted keys,
// eliminating parser differentials between this validator and markdownlint-cli2.
// Usage: node markdownlint-options.cjs [--canonicalize] <file>...
"use strict";

const fs = require("node:fs");

// Options with no code loading and no effect on which findings are reported,
// beyond what the reviewed file states (ignores, front matter, inline config).
const ALLOWED_KEYS = new Set([
  "$schema",
  "config",
  "frontMatter",
  "gitignore",
  "globs",
  "ignores",
  "noBanner",
  "noInlineConfig",
  "noProgress",
  "showFound",
]);
const EXIT_PROBLEMS = 1;
const EXIT_USAGE = 2;
const BYTE_ORDER_MARK = "\uFEFF";
const CANONICALIZE_FLAG = "--canonicalize";

// stringEnd returns the index just past the JSON string that opens at i.
function stringEnd(text, i) {
  let j = i + 1;
  while (j < text.length && text[j] !== '"') {
    j += text[j] === "\\" ? 2 : 1;
  }
  return j + 1;
}

// Match every line terminator jsonc-parser recognizes so a lone \r, \u2028, or
// \u2029 cannot terminate a // comment in markdownlint-cli2 while remaining
// hidden inside this validator's comment span.
function lineCommentEnd(text, start) {
  let j = start + 2;
  while (j < text.length) {
    const ch = text[j];
    if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") {
      return j;
    }
    j += 1;
  }
  return text.length;
}

// commentEnd returns the index just past the comment that opens at i, or -1
// when no comment opens there.
function commentEnd(text, i) {
  if (text[i] !== "/") return -1;
  if (text[i + 1] === "/") return lineCommentEnd(text, i);
  if (text[i + 1] === "*") {
    const end = text.indexOf("*/", i + 2);
    if (end < 0) throw new Error("unterminated block comment");
    return end + 2;
  }
  return -1;
}

// stripJsonc turns JSON with comments into strict JSON: comments become
// spaces (so error positions keep their place) and a comma before a closing
// bracket is dropped. Text inside strings is copied unchanged.
function stripJsonc(text) {
  const out = [];
  let i = 0;
  let pendingComma = -1;
  while (i < text.length) {
    const c = text[i];
    const skip = commentEnd(text, i);
    if (skip >= 0) {
      out.push(text.slice(i, skip).replace(/[^\n]/g, " "));
      i = skip;
      continue;
    }
    if ((c === "}" || c === "]") && pendingComma >= 0) out[pendingComma] = " ";
    if (c === ",") pendingComma = out.length;
    else if (!/\s/.test(c)) pendingComma = -1;
    const next = c === '"' ? stringEnd(text, i) : i + 1;
    out.push(text.slice(i, next));
    i = next;
  }
  return out.join("");
}

function isYamlFile(file) {
  const lower = file.toLowerCase();
  return lower.endsWith(".yaml") || lower.endsWith(".yml");
}

// validateFile checks one options file and returns { problems, clean }.
function validateFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    return {
      problems: [`cannot read the file (${error.code || error.message})`],
      clean: null,
    };
  }
  if (text.startsWith(BYTE_ORDER_MARK)) text = text.slice(1);
  let options;
  try {
    // YAML treats // and /* as plain scalars rather than comments, so .yaml
    // options files must parse as strict JSON without comment stripping.
    options = isYamlFile(file) ? JSON.parse(text) : JSON.parse(stripJsonc(text));
  } catch (error) {
    const expected = isYamlFile(file) ? "strict JSON" : "JSON with comments";
    return {
      problems: [`cannot parse it as ${expected} (${error.message}); write it in that form`],
      clean: null,
    };
  }
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    return { problems: ["the top level must be an object"], clean: null };
  }
  const problems = Object.keys(options)
    .filter((key) => !ALLOWED_KEYS.has(key))
    .map((key) => `key "${key}" is not allowed (allowed: ${[...ALLOWED_KEYS].join(", ")})`);
  if (problems.length > 0) return { problems, clean: null };
  const clean = Object.create(null);
  for (const key of Object.keys(options)) {
    clean[key] = options[key];
  }
  return { problems: [], clean };
}

function main(argv) {
  let canonicalize = false;
  const files = [];
  for (const arg of argv) {
    if (arg === CANONICALIZE_FLAG && files.length === 0) {
      canonicalize = true;
    } else {
      files.push(arg);
    }
  }
  if (files.length === 0) {
    process.stderr.write("usage: node markdownlint-options.cjs [--canonicalize] <file>...\n");
    return EXIT_USAGE;
  }
  let failed = false;
  for (const file of files) {
    const { problems, clean } = validateFile(file);
    for (const problem of problems) {
      process.stdout.write(`${file}: ${problem}\n`);
      failed = true;
    }
    if (problems.length === 0 && canonicalize && clean !== null) {
      fs.writeFileSync(file, `${JSON.stringify(clean, null, 2)}\n`, "utf8");
    }
  }
  return failed ? EXIT_PROBLEMS : 0;
}

process.exitCode = main(process.argv.slice(2));
