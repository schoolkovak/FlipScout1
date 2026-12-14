// Direct typescript-language-server query (the LSP plugin tool isn't available in cloud sessions).
// Usage: node scripts/lsp.mjs def|refs <file> <symbol>   e.g. node scripts/lsp.mjs def scripts/deal-alerts.mjs ddr4Speeds
// Finds the first line that uses <symbol> in <file>, then asks the server. Needs `typescript-language-server` on PATH (scripts/claude-setup.sh).
// shortcut: no jsconfig, so "refs" only sees files the server loaded (usually the same file); add a jsconfig.json if cross-file refs are needed.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const [kind, rel, symbol] = process.argv.slice(2);
if (!["def", "refs"].includes(kind) || !rel || !symbol) { console.error("usage: node scripts/lsp.mjs def|refs <file> <symbol>"); process.exit(2); }
const root = process.cwd(), file = resolve(rel), uri = "file://" + file, text = readFileSync(file, "utf8");
const lines = text.split("\n"), line = lines.findIndex(l => new RegExp(`\\b${symbol}\\b`).test(l));
if (line < 0) { console.error(`${symbol} not found in ${rel}`); process.exit(1); }
const character = lines[line].search(new RegExp(`\\b${symbol}\\b`));

const p = spawn("typescript-language-server", ["--stdio"]);
p.on("error", e => { console.error("typescript-language-server not available:", e.message); process.exit(1); });
let buf = "", id = 0; const wait = {};
p.stdout.on("data", d => {
  buf += d;
  for (;;) {
    const m = buf.match(/Content-Length: (\d+)\r\n\r\n/); if (!m) break;
    const s = m.index + m[0].length, n = +m[1]; if (buf.length < s + n) break;
    const msg = JSON.parse(buf.slice(s, s + n)); buf = buf.slice(s + n);
    if (msg.id && wait[msg.id]) wait[msg.id](msg.result);
  }
});
const send = (method, params, notify) => {
  const o = { jsonrpc: "2.0", method, params }; if (!notify) o.id = ++id;
  const j = JSON.stringify(o); p.stdin.write(`Content-Length: ${Buffer.byteLength(j)}\r\n\r\n${j}`);
  return notify ? null : new Promise(r => (wait[o.id] = r));
};
const timer = setTimeout(() => { console.error("language server timed out"); p.kill(); process.exit(1); }, 30000);
await send("initialize", { processId: null, rootUri: "file://" + root, capabilities: {} });
send("initialized", {}, true);
send("textDocument/didOpen", { textDocument: { uri, languageId: "javascript", version: 1, text } }, true);
const pos = { textDocument: { uri }, position: { line, character } };
const res = kind === "def" ? await send("textDocument/definition", pos) : await send("textDocument/references", { ...pos, context: { includeDeclaration: false } });
for (const r of [res || []].flat()) console.log(`${r.uri.replace("file://" + root + "/", "")}:${r.range.start.line + 1}`);
clearTimeout(timer); p.kill(); process.exit(0);
