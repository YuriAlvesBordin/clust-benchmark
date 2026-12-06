/**
 * Artifact collector: safely extracts generated project files from isolated task
 * workspaces, computes per-file SHA-256 + LOC metrics, and strips agent metadata.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const EXCLUDED_DIRS = new Set([
  ".git",
  ".clust",
  ".claude",
  ".codex",
  ".opencode",
  ".aider",
  ".venv",
  "venv",
  "node_modules",
  "__pycache__",
  ".pytest_cache",
  ".ruff_cache",
  ".mypy_cache",
  "target",
  "dist",
  "build",
]);

const EXCLUDED_EXACT = new Set([
  ".env",
  ".env.local",
  ".env.production",
  ".aider.chat.history.md",
  ".aider.input.history",
  ".aider.tags.cache.v3",
  ".bench_mcp.json",
  "admin.json",
  "license.json",
  "Cargo.toml",
  "Cargo.lock",
  "Thumbs.db",
  ".DS_Store",
]);

const EXCLUDED_EXTS = new Set([
  ".pyc",
  ".pyo",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".wasm",
  ".rs",
  ".rlib",
  ".pdb",
  ".obj",
  ".o",
  ".a",
]);

const LANG_BY_EXT = {
  ".py": "python",
  ".html": "html",
  ".htm": "html",
  ".css": "css",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".json": "json",
  ".md": "markdown",
  ".txt": "text",
  ".svg": "svg",
  ".yaml": "yaml",
  ".yml": "yaml",
};

export function detectLanguage(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return LANG_BY_EXT[ext] || "other";
}

export function countLines(text, language) {
  if (!text) return { lines: 0, code_lines: 0, comment_lines: 0, blank_lines: 0 };
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();

  let blank = 0;
  let comment = 0;
  let code = 0;
  let inBlockComment = false;

  for (const raw of rawLines) {
    const s = raw.trim();
    if (!s) {
      blank++;
      continue;
    }
    if (language === "python") {
      if (s.startsWith("#")) comment++;
      else code++;
    } else if (language === "css" || language === "javascript") {
      if (inBlockComment) {
        comment++;
        if (s.includes("*/")) inBlockComment = false;
      } else if (s.startsWith("//")) {
        comment++;
      } else if (s.startsWith("/*")) {
        comment++;
        if (!s.includes("*/")) inBlockComment = true;
      } else {
        code++;
      }
    } else if (language === "html" || language === "svg") {
      if (s.startsWith("<!--") && s.endsWith("-->")) comment++;
      else code++;
    } else {
      code++;
    }
  }

  return {
    lines: rawLines.length,
    code_lines: code,
    comment_lines: comment,
    blank_lines: blank,
  };
}

function shouldExclude(relPath, name) {
  if (EXCLUDED_EXACT.has(name)) return true;
  if (name.startsWith(".env.")) return true;
  const ext = path.extname(name).toLowerCase();
  if (EXCLUDED_EXTS.has(ext)) return true;
  if (relPath.toLowerCase().includes("clust-core") || relPath.toLowerCase().includes("clust-tui")) {
    return true;
  }
  return false;
}

export function collectWorkspaceArtifacts(workspaceDir, destProjectDir, projectRelPath) {
  fs.rmSync(destProjectDir, { recursive: true, force: true });
  fs.mkdirSync(destProjectDir, { recursive: true });

  const files = [];

  function walk(curDir, relPrefix) {
    const entries = fs.readdirSync(curDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const full = path.join(curDir, ent.name);
      if (ent.isDirectory()) {
        if (EXCLUDED_DIRS.has(ent.name)) continue;
        walk(full, rel);
      } else if (ent.isFile()) {
        if (shouldExclude(rel, ent.name)) continue;
        const dst = path.join(destProjectDir, ...rel.split("/"));
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(full, dst);

        const buf = fs.readFileSync(dst);
        const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
        const language = detectLanguage(rel);
        const isBinary = buf.includes(0);
        const counts = isBinary
          ? { lines: 0, code_lines: 0, comment_lines: 0, blank_lines: 0 }
          : countLines(buf.toString("utf8"), language);

        files.push({
          path: `${projectRelPath}/${rel}`.replace(/\\/g, "/"),
          bytes: buf.length,
          ...counts,
          language,
          sha256,
        });
      }
    }
  }

  if (fs.existsSync(workspaceDir)) {
    walk(workspaceDir, "");
  }

  return {
    output_dir: projectRelPath,
    file_count: files.length,
    total_bytes: files.reduce((s, f) => s + f.bytes, 0),
    total_lines: files.reduce((s, f) => s + f.lines, 0),
    total_code_lines: files.reduce((s, f) => s + f.code_lines, 0),
    files,
  };
}
