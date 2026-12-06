#!/usr/bin/env node
/**
 * Security & integrity guard for clust-benchmark submissions.
 *
 * Enforces strict path allowlist for `<agent-name>` branches (`models/<model>/...`),
 * blocks agent source code, dotfiles, binaries, and secrets, and verifies
 * SHA-256 integrity of every generated project file against `benchmark.yaml`.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseYaml } from "../harness/yaml.mjs";

const ALLOWED_TOP_FILES = new Set(["benchmark.yaml", "REPORT.md", ".github/workflows/evaluate.yml"]);
const ALLOWED_MODEL_FILE_RE = /^models\/[a-z0-9._-]+\/(?:benchmark\.yaml|REPORT\.md|projects\/(?:ascii-tetris|conway-life|liquid-sim)\/.+)$/i;
const ALLOWED_ROOT_PROJECT_PREFIXES = [
  "projects/ascii-tetris/",
  "projects/conway-life/",
  "projects/liquid-sim/",
];

const FORBIDDEN_PATH_RE = [
  /(?:^|\/)\.clust(?:\/|$)/i,
  /(?:^|\/)\.claude(?:\/|$)/i,
  /(?:^|\/)\.codex(?:\/|$)/i,
  /(?:^|\/)\.env(?:\.|$)/i,
  /(?:^|\/)(?:admin|license)\.json$/i,
  /(?:^|\/)Cargo\.(?:toml|lock)$/i,
  /(?:^|\/)clust-(?:core|tui|cli|mcp|memory)/i,
  /\.rs$/i,
  /\.(?:exe|dll|so|dylib|wasm|pdb|rlib|a|o|obj)$/i,
];

const SECRET_PATTERNS = [
  { name: "anthropic_key", re: /\bsk-ant-[A-Za-z0-9_-]{16,}/ },
  { name: "openai_key", re: /\bsk-(?:proj|svcacct|live|test)-[A-Za-z0-9_-]{16,}/ },
  { name: "nvidia_key", re: /\bnvapi-[A-Za-z0-9_-]{16,}/ },
  { name: "github_token", re: /\b(?:gho|ghp|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/ },
  { name: "google_api_key", re: /\bAIza[0-9A-Za-z_-]{25,}/ },
  { name: "private_key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: "bearer_secret", re: /Authorization:\s*Bearer\s+[A-Za-z0-9._-]{24,}/i },
];

function hasBinaryMagic(buf) {
  if (buf.length < 4) return false;
  if (buf[0] === 0x4d && buf[1] === 0x5a) return "PE_EXECUTABLE";
  if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return "ELF_BINARY";
  if (buf[0] === 0x00 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d) return "WASM_BINARY";
  if (
    (buf[0] === 0xfe && buf[1] === 0xed && buf[2] === 0xfa && (buf[3] === 0xce || buf[3] === 0xcf)) ||
    (buf[0] === 0xcf && buf[1] === 0xfa && buf[2] === 0xed && buf[3] === 0xfe)
  ) {
    return "MACHO_BINARY";
  }
  return false;
}

function walkFiles(rootDir) {
  const results = [];
  function rec(cur, rel) {
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name === ".git") continue;
      const nextRel = rel ? `${rel}/${ent.name}` : ent.name;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) rec(full, nextRel);
      else if (ent.isFile()) results.push({ rel: nextRel.replace(/\\/g, "/"), full });
    }
  }
  if (fs.existsSync(rootDir)) rec(rootDir, "");
  return results;
}

function verifyYamlHashes({ root, files, absYaml, hashMismatches }) {
  if (!fs.existsSync(absYaml)) {
    hashMismatches.push(`Missing YAML file: ${absYaml}`);
    return;
  }
  const yamlDir = path.dirname(absYaml);
  const relPrefix = path.relative(root, yamlDir).replace(/\\/g, "/");
  const projectPrefix = relPrefix && relPrefix !== "." ? `${relPrefix}/projects/` : "projects/";

  const report = parseYaml(fs.readFileSync(absYaml, "utf8"));
  const expectedHashes = new Map();
  for (const task of report?.tasks || []) {
    for (const af of task?.artifacts?.files || []) {
      const fullRel = relPrefix && relPrefix !== "." ? `${relPrefix}/${af.path}` : af.path;
      expectedHashes.set(fullRel.replace(/\\/g, "/"), af.sha256);
    }
  }

  for (const [fullRel, expectedSha] of expectedHashes.entries()) {
    const target = path.join(root, ...fullRel.split("/"));
    if (!fs.existsSync(target)) {
      hashMismatches.push(`${fullRel}: missing file`);
      continue;
    }
    const actualSha = crypto.createHash("sha256").update(fs.readFileSync(target)).digest("hex");
    if (actualSha !== expectedSha) {
      hashMismatches.push(`${fullRel}: sha256 mismatch (expected ${expectedSha}, got ${actualSha})`);
    }
  }

  for (const f of files) {
    if (f.rel.startsWith(projectPrefix) && !expectedHashes.has(f.rel)) {
      hashMismatches.push(`${f.rel}: untracked file under ${projectPrefix} not recorded in ${path.basename(absYaml)}`);
    }
  }
}

export function auditSubmission({
  dir,
  yamlPath = null,
  verifyHashes = false,
  strictLayout = true,
}) {
  const root = path.resolve(dir);
  const files = walkFiles(root);
  const forbiddenFiles = [];
  const secretHits = [];
  const hashMismatches = [];
  let leakedAgentSource = false;

  for (const f of files) {
    if (strictLayout) {
      const allowed =
        ALLOWED_TOP_FILES.has(f.rel) ||
        ALLOWED_MODEL_FILE_RE.test(f.rel) ||
        ALLOWED_ROOT_PROJECT_PREFIXES.some((p) => f.rel.startsWith(p));
      if (!allowed) {
        forbiddenFiles.push(`${f.rel} (outside submission allowlist)`);
      }
    }

    for (const re of FORBIDDEN_PATH_RE) {
      if (re.test(f.rel)) {
        forbiddenFiles.push(f.rel);
        if (/\.rs$|Cargo\.(?:toml|lock)|\.clust|clust-(?:core|tui)/i.test(f.rel)) {
          leakedAgentSource = true;
        }
        break;
      }
    }

    const buf = fs.readFileSync(f.full);
    const magic = hasBinaryMagic(buf);
    if (magic) {
      forbiddenFiles.push(`${f.rel} (${magic})`);
    }

    if (!buf.includes(0)) {
      const text = buf.toString("utf8");
      for (const pat of SECRET_PATTERNS) {
        if (pat.re.test(text)) {
          secretHits.push(`${f.rel} (${pat.name})`);
        }
      }
    }
  }

  if (verifyHashes) {
    if (yamlPath) {
      verifyYamlHashes({ root, files, absYaml: path.resolve(yamlPath), hashMismatches });
    } else {
      const modelYamls = files
        .filter((f) => /^models\/[^/]+\/benchmark\.yaml$/.test(f.rel))
        .map((f) => f.full);
      const rootYaml = path.join(root, "benchmark.yaml");
      const targets = modelYamls.length > 0 ? modelYamls : fs.existsSync(rootYaml) ? [rootYaml] : [];
      if (targets.length === 0) {
        hashMismatches.push("No benchmark.yaml files found under submission");
      } else {
        for (const absYaml of targets) {
          verifyYamlHashes({ root, files, absYaml, hashMismatches });
        }
      }
    }
  }

  const uniqueForbidden = [...new Set(forbiddenFiles)];
  const passed =
    uniqueForbidden.length === 0 &&
    secretHits.length === 0 &&
    hashMismatches.length === 0;

  return {
    passed,
    checked_at: new Date().toISOString(),
    scanned_files: files.length,
    leaked_agent_source_detected: leakedAgentSource,
    secrets_detected: secretHits.length > 0,
    forbidden_files: uniqueForbidden,
    secret_hits: secretHits,
    hash_mismatches: hashMismatches,
  };
}

function parseArgs(argv) {
  const opts = { dir: ".", yaml: null, verifyHashes: false, strictLayout: true, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dir") opts.dir = argv[++i];
    else if (a === "--yaml") opts.yaml = argv[++i];
    else if (a === "--verify-hashes") opts.verifyHashes = true;
    else if (a === "--no-strict-layout") opts.strictLayout = false;
    else if (a === "--json") opts.json = true;
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const result = auditSubmission({
    dir: opts.dir,
    yamlPath: opts.yaml,
    verifyHashes: opts.verifyHashes,
    strictLayout: opts.strictLayout,
  });
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Security audit: ${result.passed ? "PASSED" : "FAILED"} (${result.scanned_files} files scanned)`);
    if (result.forbidden_files.length) console.error("Forbidden files:", result.forbidden_files);
    if (result.secret_hits.length) console.error("Secret hits:", result.secret_hits);
    if (result.hash_mismatches.length) console.error("Hash mismatches:", result.hash_mismatches);
  }
  process.exit(result.passed ? 0 : 1);
}
