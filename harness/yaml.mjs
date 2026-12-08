/**
 * Deterministic zero-dependency YAML 1.2 serializer & parser for benchmark reports.
 */

const YAML_SPECIAL_WORDS = new Set([
  "true",
  "false",
  "null",
  "~",
  "yes",
  "no",
  "on",
  "off",
  "y",
  "n",
]);

function needsQuotes(str) {
  if (str.length === 0) return true;
  if (/^\s|\s$/.test(str)) return true;
  if (YAML_SPECIAL_WORDS.has(str.toLowerCase())) return true;
  if (/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(str)) return true;
  if (/^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}|$)/.test(str)) return true;
  if (/^0[xXoObB][0-9a-fA-F_]+$/.test(str)) return true;
  if (/^[-?:,\[\]{}#&*!|>'"%@`]/.test(str)) return true;
  if (/:\s|:\s*$|\s#/.test(str)) return true;
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(str)) return true;
  return false;
}

function formatScalar(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "null";
    return Object.is(value, -0) ? "0" : String(value);
  }
  const str = String(value);
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(str)) {
    return JSON.stringify(str);
  }
  if (!needsQuotes(str)) return str;
  if (!str.includes("\n") && !str.includes("'")) {
    return `'${str}'`;
  }
  return JSON.stringify(str);
}

function serializeValue(value, indent, lines) {
  const pad = " ".repeat(indent);

  if (
    value === null ||
    value === undefined ||
    typeof value === "boolean" ||
    typeof value === "number"
  ) {
    lines.push(`${pad}${formatScalar(value)}`);
    return;
  }

  if (typeof value === "string") {
    if (value.includes("\n") && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
      const chomp = value.endsWith("\n") ? "|" : "|-";
      lines.push(`${pad}${chomp}`);
      const content = value.endsWith("\n") ? value.slice(0, -1) : value;
      for (const ln of content.split("\n")) {
        lines.push(`${" ".repeat(indent + 2)}${ln}`);
      }
      return;
    }
    lines.push(`${pad}${formatScalar(value)}`);
    return;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      lines.push(`${pad}[]`);
      return;
    }
    for (const item of value) {
      if (item !== null && typeof item === "object" && !Array.isArray(item)) {
        const entries = Object.entries(item);
        if (entries.length === 0) {
          lines.push(`${pad}- {}`);
          continue;
        }
        const [firstKey, firstVal] = entries[0];
        const keyStr = formatKey(firstKey);
        if (isInlineScalar(firstVal)) {
          lines.push(`${pad}- ${keyStr}: ${formatScalar(firstVal)}`);
        } else if (Array.isArray(firstVal) && firstVal.length === 0) {
          lines.push(`${pad}- ${keyStr}: []`);
        } else if (isPlainEmptyObject(firstVal)) {
          lines.push(`${pad}- ${keyStr}: {}`);
        } else {
          lines.push(`${pad}- ${keyStr}:`);
          serializeValue(firstVal, indent + 4, lines);
        }
        for (let i = 1; i < entries.length; i++) {
          const [k, v] = entries[i];
          serializeKeyValue(k, v, indent + 2, lines);
        }
      } else if (Array.isArray(item)) {
        if (item.length === 0) {
          lines.push(`${pad}- []`);
        } else {
          lines.push(`${pad}-`);
          serializeValue(item, indent + 2, lines);
        }
      } else if (typeof item === "string" && item.includes("\n")) {
        const chomp = item.endsWith("\n") ? "|" : "|-";
        lines.push(`${pad}- ${chomp}`);
        const content = item.endsWith("\n") ? item.slice(0, -1) : item;
        for (const ln of content.split("\n")) {
          lines.push(`${" ".repeat(indent + 4)}${ln}`);
        }
      } else {
        lines.push(`${pad}- ${formatScalar(item)}`);
      }
    }
    return;
  }

  if (typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      lines.push(`${pad}{}`);
      return;
    }
    for (const [k, v] of entries) {
      serializeKeyValue(k, v, indent, lines);
    }
  }
}

function isInlineScalar(v) {
  return (
    v === null ||
    v === undefined ||
    typeof v === "boolean" ||
    typeof v === "number" ||
    (typeof v === "string" && !v.includes("\n"))
  );
}

function isPlainEmptyObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0;
}

function formatKey(key) {
  const k = String(key);
  if (/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(k) && !YAML_SPECIAL_WORDS.has(k.toLowerCase())) {
    return k;
  }
  return formatScalar(k);
}

function serializeKeyValue(key, value, indent, lines) {
  const pad = " ".repeat(indent);
  const keyStr = formatKey(key);
  if (isInlineScalar(value)) {
    lines.push(`${pad}${keyStr}: ${formatScalar(value)}`);
  } else if (Array.isArray(value) && value.length === 0) {
    lines.push(`${pad}${keyStr}: []`);
  } else if (isPlainEmptyObject(value)) {
    lines.push(`${pad}${keyStr}: {}`);
  } else if (typeof value === "string" && value.includes("\n") && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
    const chomp = value.endsWith("\n") ? "|" : "|-";
    lines.push(`${pad}${keyStr}: ${chomp}`);
    const content = value.endsWith("\n") ? value.slice(0, -1) : value;
    for (const ln of content.split("\n")) {
      lines.push(`${" ".repeat(indent + 2)}${ln}`);
    }
  } else {
    lines.push(`${pad}${keyStr}:`);
    serializeValue(value, indent + 2, lines);
  }
}

export function stringifyYaml(data, headerComment = "") {
  const lines = [];
  if (headerComment) {
    for (const ln of headerComment.trimEnd().split("\n")) {
      lines.push(ln.startsWith("#") ? ln : `# ${ln}`);
    }
  }
  if (data !== null && typeof data === "object" && !Array.isArray(data) && Object.keys(data).length === 0) {
    lines.push("{}");
  } else {
    serializeValue(data, 0, lines);
  }
  return lines.join("\n") + "\n";
}

// --- Lightweight YAML parser for reading generated benchmark.yaml files ---

function stripComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && line[i - 1] !== "\\") {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble && (i === 0 || line[i - 1] === " ")) {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseScalar(raw) {
  const s = raw.trim();
  if (s === "" || s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "[]") return [];
  if (s === "{}") return {};
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isNaN(n)) return n;
  }
  return s;
}

function splitKeyValue(text) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && text[i - 1] !== "\\") inDouble = !inDouble;
    else if (ch === ":" && !inSingle && !inDouble) {
      if (i + 1 === text.length || text[i + 1] === " ") {
        return [parseKey(text.slice(0, i)), text.slice(i + 1).trim()];
      }
    }
  }
  return null;
}

function parseKey(raw) {
  const s = raw.trim();
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    return String(parseScalar(s));
  }
  return s;
}

export function parseYaml(text) {
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");
  const lines = [];
  for (let i = 0; i < rawLines.length; i++) {
    const cleaned = stripComment(rawLines[i]);
    if (cleaned.trim() === "") continue;
    const indent = cleaned.match(/^ */)[0].length;
    lines.push({ indent, text: cleaned.slice(indent), raw: rawLines[i], no: i });
  }
  if (lines.length === 0) return {};

  let idx = 0;

  function parseBlock(minIndent) {
    if (idx >= lines.length) return null;
    const isSeq = lines[idx].text === "-" || lines[idx].text.startsWith("- ");
    if (isSeq) return parseSequence(lines[idx].indent);
    return parseMapping(lines[idx].indent);
  }

  function parseBlockScalar(headerText, parentIndent) {
    const keepTrailing = headerText === "|";
    const out = [];
    let baseIndent = null;
    while (idx < lines.length && lines[idx].indent > parentIndent) {
      const ln = lines[idx];
      if (baseIndent === null) baseIndent = ln.indent;
      out.push(ln.raw.slice(baseIndent));
      idx++;
    }
    return keepTrailing ? out.join("\n") + "\n" : out.join("\n");
  }

  function isSeqLine(ln) {
    return ln.text === "-" || ln.text.startsWith("- ");
  }

  // Junta continuações de escalar multilinha (plain, 'simples' ou "duplas") como o PyYAML emite.
  // `first` é o texto já consumido da linha da chave/item; linhas mais indentadas que parentIndent são continuação.
  function gatherScalar(first, parentIndent) {
    const f = first.trim();
    let quote = null;
    if (f.startsWith('"') && !(f.length >= 2 && f.endsWith('"'))) quote = '"';
    else if (f.startsWith("'") && !(f.length >= 2 && f.endsWith("'"))) quote = "'";
    else if (f === "" || /^[\[{|>&*!%@`"']/.test(f)) return first;
    let text = f;
    let prev = lines[idx - 1];
    while (idx < lines.length && lines[idx].indent > parentIndent) {
      const nxt = lines[idx];
      const blanks = nxt.no - prev.no - 1;
      let piece = nxt.text.trim();
      if (quote === '"' && piece.startsWith("\\ ")) piece = piece.slice(1);
      if (blanks > 0) text += (quote === '"' ? "\\n" : "\n").repeat(blanks);
      else if (quote === '"' && text.endsWith("\\")) text = text.slice(0, -1);
      else text += " ";
      text += piece;
      prev = nxt;
      idx++;
      if (quote !== null && piece.endsWith(quote)) break;
    }
    return text;
  }

  function parseSequence(seqIndent) {
    const arr = [];
    while (idx < lines.length && lines[idx].indent === seqIndent) {
      const cur = lines[idx];
      if (cur.text !== "-" && !cur.text.startsWith("- ")) break;
      const rest = cur.text === "-" ? "" : cur.text.slice(2).trim();
      idx++;
      if (rest === "|" || rest === "|-") {
        arr.push(parseBlockScalar(rest, seqIndent));
        continue;
      }
      if (rest === "") {
        if (idx < lines.length && lines[idx].indent > seqIndent) {
          arr.push(parseBlock(lines[idx].indent));
        } else {
          arr.push(null);
        }
        continue;
      }
      const kv = splitKeyValue(rest);
      if (kv) {
        const obj = {};
        const [k, v] = kv;
        if (v === "|" || v === "|-") {
          obj[k] = parseBlockScalar(v, seqIndent + 2);
        } else if (v === "") {
          if (idx < lines.length && (lines[idx].indent > seqIndent + 2 || (lines[idx].indent === seqIndent + 2 && isSeqLine(lines[idx])))) {
            obj[k] = parseBlock(lines[idx].indent);
          } else {
            obj[k] = null;
          }
        } else {
          obj[k] = parseScalar(gatherScalar(v, seqIndent + 2));
        }
        if (idx < lines.length && lines[idx].indent === seqIndent + 2 && !lines[idx].text.startsWith("- ")) {
          const more = parseMapping(seqIndent + 2);
          Object.assign(obj, more);
        }
        arr.push(obj);
      } else {
        arr.push(parseScalar(gatherScalar(rest, seqIndent)));
      }
    }
    return arr;
  }

  function parseMapping(mapIndent) {
    const obj = {};
    while (idx < lines.length && lines[idx].indent === mapIndent) {
      const cur = lines[idx];
      if (cur.text === "-" || cur.text.startsWith("- ")) break;
      const kv = splitKeyValue(cur.text);
      if (!kv) {
        idx++;
        continue;
      }
      const [k, v] = kv;
      idx++;
      if (v === "|" || v === "|-") {
        obj[k] = parseBlockScalar(v, mapIndent);
      } else if (v === "") {
        if (idx < lines.length && (lines[idx].indent > mapIndent || (lines[idx].indent === mapIndent && isSeqLine(lines[idx])))) {
          obj[k] = parseBlock(lines[idx].indent);
        } else {
          obj[k] = null;
        }
      } else {
        obj[k] = parseScalar(gatherScalar(v, mapIndent));
      }
    }
    return obj;
  }

  return parseBlock(lines[0].indent);
}
