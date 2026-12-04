// A lazy file browser for the focused pane's folder, with bounded previews.
// 日本語版: このマシンのファイルはその場で編集できる。VS Code のように、開いたファイルはタブで並び、未保存の変更はタブを切り替えても残る。
// cmd-s で保存、「破棄」で保存されている内容に戻す。cmd-f で検索、cmd-alt-f で置換、ctrl-g で行へ移動、alt-z で折り返し。
import { View, div, svg, image } from "gpui-kit";
import { exists, mkdir, writeFile } from "fs/promises";
import { Buffer } from "buffer";
import { v_flex, h_flex, Editor, EditorState, InputState, Input, TextView } from "gpui-base";
import { tokenize, langOf, syntaxColor, untab, splitHits, matchRanges } from "./highlight.js";
import { spaces, panes, focused, exec, readTextFile, writeTextFile, home, openOverlay, notify, watchFolder, theme, settings, window, props, closeOverlay, layout, shared, terminals } from "herdr";

// 日本語版: このコピーが今見えているか。隠れているパネルは git を走らせない（ホームのような巨大なリポジトリで数十秒かかり、次の読み込みを止めていた）。
function findNode(n, id) { if (!n) return null; if (n.id === id) return n; for (const c of n.children ?? []) { const r = findNode(c, id); if (r) return r; } return null; }
function shown(name) {
  const p = props() ?? {};
  if (p.overlay) return true;
  const root = layout();
  const [col, stack, child] = p.wide ? ["wt-panel", "wt-panel-body", `wt-${name}`] : ["panel", "panel-body", name];
  const c = findNode(root, col), s = findNode(root, stack);
  if (!c || !s) return true;
  return !c.hidden && s.active === child;
}

// 日本語版: ターミナルで選んだ（ダブルクリック・ドラッグ）文字列から「ファイル:行」を読み取る。
// Herdr はリンクのクリックを mod に渡さないので、選択時に自動でコピーされたクリップボードを見る。
function parseRef(text, root) {
  if (!text || text.length > 400 || text.includes("://")) return null;
  const m = /(?:^|[\s(\[「『'"`])((?:[\w@.~+-]+\/)*[\w@~+-][\w@.~+-]*\.[A-Za-z][A-Za-z0-9]{0,7})(?::(\d+)(?:[-–](\d+))?)?/.exec(text.trim().split("\n")[0]);
  if (!m) return null;
  let path = m[1].replace(/^\.\//, "");
  if (root && path.startsWith(root + "/")) path = path.slice(root.length + 1);
  const line = m[2] ? Number(m[2]) : null, end = m[3] ? Number(m[3]) : line;
  return { path, line, end: end && line && end >= line ? end : line };
}
function selectionKey() {
  const list = terminals().filter((t) => t.selection).map((t) => `${t.address}:${JSON.stringify(t.selection)}`);
  return list.length ? list.join("|") : null;
}
// 選択が止まってから（ドラッグ中は待つ）クリップボードを読み、ファイル参照なら onRef を呼ぶ。
function watchSelection(view, cx, onRef) {
  const k = selectionKey();
  if (k === view.selKey) return;
  const before = new Set((view.selKey ?? "").split("|"));
  view.selKey = k;
  // 選択が消えただけのとき（新しく選んだものがないとき）は何もしない。
  if (!k || k.split("|").every((e) => before.has(e))) return;
  cx.spawn(async (cx) => {
    await cx.sleep(350);
    if (view.selKey !== k) return;
    const ref = parseRef(cx.read_from_clipboard(), view.root);
    if (ref) await onRef(ref, cx);
  });
}

// 日本語版: 検索。ファイル名（部分一致・あいまい一致）と内容（ripgrep）。大文字小文字・単語単位・正規表現を切り替えられる。
// 日本語版: 右クリックで相対パス・絶対パスをコピーするメニュー（ja-menu の "path"）。
function pathMenu(rel, abs, dir, ops) {
  openOverlay({ mod: "ja-menu", kind: "popup", width: 200, height: 220, props: { tab: "path", target: { rel, abs, dir: Boolean(dir), ops } } });
}
const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function matcher(q, opt) {
  const src = opt.regex ? q : escapeRe(q);
  return new RegExp(opt.word ? `\\b(?:${src})\\b` : src, opt.case ? "g" : "gi");
}
function fuzzy(q, s) {
  let i = 0;
  for (const c of s) if (c === q[i]) i++;
  return i === q.length;
}
async function listFiles(root, on) {
  const r = await exec("rg", ["--files", "--hidden", "-g", "!.git", "-g", "!node_modules"], { cwd: root, on, timeout: 20000 }).catch(() => null);
  let out = r && r.code <= 1 ? r.stdout : null;
  if (out === null) {
    const g = await exec("git", ["ls-files", "-co", "--exclude-standard"], { cwd: root, on, timeout: 20000 }).catch(() => null);
    out = g?.code === 0 ? g.stdout : "";
  }
  return out.split("\n").filter(Boolean).slice(0, 100000).sort();
}
function lineRange(text, from, to) {
  const lines = text.split("\n");
  if (from > lines.length) return null;
  let start = 0;
  for (let i = 0; i < from - 1; i++) start += lines[i].length + 1;
  let end = start;
  for (let i = from - 1; i < Math.min(to, lines.length); i++) end += lines[i].length + 1;
  return { start, end: Math.max(start, end - 1) };
}

// 日本語版: ホームフォルダ自体のリポジトリ（dotfiles 管理など）。未追跡が膨大で git が数十秒かかるので、変更を調べない。
const isHome = (path) => /^(\/Users\/[^/]+|\/home\/[^/]+|\/root)\/?$/.test(path ?? "");
// 日本語版: 一覧と中身の境目をドラッグで動かす。幅はこのコピーの種類ごとに覚える。
function splitter(view, storeKey, fallback, t) {
  if (view.splitW === undefined) { let w = null; try { w = Number(localStorage.getItem(storeKey)); } catch {} view.splitW = w > 0 ? w : fallback; }
  const handle = h_flex().id("split-handle").w(7).h_full().flex_none().justify_center().cursor_col_resize()
    .on_hover((on, cx) => { view.splitHover = on; cx.notify(); })
    .child(div().w(view.drag || view.splitHover ? 3 : 1).h_full().bg(view.drag || view.splitHover ? t.accent : t.border))
    .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); view.drag = { x: e.position.x, w: view.splitW }; cx.notify(); });
  const track = (el) => el
    .on_mouse_move((e, cx) => {
      if (!view.drag) return;
      const max = Math.max(200, (e.bounds?.size?.width ?? e.bounds?.width ?? 2000) - 260);
      view.splitW = Math.round(Math.min(max, Math.max(160, view.drag.w + e.position.x - view.drag.x)));
      cx.notify();
    })
    .on_mouse_up("left", (_e, cx) => {
      if (!view.drag) return;
      view.drag = null; try { localStorage.setItem(storeKey, String(view.splitW)); } catch {}
      cx.notify();
    });
  return { width: view.splitW, handle, track };
}
function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
// 日本語版: プレビューの言語名（ハイライタの名前に合わせる）。
const LANG = { js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript", ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx",
  rb: "ruby", rake: "ruby", gemspec: "ruby", ru: "ruby", py: "python", sh: "bash", bash: "bash", zsh: "bash", yml: "yaml", yaml: "yaml", toml: "toml",
  json: "json", jsonc: "json", md: "markdown", markdown: "markdown", mdx: "markdown", html: "html", htm: "html", vue: "html", svelte: "svelte", erb: "erb",
  css: "css", scss: "css", go: "go", rs: "rust", java: "java", kt: "kotlin", swift: "swift", php: "php", sql: "sql", c: "c", h: "c", cpp: "cpp", cc: "cpp", hpp: "cpp",
  cs: "csharp", lua: "lua", ex: "elixir", exs: "elixir", graphql: "graphql", gql: "graphql", proto: "proto", diff: "diff", patch: "diff", zig: "zig", scala: "scala" };
const LANG_FILE = { gemfile: "ruby", rakefile: "ruby", dockerfile: "bash", makefile: "make", ".zshrc": "bash", ".bashrc": "bash" };
function langFor(path) {
  const base = path.split("/").pop().toLowerCase();
  return LANG_FILE[base] ?? (base.startsWith(".env") ? "bash" : LANG[extOf(path)] ?? (extOf(path) || "text"));
}
// VS Code の Dark+ / Light+ に近い色（変更の差分表示と同じ）。
const DARK = { keyword: "#569cd6", string: "#ce9178", "string.escape": "#d7ba7d", comment: "#6a9955", function: "#dcdcaa", type: "#4ec9b0", number: "#b5cea8", boolean: "#569cd6", constant: "#4fc1ff",
  property: "#9cdcfe", variable: "#9cdcfe", operator: "#d4d4d4", punctuation: "#a0a0a0", tag: "#569cd6", attribute: "#9cdcfe", text: "#d4d4d4" };
const LIGHT = { keyword: "#0000ff", string: "#a31515", "string.escape": "#ee0000", comment: "#008000", function: "#795e26", type: "#267f99", number: "#098658", boolean: "#0000ff", constant: "#0070c1",
  property: "#001080", variable: "#001080", operator: "#000000", punctuation: "#404040", tag: "#800000", attribute: "#e50000", text: "#1f1f1f" };
function palette(t) {
  const hex = /^#([0-9a-f]{6})/i.exec(t.background ?? "")?.[1];
  const light = hex ? (parseInt(hex.slice(0, 2), 16) * 299 + parseInt(hex.slice(2, 4), 16) * 587 + parseInt(hex.slice(4, 6), 16) * 114) / 1000 > 140 : false;
  return light ? LIGHT : DARK;
}
// 日本語版: ステータスバーに出す言語名（VS Code の表記）。
const LANG_NAME = { javascript: "JavaScript", typescript: "TypeScript", tsx: "TypeScript JSX", ruby: "Ruby", python: "Python", bash: "Shell Script", yaml: "YAML", toml: "TOML",
  json: "JSON", markdown: "Markdown", html: "HTML", svelte: "Svelte", erb: "ERB", css: "CSS", go: "Go", rust: "Rust", java: "Java", kotlin: "Kotlin", swift: "Swift", php: "PHP",
  sql: "SQL", c: "C", cpp: "C++", csharp: "C#", lua: "Lua", elixir: "Elixir", graphql: "GraphQL", proto: "Protocol Buffers", diff: "Diff", zig: "Zig", scala: "Scala", make: "Makefile", text: "プレーンテキスト" };
// 日本語版: ファイルアイコンの色（拡張子ごと。vscode-icons に近い色）。
const ICON_COLOR = { js: "#e8d44d", mjs: "#e8d44d", cjs: "#e8d44d", jsx: "#61dafb", ts: "#3178c6", mts: "#3178c6", cts: "#3178c6", tsx: "#61dafb", json: "#cbcb41", jsonc: "#cbcb41",
  md: "#519aba", markdown: "#519aba", mdx: "#519aba", rb: "#cc342d", erb: "#cc342d", rake: "#cc342d", py: "#3d7ab3", go: "#00add8", rs: "#dea584", java: "#e76f00", kt: "#a97bff",
  swift: "#f05138", php: "#8892bf", css: "#42a5f5", scss: "#cd6799", html: "#e34c26", htm: "#e34c26", vue: "#41b883", svelte: "#ff3e00", sh: "#89e051", bash: "#89e051", zsh: "#89e051",
  yml: "#cb4b16", yaml: "#cb4b16", toml: "#9c4221", sql: "#dad8d8", c: "#599eff", h: "#a074c4", cpp: "#f34b7d", cs: "#68217a", lua: "#51a0cf", ex: "#a074c4", exs: "#a074c4",
  graphql: "#e535ab", gql: "#e535ab", lock: "#8a8a8a", env: "#faf743", svg: "#ffb13b", png: "#a074c4", jpg: "#a074c4", jpeg: "#a074c4", gif: "#a074c4", webp: "#a074c4" };
const iconColor = (path, t) => ICON_COLOR[extOf(path)] ?? (/^\.env/.test(path.split("/").pop()) ? ICON_COLOR.env : t.muted);
// 日本語版: ファイルのインデントを推定する（タブかスペースか、何文字か）。先頭 2,000 行だけ見る。
function detectIndent(text) {
  let tabs = 0, spaces = 0, prev = 0;
  const steps = {};
  for (const line of text.split("\n", 2000)) {
    if (line.startsWith("\t")) { tabs++; continue; }
    const m = /^( +)\S/.exec(line);
    if (!m) { if (/\S/.test(line)) prev = 0; continue; }
    spaces++;
    const d = Math.abs(m[1].length - prev);
    prev = m[1].length;
    if (d >= 2 && d <= 8) steps[d] = (steps[d] ?? 0) + 1;
  }
  if (tabs > spaces) return { tabs: true, size: 4 };
  const size = Number(Object.entries(steps).sort((a, b) => b[1] - a[1])[0]?.[0]);
  return { tabs: false, size: size || 2 };
}
// 日本語版: カーソル位置（1 始まりの行・列）。
function lineCol(text, offset) {
  let line = 1, from = 0, i;
  while ((i = text.indexOf("\n", from)) >= 0 && i < offset) { line++; from = i + 1; }
  return { line, col: offset - from + 1 };
}
const PER_FOLDER = 500, TOTAL = 5000;
// 日本語版: マークダウンはレンダリングして、画像はそのまま表示する。
const IMG = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico", "tif", "tiff", "avif"]);
const MD = new Set(["md", "markdown", "mdx"]);
const extOf = (path) => (/\.([^./]+)$/.exec(path ?? "")?.[1] ?? "").toLowerCase();
// フォルダ相対のパスを、.. と . を畳んで解決する（root 相対の結果。外に出たら null）。
function joinRel(dir, rel) {
  const out = dir ? dir.split("/") : [];
  for (const part of rel.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") { if (!out.length) return null; out.pop(); } else out.push(part);
  }
  return out.join("/");
}
// マークダウンを「文章」と「1 行だけの画像」に分ける。画像は image() で出す（TextView はローカル画像を読めない）。
function mdBlocks(text, dir) {
  const blocks = []; let buf = [], fence = null;
  const flush = () => { if (buf.join("").trim()) blocks.push({ kind: "md", text: buf.join("\n") }); buf = []; };
  for (const line of text.split("\n")) {
    const f = /^\s*(```|~~~)/.exec(line);
    if (f) { fence = fence ? (line.trim().startsWith(fence) ? null : fence) : f[1]; buf.push(line); continue; }
    const m = !fence && (/^\s*!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)\s*$/.exec(line) || /^\s*<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>\s*$/i.exec(line));
    if (m) {
      const src = m.length > 2 ? m[2] : m[1], alt = m.length > 2 ? m[1] : (/\balt=["']([^"']*)["']/i.exec(line)?.[1] ?? "");
      if (!/^[a-z]+:/i.test(src)) { flush(); blocks.push({ kind: "img", src: src.startsWith("/") ? null : joinRel(dir, decodeURI(src.split(/[?#]/)[0])), raw: src, alt }); continue; }
    }
    buf.push(line);
  }
  flush();
  return blocks;
}
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

// 新規（未追跡）ファイルの行数: wc -l をまとめて一度だけ（最大 300 件）。
async function lineCounts(root, paths, on) {
  const out = {};
  if (!paths.length) return out;
  const r = await exec("wc", ["-l", "--", ...paths.slice(0, 300)], { cwd: root, on }).catch(() => null);
  if (!r?.stdout) return out;
  for (const line of r.stdout.split("\n")) {
    const m = /^\s*(\d+)\s(.+)$/.exec(line);
    if (m && m[2] !== "total" && m[2] !== "合計") out[m[2]] = Number(m[1]);
  }
  return out;
}

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "このフォルダを一覧できません");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows") return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "このフォルダを一覧できません");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

class Files extends View {
  init(_props, cx) {
    this.uid = `${Date.now()}-${Math.random()}`; this.opSeen = shared("ja-fileop")?.at ?? 0;
    this.saved = new Map(); this.imgs = new Map(); this.hitClosed = new Set();
    // 日本語版: 写したプレビュー画像のうち、1 日より古いものを片付ける（ほかのパネルが表示中のものは消さない）。
    exec("find", [`${home()}/.config/herdr-app/data/ja-files/preview`, "-type", "f", "-mtime", "+1", "-delete"]).catch(() => {});
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {}; this.stats = {};
    this.selKey = selectionKey(); this.jumpSeen = shared("ja-jump")?.at ?? 0;
    this.query = ""; this.mode = "name"; this.opt = { case: false, word: false, regex: false }; this.results = null; this.searchSeq = 0;
    this.search = InputState.new({ placeholder: "ファイル名・文字列で検索" });
    this.search.on("change", (_e, cx) => { this.query = this.search.value(); this.runSearch(cx); });
    this.search.on("submit", (_e, cx) => this.runSearch(cx, true));
    this.search.on("focus", (_e, cx) => { this.searchFocus = true; cx.notify(); });
    this.search.on("blur", (_e, cx) => { this.searchFocus = false; cx.notify(); });
    // 日本語版: エディタのタブ・検索・行へ移動・表示の設定。
    this.tabs = []; this.tab = null; this.editSeen = shared("ja-editop")?.at ?? 0;
    const pref = (k) => { try { return localStorage.getItem(k) === "1"; } catch { return false; } };
    this.wrap = pref("files-wrap"); this.autoSave = pref("files-autosave");
    this.find = null; this.findOpt = { case: false, word: false, regex: false }; this.hits = []; this.hit = -1; this.findError = null;
    this.findIn = InputState.new({ placeholder: "検索" });
    this.findIn.on("change", (_e, cx) => { this.findUpdate(); this.findGo(0, cx); });
    this.findIn.on("submit", (_e, cx) => this.findGo(1, cx));
    this.replIn = InputState.new({ placeholder: "置換" });
    this.replIn.on("submit", (_e, cx) => this.replaceOne(cx));
    this.gotoIn = InputState.new({ placeholder: "行番号を入力して Enter" });
    this.gotoIn.on("submit", (_e, cx) => this.gotoLine(cx));
    this.refresh(cx);
    cx.timer.every(10000, cx => this.refresh(cx));
    // 選択の変化では再描画されないことがあるので、見えている間は 0.4 秒ごとに確かめる。
    cx.timer.every(400, (cx) => { this.takeOp(cx); this.takeEditOp(cx); if (shown("files")) watchSelection(this, cx, (ref, cx) => this.jumpFile(ref, cx)); });
    // 日本語版: カーソルが動いたらステータスバーの行・列を描き直す（エディタは移動を知らせないので見に行く）。
    cx.timer.every(150, (cx) => { if (this.cursor()) cx.notify(); });
  }

  async fileList(force) {
    const root = this.root, on = this.on;
    if (!root) return [];
    if (!force && this.list?.root === root && Date.now() - this.list.at < 30000) return this.list.files;
    const files = await listFiles(root, on);
    this.list = { root, at: Date.now(), files };
    return files;
  }

  runSearch(cx, now) {
    const seq = ++this.searchSeq, q = this.query.trim(), mode = this.mode, opt = { ...this.opt }, root = this.root, on = this.on;
    if (!q) { this.results = null; this.searchError = null; this.searching = false; cx.notify(); return; }
    let re;
    try { re = matcher(q, opt); } catch (e) { this.searchError = "正規表現が正しくありません"; this.results = null; cx.notify(); return; }
    this.searching = true; this.searchError = null; cx.notify();
    cx.spawn(async (cx) => {
      if (!now) await cx.sleep(mode === "text" ? 300 : 120);
      if (seq !== this.searchSeq) return;
      try {
        if (mode === "name") {
          const files = await this.fileList(), hits = [], lower = q.toLowerCase();
          for (const f of files) {
            const name = f.slice(f.lastIndexOf("/") + 1);
            re.lastIndex = 0; const inName = re.test(name); re.lastIndex = 0;
            let score = inName ? (name.toLowerCase().startsWith(lower) ? 0 : 1) : re.test(f) ? 2 : -1;
            if (score < 0 && !opt.regex && !opt.word && !q.includes(" ") && fuzzy(opt.case ? q : lower, opt.case ? f : f.toLowerCase())) score = 3;
            if (score >= 0) hits.push({ path: f, score });
          }
          hits.sort((a, b) => a.score - b.score || a.path.length - b.path.length || a.path.localeCompare(b.path));
          if (seq !== this.searchSeq) return;
          this.results = { mode, total: hits.length, items: hits.slice(0, 300) };
        } else {
          const args = ["--null", "--line-number", "--no-heading", "--color", "never", "--max-columns", "400", "--max-columns-preview", "--max-count", "50",
            "--hidden", "-g", "!.git", "-g", "!node_modules", opt.case ? "-s" : "-i", ...(opt.word ? ["-w"] : []), ...(opt.regex ? [] : ["-F"]), "-e", q];
          const r = await exec("rg", args, { cwd: root, on, timeout: 30000 });
          if (seq !== this.searchSeq) return;
          if (r.code > 1) throw new Error(r.stderr.trim() || "検索に失敗しました");
          const groups = new Map(); let total = 0;
          for (const line of r.stdout.split("\n")) {
            const z = line.indexOf("\0"); if (z < 0) continue;
            const path = line.slice(0, z), m = /^(\d+):(.*)$/.exec(line.slice(z + 1)); if (!m) continue;
            total++;
            if (total > 2000) continue;
            if (!groups.has(path)) groups.set(path, []);
            groups.get(path).push({ line: Number(m[1]), text: m[2] });
          }
          this.results = { mode, total, files: [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)), re };
        }
      } catch (e) { if (seq === this.searchSeq) { this.searchError = String(e?.message ?? e); this.results = null; } }
      finally { if (seq === this.searchSeq) this.searching = false; cx.notify(); }
    });
  }

  // 日本語版: ファイル操作（追加・名前変更・削除）。ja-menu → ja-prompt / ja-confirm → 共有の値 ja-fileop で戻ってくる。
  ops() { return { uid: this.uid, root: this.root, on: this.on ?? null }; }

  takeOp(cx) {
    const o = shared("ja-fileop");
    if (!o || o.at <= this.opSeen) return;
    this.opSeen = o.at;
    if (o.uid !== this.uid || Date.now() - o.at > 10000) return;
    const { root, on } = o, rel = o.rel, abs = rel ? `${root}/${rel}` : root;
    const parent = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
    const name = (o.name ?? "").trim().replace(/^\/+|\/+$/g, "");
    const fail = (msg) => notify({ title: "ファイル操作に失敗しました", body: msg, level: "error", timeout: 5000 });
    if (o.op !== "delete" && (!name || name.split("/").some((p) => p === ".." || p === "."))) return fail("名前が正しくありません");
    if (o.op === "rename" && name.includes("/")) return fail("名前に / は使えません");
    let script, done, target;
    if (o.op === "newfile") { target = rel ? `${rel}/${name}` : name; script = `t=${shq(`${abs}/${name}`)}; [ -e "$t" ] && { echo "同じ名前がもうあります" >&2; exit 1; }; mkdir -p "$(dirname "$t")" && : > "$t"`; done = "作成しました"; }
    else if (o.op === "newdir") { target = rel ? `${rel}/${name}` : name; script = `t=${shq(`${abs}/${name}`)}; [ -e "$t" ] && { echo "同じ名前がもうあります" >&2; exit 1; }; mkdir -p "$t"`; done = "作成しました"; }
    else if (o.op === "rename") { target = parent ? `${parent}/${name}` : name; script = `t=${shq(`${root}/${target}`)}; [ -e "$t" ] && { echo "同じ名前がもうあります" >&2; exit 1; }; mv ${shq(abs)} "$t"`; done = "名前を変更しました"; }
    else if (o.op === "delete") {
      if (!rel) return;
      // ローカルの macOS はゴミ箱へ。別マシンなどゴミ箱のない所は削除する。
      script = on ? `rm -rf -- ${shq(abs)}` : `if command -v trash >/dev/null 2>&1; then trash ${shq(abs)}; else rm -rf -- ${shq(abs)}; fi`;
      done = on ? "削除しました" : "ゴミ箱に移動しました";
    } else return;
    cx.spawn(async (cx) => {
      const r = await exec("sh", ["-c", script], { on, timeout: 30000 }).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code !== 0) { fail((r.stderr || "").trim() || "失敗しました"); return; }
      notify({ title: done, body: o.op === "delete" ? rel : target, level: "success", timeout: 2500 });
      if (this.root !== root) return;
      // 開いているフォルダ・表示中のファイルを合わせる。
      const moved = (p) => o.op === "rename" && (p === rel || p.startsWith(rel + "/")) ? target + p.slice(rel.length) : p;
      const gone = (p) => o.op === "delete" && (p === rel || p.startsWith(rel + "/"));
      this.folders = new Set([...this.folders].filter((p) => !gone(p)).map(moved));
      for (const k of [...this.entries.keys()]) if (gone(k) || moved(k) !== k) this.entries.delete(k);
      if (o.op !== "delete" && o.op !== "rename" && rel) this.folders.add(rel);
      if (o.op === "newdir") this.folders.add(target);
      if (o.op === "newdir" && target.includes("/")) { let p = target; while (p.includes("/")) { p = p.slice(0, p.lastIndexOf("/")); this.folders.add(p); } }
      if (o.op === "newfile" && target.includes("/")) { let p = target; while (p.includes("/")) { p = p.slice(0, p.lastIndexOf("/")); this.folders.add(p); } }
      // 日本語版: 消したファイルのタブは閉じ、名前を変えたファイルのタブは新しい名前で開いたままにする。
      for (const tab of [...this.tabs]) {
        if (gone(tab.file)) this.closeTab(tab, cx, true);
        else if (moved(tab.file) !== tab.file) tab.file = moved(tab.file);
      }
      if (o.op === "newfile") this.show(target, cx, null, true);
      this.list = null; this.loading = false; this.refresh(cx); cx.notify();
    });
  }

  // 日本語版: ターミナルで選んだ「ファイル:行」（または変更タブから回ってきたもの）を開く。
  async jumpFile(ref, cx) {
    if (key() !== this.context?.key) this.refresh(cx);
    let path = ref.path;
    // 日本語版: ターミナルのリンク（link.js）からは絶対パスで来る。今のフォルダの中ならフォルダからのパスにする。
    const inside = Boolean(this.root) && path.startsWith(this.root + "/");
    if (inside) path = path.slice(this.root.length + 1);
    const files = await this.fileList().catch(() => []);
    if (!files.includes(path)) {
      const hits = files.filter((f) => f.endsWith("/" + path) || path.endsWith("/" + f));
      // 一覧に出ないファイル（node_modules など）も、フォルダの中と分かっていればそのまま開く。
      if (!hits.length && !inside) return;
      if (hits.length) path = hits.sort((a, b) => a.length - b.length)[0];
    }
    this.show(path, cx, ref.line ? { from: ref.line, to: ref.end ?? ref.line, col: ref.col ?? null } : null);
  }

  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    const context = this.context;
    cx.spawn(async cx => {
      try { while (this.context === context) { await watchFolder(root); if (this.current(context)) this.refresh(cx); } }
      catch { if (this.context === context) this.watched = null; }
    });
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? `${root}/${path}` : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    if (!shown("files")) { this.stale = true; return; }
    this.stale = false;
    const { cwd, on } = location(), next = key();
    if (next !== this.context?.key) {
      // 日本語版: タブ（未保存の変更も）はフォルダごとに取っておき、戻ってきたらそのまま出す。
      if (this.context) this.saved.set(this.context.key, { folders: this.folders, tabs: this.tabs, tab: this.tab });
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.stats = {}; this.watched = null; this.error = null; this.limited = false;
      this.loading = false;
      this.tabs = saved?.tabs ?? []; this.tab = saved?.tab ?? null; this.find = null; this.gotoOpen = false; this.hits = [];
    }
    if (!cwd || this.loading) return;
    const context = this.context;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        const marks = {}, stats = {};
        if (top?.code === 0 && !isHome(top.stdout.trim())) {
          const gitRoot = top.stdout.trim();
          // Writes nothing under .git (index lock, fsmonitor cookie): the folder watch would refresh again.
          const status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd, on }).catch(() => null);
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[`${top.stdout.trim()}/${entry.slice(3)}`] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
          // 日本語版: ファイルごとの +追加 / −削除 行数（HEAD との差分。新規ファイルは行数を数える）。
          const num = await exec("git", [...READ, "diff", "HEAD", "--numstat", "-z", "--no-renames"], { cwd: gitRoot, on }).catch(() => null);
          if (num?.code === 0) for (const entry of num.stdout.split("\0")) {
            const [a, d, ...rest] = entry.split("\t");
            if (!rest.length) continue;
            stats[`${gitRoot}/${rest.join("\t")}`] = { add: Number(a) || 0, del: Number(d) || 0 };
          }
          const fresh = Object.entries(marks).filter(([path, m]) => m === "A" && !stats[path]).map(([path]) => path.slice(gitRoot.length + 1));
          const counts = await lineCounts(gitRoot, fresh, on);
          for (const [rel, n] of Object.entries(counts)) stats[`${gitRoot}/${rel}`] = { add: n, del: 0 };
        }
        if (!this.current(context)) return;
        this.marks = marks; this.stats = stats; this.error = null; this.watch(cwd, cx);
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally { if (this.context === context) this.loading = false; cx.notify(); }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  // 日本語版: ファイルをタブで開く。VS Code と同じく、一覧から 1 回押して開いたタブは「プレビュー」（名前が斜体）で、
  // 次に開いたファイルと入れ替わる。編集する・ダブルクリックする・タブをダブルクリックすると、そのまま残る。
  show(path, cx, target, pin) {
    if (!path) { this.tab = null; return; }
    let tab = this.tabs.find((t) => t.file === path);
    if (!tab) {
      tab = { file: path, root: this.root, on: this.on, preview: !pin, code: null, text: null, orig: null, dirty: false, editable: false, md: null, img: null, fileError: null, target: null, saving: false };
      const old = pin ? -1 : this.tabs.findIndex((t) => t.preview && !t.dirty && !t.saving);
      if (old >= 0) { this.tabs[old].code?.release(); this.tabs[old].closed = true; this.tabs[old] = tab; }
      else { const at = this.tabs.indexOf(this.tab); this.tabs.splice(at < 0 ? this.tabs.length : at + 1, 0, tab); }
    } else if (pin) tab.preview = false;
    this.tab = tab; tab.target = target ?? null;
    if (this.find) this.findUpdate();
    if (!cx) return;
    this.revealInTree(path, cx);
    if (!tab.code && !tab.img && !tab.fileError) this.load(tab, cx);
    else if (target && tab.code) cx.spawn(async (cx) => { await this.reveal(tab, target, cx); });
    cx.notify();
  }

  load(tab, cx) {
    if (tab.loading) return;
    const path = tab.file;
    if (IMG.has(extOf(path))) { tab.img = { path }; return; }
    tab.loading = true;
    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(`${tab.root}/${path}`, { on: tab.on });
        if (tab.closed) return;
        if (text === null) { tab.fileError = "このファイルはもうありません"; return; }
        if (text.includes("\0")) { tab.fileError = "バイナリファイルのためプレビューできません"; return; }
        if (MD.has(extOf(path))) {
          const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
          tab.md = { path, dir, blocks: mdBlocks(text.length > 400000 ? text.slice(0, 400000) : text, dir) };
        }
        // 省略したファイルと別マシンのファイルは読むだけ。
        const cut = text.length > 400000;
        tab.text = cut ? text.slice(0, 400000) + "\n…（以下省略）" : text;
        tab.orig = text; tab.editable = !cut && !tab.on;
        tab.eol = text.includes("\r\n") ? "CRLF" : "LF"; tab.indent = detectIndent(tab.text);
        this.makeEditor(tab);
        if (this.tab === tab && this.find) this.findUpdate();
        if (tab.target && this.tab === tab) { cx.notify(); await this.reveal(tab, tab.target, cx); }
      } catch { if (!tab.closed) tab.fileError = "このファイルはプレビューできません（バイナリ・大きすぎる・読めない）"; }
      finally { tab.loading = false; cx.notify(); }
    });
  }

  makeEditor(tab) {
    if (tab.code || tab.text === null) return;
    const t = theme(), pal = palette(t);
    const code = EditorState.new({ language: langFor(tab.file), readonly: !tab.editable, value: tab.text,
      font_family: settings().font_family, font_size: 12, soft_wrap: this.wrap, tab_size: tab.indent.size, hard_tabs: tab.indent.tabs,
      syntax: Object.fromEntries(Object.entries(pal).filter(([k]) => k !== "text")) });
    code.on("change", (_e, cx) => {
      if (tab.code !== code) return;
      const dirty = tab.editable && code.value() !== tab.orig;
      if (dirty) tab.preview = false;
      if (this.tab === tab && this.find) this.findUpdate();
      if (dirty && this.autoSave) this.autoSaveLater(tab, cx);
      tab.dirty = dirty;
      cx.notify();
    });
    tab.code = code;
  }

  // 日本語版: 自動保存。最後の入力から 1 秒たったら保存する（VS Code の afterDelay と同じ）。
  autoSaveLater(tab, cx) {
    const seq = tab.autoSeq = (tab.autoSeq ?? 0) + 1;
    cx.spawn(async (cx) => {
      await cx.sleep(1000);
      if (tab.autoSeq !== seq || !tab.dirty || tab.saving || tab.closed) return;
      tab.saving = true; cx.notify();
      try { await this.writeOut(tab); } finally { tab.saving = false; cx.notify(); }
    });
  }

  // 日本語版: 編集中の内容を書き込む。読んだときから外で書き換わっていたら、上書きせずに知らせる。
  writeOut(tab) {
    const code = tab?.code;
    if (!code || !tab.dirty || !tab.editable) return Promise.resolve(true);
    const text = code.value(), orig = tab.orig;
    return writeTextFile(`${tab.root}/${tab.file}`, text, orig).then(() => {
      if (tab.code === code) {
        tab.orig = text; tab.dirty = code.value() !== text;
        if (tab.md) tab.md = { ...tab.md, blocks: mdBlocks(text, tab.md.dir) };
      }
      return true;
    }, (e) => {
      notify({ title: "保存できませんでした", body: `${tab.file}: ${/stale|match|changed/i.test(String(e)) ? "ほかで書き換えられています。変更を破棄して開き直してから編集してください" : String(e?.message ?? e)}`, level: "error", timeout: 8000 });
      return false;
    });
  }

  save(cx) {
    const tab = this.tab;
    if (!tab?.dirty || tab.saving) return;
    tab.saving = true; cx.notify();
    cx.spawn(async (cx) => {
      try { await this.writeOut(tab); } finally { tab.saving = false; cx.notify(); }
    });
  }

  // 日本語版: 未保存の変更を捨てて、保存されている内容（ファイルを読んだとき・最後に保存したときの内容）に戻す。
  discard(tab, cx) {
    if (!tab?.code || !tab.dirty) return;
    tab.autoSeq = (tab.autoSeq ?? 0) + 1;
    tab.code.set_value(tab.orig); tab.dirty = false;
    if (this.tab === tab && this.find) this.findUpdate();
    cx.notify();
  }

  // 日本語版: 確認ダイアログ（ja-confirm）。答えは共有の値 ja-editop で戻ってくる（takeEditOp）。
  ask(op, tab) {
    const name = tab.file.split("/").pop(), args = { uid: this.uid, path: tab.file, root: tab.root };
    if (op === "close") openOverlay({ mod: "ja-confirm", kind: "dialog", width: 460, height: 190, props: { title: `「${name}」への変更を保存しますか？`,
      detail: "保存しない場合、変更は失われます。", yes: "保存", alt: { label: "保存しない", args: { op: "close-discard" } },
      command: { shared: "ja-editop", args: { ...args, op: "close-save" } } } });
    else openOverlay({ mod: "ja-confirm", kind: "dialog", width: 460, height: 190, props: { title: `「${name}」の変更を破棄しますか？`,
      detail: "保存していない変更を取り消して、保存されている内容に戻します。この操作は元に戻せません。", yes: "破棄",
      command: { shared: "ja-editop", args: { ...args, op: "discard" } } } });
  }

  takeEditOp(cx) {
    const o = shared("ja-editop");
    if (!o || o.at <= this.editSeen) return;
    this.editSeen = o.at;
    if (o.uid !== this.uid || Date.now() - o.at > 30000) return;
    const tab = this.tabs.find((t) => t.file === o.path && t.root === o.root);
    if (!tab) return;
    if (o.op === "discard") this.discard(tab, cx);
    else if (o.op === "close-discard") this.closeTab(tab, cx, true);
    else if (o.op === "close-save") cx.spawn(async (cx) => {
      tab.saving = true; cx.notify();
      let ok = false;
      try { ok = await this.writeOut(tab); } finally { tab.saving = false; }
      if (ok) this.closeTab(tab, cx, true);
      cx.notify();
    });
  }

  // 日本語版: タブを閉じる。未保存なら「保存 / 保存しない / キャンセル」を聞く。
  closeTab(tab, cx, force) {
    if (!force && tab.dirty) { this.ask("close", tab); return; }
    const i = this.tabs.indexOf(tab);
    if (i < 0) return;
    tab.code?.release(); tab.code = null; tab.closed = true;
    this.tabs.splice(i, 1);
    if (this.tab === tab) { this.tab = this.tabs[i] ?? this.tabs[i - 1] ?? null; this.find = null; this.gotoOpen = false; this.hits = []; }
    cx?.notify();
  }

  // 日本語版: 開いたファイルのフォルダをツリーで開く（VS Code の「エクスプローラーで表示」）。
  revealInTree(path, cx) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (!this.folders.has(dir)) this.toggle(dir, cx);
    }
  }

  // 行（と一致した文字列）を選択して、そこまでスクロールさせる。列があればカーソルをそこに置く。
  async reveal(tab, target, cx) {
    const code = tab.code, text = code?.value();
    const r = text == null ? null : lineRange(text, target.from, target.to);
    if (!r) return;
    let { start, end } = r;
    if (target.col && target.from === target.to) start = end = Math.min(end, start + target.col - 1);
    else if (target.re) {
      target.re.lastIndex = 0;
      const m = target.re.exec(text.slice(start, end));
      if (m && m[0]) { start += m.index; end = start + m[0].length; }
    }
    // 先に少し下の行へカーソルを置いてから戻し、目的の行が画面の端に張りつかないようにする。
    const below = lineRange(text, target.to + 12, target.to + 12) ?? { start: text.length, end: text.length };
    code.set_selected_range({ start: below.start, end: below.start });
    cx.notify(); await cx.sleep(80);
    if (tab.code === code) code.set_selected_range({ start, end });
  }

  // 日本語版: カーソル位置が変わったら覚え直して true を返す（ステータスバー用）。
  cursor() {
    const tab = this.tab, code = tab?.code;
    if (!code) return false;
    const r = code.selected_range(), p = tab.pos;
    if (p && p.start === r.start && p.end === r.end && p.code === code) return false;
    const lc = lineCol(code.value(), r.start);
    tab.pos = { code, start: r.start, end: r.end, line: lc.line, col: lc.col, sel: Math.abs(r.end - r.start) };
    return true;
  }

  // 日本語版: ファイル内の検索・置換（VS Code の cmd-f / cmd-alt-f）。
  openFind(replace, cx) {
    const code = this.tab?.code;
    if (!code) return;
    this.gotoOpen = false;
    const r = code.selected_range(), sel = code.value().slice(Math.min(r.start, r.end), Math.max(r.start, r.end));
    if (sel && !sel.includes("\n") && sel.length <= 200) this.findIn.set_value(sel);
    this.find = { replace: Boolean(replace) && this.tab.editable };
    this.findUpdate();
    this.findIn.focus();
    cx.notify();
  }

  closeFind(cx) {
    this.find = null; this.gotoOpen = false; this.hits = [];
    this.tab?.code?.focus();
    cx.notify();
  }

  findUpdate() {
    const code = this.tab?.code, q = this.findIn.value();
    this.hits = []; this.hit = -1; this.findError = null;
    if (!code || !q) return;
    let re;
    try { re = matcher(q, this.findOpt); } catch { this.findError = "正規表現が正しくありません"; return; }
    this.findRe = re;
    const text = code.value();
    let m;
    while ((m = re.exec(text)) && this.hits.length < 20000) {
      if (!m[0]) { re.lastIndex++; continue; }
      this.hits.push({ start: m.index, end: m.index + m[0].length });
    }
    const r = code.selected_range();
    this.hit = this.hits.findIndex((h) => h.start === r.start && h.end === r.end);
  }

  // dir: 1 で次、-1 で前、0 でカーソル位置から最初の一致。
  findGo(dir, cx) {
    const code = this.tab?.code, hits = this.hits;
    if (!code || !hits.length) { cx.notify(); return; }
    const r = code.selected_range(), cur = hits.findIndex((h) => h.start === r.start && h.end === r.end);
    let n;
    if (dir === 0) n = cur >= 0 ? cur : hits.findIndex((h) => h.start >= r.start);
    else if (cur >= 0) n = (cur + dir + hits.length) % hits.length;
    else if (dir > 0) n = hits.findIndex((h) => h.start >= r.end);
    else { n = -1; for (let i = hits.length - 1; i >= 0; i--) if (hits[i].start < r.start) { n = i; break; } }
    if (n < 0) n = dir < 0 ? hits.length - 1 : 0;
    this.hit = n;
    code.set_selected_range(hits[n]);
    cx.notify();
  }

  replacement(matched) {
    const rep = this.replIn.value();
    if (!this.findOpt.regex) return rep;
    return matched.replace(new RegExp(this.findRe.source, this.findRe.flags.replace("g", "")), rep);
  }

  replaceOne(cx) {
    const code = this.tab?.code;
    if (!code || !this.tab.editable || !this.hits.length) return;
    const r = code.selected_range(), h = this.hits.find((h) => h.start === r.start && h.end === r.end);
    if (!h) { this.findGo(1, cx); return; }
    code.replace(this.replacement(code.value().slice(h.start, h.end)));
    this.findUpdate();
    this.findGo(1, cx);
  }

  replaceAll(cx) {
    const code = this.tab?.code;
    if (!code || !this.tab.editable || !this.hits.length) return;
    const text = code.value(), n = this.hits.length, re = this.findRe, rep = this.replIn.value();
    re.lastIndex = 0;
    const next = this.findOpt.regex ? text.replace(re, rep) : text.replace(re, () => rep);
    // 全体を選んで置き換えると、cmd-z 1 回で戻せる。
    code.set_selected_range({ start: 0, end: text.length });
    code.replace(next);
    code.set_selected_range({ start: 0, end: 0 });
    this.findUpdate();
    notify({ title: `${n} 件置換しました`, body: this.tab.file, level: "success", timeout: 2500 });
    cx.notify();
  }

  // 日本語版: 行へ移動（VS Code の ctrl-g）。「12」でも「12:5」（行:列）でもよい。
  openGoto(cx) {
    if (!this.tab?.code) return;
    this.find = null; this.gotoOpen = true; this.gotoIn.set_value(""); this.gotoIn.focus();
    cx.notify();
  }

  gotoLine(cx) {
    const tab = this.tab, code = tab?.code, m = /^\s*(\d+)(?:\s*[:,]\s*(\d+))?\s*$/.exec(this.gotoIn.value());
    if (!code || !m) return;
    const last = code.value().split("\n").length, line = Math.min(Math.max(1, Number(m[1])), last);
    this.gotoOpen = false;
    cx.spawn(async (cx) => { await this.reveal(tab, { from: line, to: line, col: m[2] ? Number(m[2]) : 1 }, cx); code.focus(); cx.notify(); });
  }

  setWrap(on, cx) {
    this.wrap = on;
    try { localStorage.setItem("files-wrap", on ? "1" : "0"); } catch {}
    for (const tab of this.tabs) tab.code?.set_soft_wrap(on);
    for (const s of this.saved.values()) for (const tab of s.tabs ?? []) tab.code?.set_soft_wrap(on);
    cx.notify();
  }

  setAutoSave(on, cx) {
    this.autoSave = on;
    try { localStorage.setItem("files-autosave", on ? "1" : "0"); } catch {}
    if (on) for (const tab of this.tabs) if (tab.dirty) this.autoSaveLater(tab, cx);
    cx.notify();
  }

  // 日本語版: インデントを スペース 2 → スペース 4 → タブ の順に切り替える（以後の入力に効く。今ある行は変えない）。
  cycleIndent(cx) {
    const tab = this.tab;
    if (!tab?.code || !tab.indent) return;
    const i = tab.indent;
    tab.indent = i.tabs ? { tabs: false, size: 2 } : i.size === 2 ? { tabs: false, size: 4 } : { tabs: true, size: 4 };
    tab.code.set_tab_size(tab.indent.size, tab.indent.tabs);
    cx.notify();
  }

  // 日本語版: エディタのキー。cmd-s 保存 / cmd-f 検索 / cmd-alt-f 置換 / cmd-g・cmd-shift-g 次・前 / ctrl-g 行へ移動 / alt-z 折り返し / Esc 閉じる。
  editorKey(e, cx) {
    const k = e.keystroke;
    if (k === "cmd-s") this.save(cx);
    else if (k === "cmd-f") this.openFind(false, cx);
    else if (k === "cmd-alt-f") this.openFind(true, cx);
    else if (k === "cmd-g" && this.find) this.findGo(1, cx);
    else if ((k === "cmd-shift-g" || k === "shift-enter") && this.find) this.findGo(-1, cx);
    else if (k === "cmd-enter" && this.find?.replace) this.replaceAll(cx);
    else if (k === "ctrl-g") this.openGoto(cx);
    else if (k === "alt-z") this.setWrap(!this.wrap, cx);
    else if (k === "escape" && (this.find || this.gotoOpen)) this.closeFind(cx);
    else return;
    cx.stop_propagation();
  }

  // 画像の表示元。image() はアプリのフォルダ内しか読めないので、data/ja-files/preview/ に写してから出す。
  // 名前は中身のチェックサムなので、上書きされた画像も新しく読み直す。別マシンの画像は base64 で受け取る。
  imageFor(path, cx) {
    const k = `${this.on ?? ""}|${this.root}/${path}`;
    let e = this.imgs.get(k);
    if (e) return e;
    e = { loading: true }; this.imgs.set(k, e);
    const root = this.root, on = this.on, abs = `${root}/${path}`;
    cx.spawn(async (cx) => {
      try {
        const ck = await exec("cksum", [abs], { on, timeout: 20000 });
        const m = ck.code === 0 && /^(\d+)\s+(\d+)/.exec(ck.stdout);
        if (!m) throw new Error("画像が見つかりません");
        if (Number(m[2]) > 30 * 1024 * 1024) throw new Error("画像が大きすぎます（30MB まで）");
        const rel = `data/ja-files/preview/${m[1]}-${m[2]}.${extOf(path) || "img"}`, dir = `${home()}/.config/herdr-app/data/ja-files/preview`, dest = `${home()}/.config/herdr-app/${rel}`;
        if (!(await exists(dest).catch(() => false))) {
          await mkdir(dir, { recursive: true });
          if (on) {
            const b = await exec("base64", [abs], { on, timeout: 60000 });
            if (b.code !== 0) throw new Error("画像を読めません");
            await writeFile(dest, Buffer.from(b.stdout.replace(/\s+/g, ""), "base64"));
          } else {
            const c = await exec("cp", [abs, dest]);
            if (c.code !== 0) throw new Error("画像を読めません");
          }
        }
        e.src = rel;
      } catch (err) { e.error = String(err?.message ?? err); }
      finally { e.loading = false; cx.notify(); }
    });
    return e;
  }

  imageView(e, alt, t, big) {
    const note = (text) => div().p(8).rounded(6).bg(t.raised).text_size(12).text_color(t.dim).child(text);
    if (!e) return note(`🖼 ${alt || "画像"}（このファイルの外の画像は表示できません）`);
    if (e.loading) return note(`🖼 ${alt || "画像"} を読み込み中…`);
    if (e.error) return note(`🖼 ${alt || "画像"}: ${e.error}`);
    return v_flex().gap(4).max_w_full().when(big, el => el.w_full().items_center()).when(!big, el => el.items_start())
      .child(image(e.src).max_w_full().flex_none())
      .when(Boolean(alt), el => el.child(div().text_size(11).text_color(t.dim).child(alt)));
  }

  // マークダウン内のリンク: 相対パスのファイルはこのビューアで開く。URL は既定どおりブラウザで開く。
  mdLink(url, cx) {
    if (/^[a-z]+:/i.test(url) || url.startsWith("#")) { cx.open_url?.(url); return; }
    const rel = joinRel(this.md?.dir ?? "", decodeURI(url.split("#")[0]));
    if (rel) { this.show(rel, cx); cx.notify(); }
  }

  mdPreview(t, cx) {
    const md = this.md;
    return v_flex().id(`md-${md.path}`).flex_1().min_h(0).min_w(0).overflow_y_scrollbar().px(24).py(16).gap(10).text_size(14)
      .children(md.blocks.map((b, i) => b.kind === "md"
        ? TextView.markdown(`md-${md.path}-${i}`, b.text).selectable(true).on_link_click((url, cx) => this.mdLink(url, cx))
        : this.imageView(b.src ? this.imageFor(b.src, cx) : null, b.alt || b.raw, t)));
  }

  // 色付きトークン（一致部分は背景色）を並べる。
  paint(tokens, t, ranges) {
    return splitHits(tokens, ranges).map((tk) => div().flex_none().whitespace_nowrap().text_color(syntaxColor(tk.k === "punct" ? "operator" : tk.k, t))
      .when(Boolean(tk.hit), (e) => e.rounded(2).bg(t.ansi3 + "55")).child(tk.s));
  }

  rows(prefix, depth, out, t) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path), abs = `${this.root}/${path}`;
      const mark = entry.dir ? null : this.marks[abs];
      // フォルダは中の変更をまとめて表示する。
      let add = 0, del = 0, changed = false;
      if (entry.dir) {
        for (const k of Object.keys(this.marks)) if (k.startsWith(abs + "/")) { changed = true; add += this.stats[k]?.add ?? 0; del += this.stats[k]?.del ?? 0; }
      } else if (mark) { changed = true; add = this.stats[abs]?.add ?? 0; del = this.stats[abs]?.del ?? 0; }
      // 日本語版: 開いているファイルは強調する。ダブルクリックで開くと、プレビューではない普通のタブになる。
      out.push(h_flex().id(`file-${path}`).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_pointer()
        .when(!entry.dir && this.file === path, (e) => e.bg(t.selected)).hover(s => s.bg(t.hover))
        .on_click((e, cx) => entry.dir ? this.toggle(path, cx) : this.show(path, cx, null, e.click_count >= 2))
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); pathMenu(path, abs, entry.dir, this.ops()); })
        .child(entry.dir ? svg(`mods/ja-files/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(svg(`mods/ja-files/${entry.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(entry.dir ? t.muted : iconColor(path, t)))
        .child(div().flex_1().min_w(0).truncate().when(changed, el => el.text_color(mark === "A" ? t.ansi2 : mark === "D" ? t.ansi1 : t.foreground)).child(entry.name))
        .when(add > 0, el => el.child(div().flex_none().text_size(11).text_color(t.ansi2).when(entry.dir, e => e.opacity(0.75)).child(`+${add}`)))
        .when(del > 0, el => el.child(div().flex_none().text_size(11).text_color(t.ansi1).when(entry.dir, e => e.opacity(0.75)).child(`\u2212${del}`)))
        .when(entry.dir && changed && !add && !del, el => el.child(div().size(6).rounded(3).flex_none().bg(t.blocked)))
        .when(Boolean(mark), el => el.child(div().w(12).flex_none().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child({ A: "新", D: "削", U: "競", M: "変" }[mark] ?? mark))));
      if (entry.dir && open) this.rows(path, depth + 1, out, t);
    }
    return out;
  }

  // 一致部分を強調した 1 行。
  marked(text, re, t) {
    const out = []; let last = 0, m, n = 0;
    re.lastIndex = 0;
    while ((m = re.exec(text)) && n++ < 20) {
      if (!m[0]) { re.lastIndex++; continue; }
      if (m.index > last) out.push(div().flex_none().whitespace_nowrap().child(text.slice(last, m.index)));
      out.push(div().flex_none().whitespace_nowrap().rounded(2).bg(t.ansi3 + "55").text_color(t.foreground).child(m[0]));
      last = m.index + m[0].length;
    }
    if (last < text.length) out.push(div().flex_none().whitespace_nowrap().child(text.slice(last)));
    return h_flex().flex_1().min_w(0).overflow_hidden().children(out);
  }

  searchBar(t) {
    const toggle = (id, label, on, tip, click) => div().id(id).h(24).px(7).flex().items_center().flex_none().rounded(5).cursor_pointer().text_size(11)
      .bg(on ? t.accent + "33" : t.background).text_color(on ? t.foreground : t.muted).border_1().border_color(on ? t.accent : t.border)
      .hover((s) => s.bg(t.hover)).tooltip(tip).on_click((_e, cx) => { click(); this.runSearch(cx, true); }).child(label);
    return v_flex().flex_none().px(8).pt(8).pb(6).gap(6).border_b(1).border_color(t.border)
      .child(h_flex().gap(4)
        .child(div().id("files-search").flex_1().min_w(0).h(28).px(8).flex().items_center().rounded(6).border_1().border_color(this.searchFocus ? t.accent : t.border)
          .cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(this.search).h_full().text_size(12).text_color(t.foreground)))
        .when(Boolean(this.query), (el) => el.child(div().id("files-search-clear").w(22).h(28).flex().items_center().justify_center().rounded(5).cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover)).tooltip("検索をやめる")
          .on_click((_e, cx) => { this.search.set_value(""); this.query = ""; this.runSearch(cx, true); }).child("×"))))
      .child(h_flex().gap(4).items_center()
        .child(toggle("files-mode-name", "ファイル名", this.mode === "name", "ファイル名とパスで探す（あいまい一致）", () => { this.mode = "name"; }))
        .child(toggle("files-mode-text", "内容", this.mode === "text", "ファイルの中の文字列を探す", () => { this.mode = "text"; }))
        .child(div().flex_1())
        .child(toggle("files-opt-case", "Aa", this.opt.case, "大文字と小文字を区別する", () => { this.opt.case = !this.opt.case; }))
        .child(toggle("files-opt-word", "ab", this.opt.word, "単語単位で一致", () => { this.opt.word = !this.opt.word; }))
        .child(toggle("files-opt-regex", ".*", this.opt.regex, "正規表現を使う", () => { this.opt.regex = !this.opt.regex; })));
  }

  resultRows(t) {
    const r = this.results, out = [];
    const status = (text) => div().px(8).py(6).text_size(11).text_color(t.dim).child(text);
    if (this.searchError) return [status(this.searchError)];
    if (!r) return [status(this.searching ? "検索中…" : "")];
    if (r.mode === "name") {
      out.push(status(`${r.total} 件${r.total > r.items.length ? `（先頭 ${r.items.length} 件を表示）` : ""}${this.searching ? "・検索中…" : ""}`));
      for (const { path } of r.items) {
        const i = path.lastIndexOf("/"), name = path.slice(i + 1), dir = i < 0 ? "" : path.slice(0, i);
        out.push(h_flex().id(`found-${path}`).h(28).flex_none().px(8).gap(7).items_center().rounded(7).cursor_pointer().when(this.file === path, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
          .tooltip(path).on_click((e, cx) => this.show(path, cx, null, e.click_count >= 2)).on_mouse_down("right", () => pathMenu(path, `${this.root}/${path}`, false, this.ops()))
          .child(svg("mods/ja-files/file.svg").size(14).flex_none().text_color(iconColor(path, t)))
          .child(div().flex_none().max_w(240).truncate().child(name))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(dir)));
      }
      return out;
    }
    // 日本語版: ファイルごとに畳める。全部まとめて開閉もできる。
    const allClosed = r.files.length > 0 && r.files.every(([p]) => this.hitClosed.has(p));
    out.push(h_flex().items_center().child(div().flex_1().child(status(`${r.total} 件・${r.files.length} ファイル${r.total > 2000 ? "（先頭 2,000 件を表示）" : ""}${this.searching ? "・検索中…" : ""}`)))
      .when(r.files.length > 1, (e) => e.child(div().id("hits-toggle-all").px(6).py(1).mr(4).rounded(5).cursor_pointer().text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { if (allClosed) this.hitClosed.clear(); else for (const [p] of r.files) this.hitClosed.add(p); cx.notify(); })
        .child(allClosed ? "すべて開く" : "すべて閉じる"))));
    for (const [path, hits] of r.files) {
      const i = path.lastIndexOf("/"), name = path.slice(i + 1), dir = i < 0 ? "" : path.slice(0, i), shut = this.hitClosed.has(path);
      out.push(h_flex().id(`hitfile-${path}`).h(26).flex_none().px(8).gap(7).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover)).tooltip(path).on_mouse_down("right", () => pathMenu(path, `${this.root}/${path}`, false, this.ops()))
        .on_click((_e, cx) => { if (shut) this.hitClosed.delete(path); else this.hitClosed.add(path); cx.notify(); })
        .child(svg(`mods/ja-files/chevron-${shut ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim))
        .child(svg("mods/ja-files/file.svg").size(13).flex_none().text_color(iconColor(path, t)))
        .child(div().flex_none().max_w(220).truncate().font_semibold().child(name))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(dir))
        .child(div().flex_none().px(5).rounded(8).bg(t.raised).text_size(10).text_color(t.muted).child(String(hits.length))));
      if (shut) continue;
      const lang = langOf(path);
      for (const h of hits) out.push(h_flex().id(`hit-${path}:${h.line}`).h(22).flex_none().pl(28).pr(8).gap(8).items_center().rounded(5).cursor_pointer()
        .when(this.file === path && this.target?.from === h.line, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.show(path, cx, { from: h.line, to: h.line, re: r.re }))
        .child(div().w(34).flex_none().text_right().text_size(11).text_color(t.dim).child(String(h.line)))
        .child(h_flex().flex_1().min_w(0).overflow_hidden().font_family(settings().font_family ?? "JetBrains Mono").text_size(12)
          .children((() => { const s = untab(h.text).trim(); return this.paint(tokenize(s, lang, { block: false }), t, matchRanges(s, r.re)); })())));
    }
    return out;
  }

  render(cx) {
    if (key() !== this.context?.key || this.stale) this.refresh(cx);
    this.takeOp(cx);
    if (shown("files")) {
      watchSelection(this, cx, (ref, cx) => this.jumpFile(ref, cx));
      const j = shared("ja-jump");
      if (j?.at > this.jumpSeen) { this.jumpSeen = j.at; if (Date.now() - j.at < 5000) this.jumpFile(j, cx); }
    } else this.selKey = selectionKey();
    const t = theme();
    const overlay = props()?.overlay, modal = Boolean(overlay) || Boolean(props()?.wide);
    const searching = Boolean(this.query.trim());
    const tree = searching ? v_flex().id("files-found").flex_1().min_h(0).overflow_y_scrollbar().p(6).children(this.resultRows(t)) : v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6).on_mouse_down("right", () => { if (this.root) pathMenu("", this.root, true, this.ops()); }).children(this.rows("", 0, [], t))
      .when(!searching && (Boolean(this.error) || !this.entries.get("")?.length), el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "ファイルを読み込み中…" : this.root ? "ファイルがありません" : "フォルダがありません"))))
      .when(!searching && this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("表示はフォルダごとに 500 件、合計 5,000 件までです")));
    // 日本語版: 表示の切り替え。マークダウンは「プレビュー」、ほかは「コード」（編集できるエディタ）。どちらも文字を選んで cmd-c でコピーできる。
    const rendered = Boolean(this.md) && this.mdView !== "source" && !this.target;
    const body = () => this.img ? v_flex().id(`img-${this.img.path}`).flex_1().min_h(0).min_w(0).overflow_y_scrollbar().p(16).items_center().child(this.imageView(this.imageFor(this.img.path, cx), null, t, true))
      : rendered ? this.mdPreview(t, cx)
      : this.code ? v_flex().id(`files-editor-${this.file}`).flex_1().min_h(0).min_w(0)
        .on_key_down((e, cx) => this.editorKey(e, cx))
        .when(Boolean(this.find), (el) => el.child(this.findBar(t)))
        .when(Boolean(this.gotoOpen), (el) => el.child(this.gotoBar(t)))
        .child(Editor.new(this.code).flex_1().min_h(0).min_w(0))
      : div().flex_1().p(12).text_color(t.dim).child(this.fileError || "ファイルを読み込み中…");
    const modes = this.md ? [["preview", "プレビュー"], ["source", "コード"]] : [];
    const current = rendered ? "preview" : "source";
    const viewToggle = h_flex().flex_none().gap(2).p(2).rounded(6).bg(t.background).text_size(11)
      .children(modes.map(([id, label]) => {
        const on = id === current;
        return div().id(`view-mode-${id}`).px(7).py(2).rounded(4).cursor_pointer().bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted).hover(s => s.bg(t.hover))
          .tooltip(id === "source" ? "マークダウンを編集する" : "整形して表示")
          .on_click((_e, cx) => {
            this.mdView = id;
            if (id === "preview") this.target = null;
            cx.notify();
          }).child(label);
      }));
    const header = h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
      .when(!modal && Boolean(this.file), el => el.child(div().id("files-back").w(20).cursor_pointer().text_color(t.muted).tooltip("ファイル一覧に戻る").on_click((_e, cx) => { this.show(null); cx.notify(); }).child("←")))
      .child(div().font_semibold().child("ファイル"))
      .when(modal, el => el.child(div().min_w(0).truncate().text_size(12).text_color(t.dim).child(this.root ?? "")))
      .child(div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(t.dim).child(modal ? "" : this.root?.split(/[\\/]/).pop() ?? ""))
      .when(Boolean(overlay), el => el.child(div().id("files-close").ml(6).px(6).py(2).rounded(5).cursor_pointer().text_color(t.muted).hover(s => s.bg(t.hover)).tooltip("閉じる (Esc)").on_click(() => closeOverlay(overlay)).child("×")));
    // 日本語版: エディタ部分（VS Code と同じ並び: タブ → パンくずリスト → エディタ → ステータスバー）。
    const editorPane = () => v_flex().flex_1().min_w(0).min_h(0).h_full()
      .when(this.tabs.length > 0, (el) => el.child(this.tabBar(t, modes.length ? viewToggle : null)))
      .child(this.tab ? v_flex().flex_1().min_h(0).min_w(0).child(this.crumbs(t, modal)).child(body()).when(Boolean(this.code), (el) => el.child(this.statusBar(t, modal)))
        : div().flex_1().p(12).text_color(t.dim).child("ファイルを選ぶと中身を表示します"));
    const sp = splitter(this, "files-split", 380, t);
    return v_flex().id("files").size_full().min_h(0).when(!overlay, el => el.rounded(10).border_1()).overflow_hidden().bg(t.background).border_color(t.border).text_color(t.foreground).text_size(13)
      .child(header)
      .when(modal, el => el.child(sp.track(h_flex().id("files-split").flex_1().min_h(0))
        .child(v_flex().w(sp.width).h_full().flex_none().child(this.searchBar(t)).child(tree)).child(sp.handle)
        .child(editorPane())))
      .when(!modal && !this.file, el => el.child(this.searchBar(t)).child(tree))
      .when(!modal && Boolean(this.file), el => el.child(editorPane()));
  }

  // 日本語版: 開いているファイルのタブ。プレビューのタブは名前が斜体、未保存は ●。中クリックか × で閉じる。
  tabBar(t, viewToggle) {
    const count = {};
    for (const tb of this.tabs) { const n = tb.file.split("/").pop(); count[n] = (count[n] ?? 0) + 1; }
    const tabs = this.tabs.map((tb) => {
      const i = tb.file.lastIndexOf("/"), name = tb.file.slice(i + 1), dir = i < 0 ? "" : tb.file.slice(0, i), active = tb === this.tab;
      return v_flex().id(`tab-${tb.file}`).h_full().flex_none().max_w(260).cursor_pointer().bg(active ? t.background : t.raised).border_r(1).border_color(t.border)
        .when(!active, (e) => e.hover((s) => s.bg(t.hover))).tooltip(tb.file)
        .on_click((e, cx) => { if (e.click_count >= 2) tb.preview = false; this.show(tb.file, cx); })
        .on_mouse_down("middle", (_e, cx) => { cx.stop_propagation(); this.closeTab(tb, cx); })
        .child(div().h(2).w_full().flex_none().bg(active ? t.accent : t.raised))
        .child(h_flex().flex_1().pl(10).pr(4).gap(6).items_center()
          .child(svg("mods/ja-files/file.svg").size(13).flex_none().text_color(iconColor(tb.file, t)))
          .child(div().min_w(0).truncate().text_size(12).text_color(active ? t.foreground : t.muted).when(Boolean(tb.preview), (e) => e.italic()).child(name))
          .when(count[name] > 1 && Boolean(dir), (e) => e.child(div().min_w(0).truncate().text_size(11).text_color(t.dim).child(dir)))
          .child(div().id(`tab-close-${tb.file}`).size(18).flex_none().flex().items_center().justify_center().rounded(4).text_size(tb.dirty ? 10 : 13)
            .text_color(tb.dirty ? t.foreground : t.dim).hover((s) => s.bg(t.hover)).tooltip(tb.dirty ? "未保存の変更があります（閉じる）" : "閉じる")
            .on_click((_e, cx) => { cx.stop_propagation(); this.closeTab(tb, cx); }).child(tb.dirty ? "●" : "×")));
    });
    const tab = this.tab;
    const action = (id, label, tip, strong, click) => div().id(id).flex_none().px(8).py(2).rounded(5).cursor_pointer().text_size(11).border_1()
      .bg(strong ? t.accent + "33" : t.background).border_color(strong ? t.accent : t.border).text_color(t.foreground).hover((s) => s.bg(t.hover)).tooltip(tip)
      .on_click((_e, cx) => click(cx)).child(label);
    return h_flex().id("files-tabs").h(34).flex_none().bg(t.raised).border_b(1).border_color(t.border)
      .child(h_flex().id("files-tabs-scroll").flex_1().min_w(0).h_full().overflow_x_scroll().children(tabs))
      .child(h_flex().flex_none().px(8).gap(6).items_center()
        .when(Boolean(tab?.code) && !tab.editable, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).tooltip(tab.on ? "別のマシンのファイルは編集できません" : "大きいファイルは途中までしか読まないので編集できません").child("読み取り専用")))
        .when(Boolean(tab?.dirty) && !tab.saving, (el) => el.child(action("files-discard", "破棄", "保存していない変更を取り消す", false, () => this.ask("discard", tab))))
        .when(Boolean(tab?.dirty) || Boolean(tab?.saving), (el) => el.child(action("files-save", tab.saving ? "保存中…" : "保存", "保存 (cmd-s)", true, (cx) => this.save(cx))))
        .when(Boolean(viewToggle), (el) => el.child(viewToggle)));
  }

  // 日本語版: パンくずリスト。フォルダを押すと、ツリーでそのフォルダを開く。
  crumbs(t, modal) {
    const parts = this.file.split("/"), out = [];
    parts.forEach((part, i) => {
      const last = i === parts.length - 1, dir = parts.slice(0, i + 1).join("/");
      if (i > 0) out.push(div().flex_none().text_color(t.dim).child("›"));
      out.push(last
        ? h_flex().flex_none().gap(5).items_center().text_color(t.foreground).child(svg("mods/ja-files/file.svg").size(12).flex_none().text_color(iconColor(this.file, t))).child(part)
        : div().id(`crumb-${dir}`).flex_none().cursor_pointer().rounded(3).px(2).hover((s) => s.bg(t.hover)).tooltip("ツリーで表示")
          .on_click((_e, cx) => {
            if (this.query) { this.search.set_value(""); this.query = ""; this.runSearch(cx, true); }
            this.revealInTree(dir + "/", cx);
            if (!modal) this.show(null);
            cx.notify();
          }).child(part));
    });
    return h_flex().id("files-crumbs").h(24).flex_none().px(12).gap(4).items_center().overflow_x_scroll().text_size(12).text_color(t.muted).children(out);
  }

  // 日本語版: 検索・置換のバー（VS Code の検索ウィジェットと同じ並び）。
  findBar(t) {
    const btn = (id, label, tip, on, click) => div().id(id).h(22).min_w(22).px(4).flex().items_center().justify_center().flex_none().rounded(4).cursor_pointer().text_size(11)
      .border_1().border_color(on ? t.accent : t.raised).bg(on ? t.accent + "33" : t.raised).text_color(on ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover)).tooltip(tip).on_click((_e, cx) => click(cx)).child(label);
    const field = (id, state) => div().id(id).w(230).h(24).px(6).flex().items_center().flex_none().rounded(4).border_1().border_color(t.border).bg(t.background)
      .cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(state).h_full().text_size(12).text_color(t.foreground));
    const opt = (id, label, k, tip) => btn(id, label, tip, this.findOpt[k], (cx) => { this.findOpt[k] = !this.findOpt[k]; this.findUpdate(); this.findGo(0, cx); });
    const n = this.hits.length, q = this.findIn.value();
    const status = this.findError ?? (!q ? "" : n ? `${this.hit >= 0 ? this.hit + 1 : "?"} / ${n}${n >= 20000 ? "+" : ""}` : "結果なし");
    const editable = Boolean(this.tab?.editable), replace = Boolean(this.find?.replace);
    return h_flex().flex_none().justify_end().px(16).child(v_flex().gap(4).p(6).rounded(6).border_1().border_color(t.border).bg(t.raised).shadow_lg()
      .child(h_flex().gap(3).items_center()
        .when(editable, (el) => el.child(btn("find-toggle-replace", replace ? "▾" : "▸", "置換の切り替え (cmd-alt-f)", false, (cx) => { this.find = { replace: !replace }; cx.notify(); })))
        .child(field("find-input", this.findIn))
        .child(opt("find-case", "Aa", "case", "大文字と小文字を区別する"))
        .child(opt("find-word", "ab", "word", "単語単位で一致"))
        .child(opt("find-regex", ".*", "regex", "正規表現を使う"))
        .child(div().w(76).flex_none().px(4).text_size(11).text_color(n || !q ? t.muted : t.ansi1).child(status))
        .child(btn("find-prev", "↑", "前の一致 (shift-enter)", false, (cx) => this.findGo(-1, cx)))
        .child(btn("find-next", "↓", "次の一致 (enter)", false, (cx) => this.findGo(1, cx)))
        .child(btn("find-close", "×", "閉じる (esc)", false, (cx) => this.closeFind(cx))))
      .when(replace && editable, (el) => el.child(h_flex().gap(3).items_center()
        .child(div().w(22).flex_none())
        .child(field("replace-input", this.replIn))
        .child(btn("replace-one", "置換", "置換 (enter)", false, (cx) => this.replaceOne(cx)))
        .child(btn("replace-all", "すべて置換", "すべて置換 (cmd-enter)", false, (cx) => this.replaceAll(cx))))));
  }

  // 日本語版: 行へ移動のバー。
  gotoBar(t) {
    const last = this.code ? this.code.value().split("\n").length : 0;
    return h_flex().flex_none().justify_center().px(16).child(h_flex().gap(8).p(6).items_center().rounded(6).border_1().border_color(t.border).bg(t.raised).shadow_lg()
      .child(div().id("goto-input").w(260).h(24).px(6).flex().items_center().rounded(4).border_1().border_color(t.accent).bg(t.background)
        .cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(this.gotoIn).h_full().text_size(12).text_color(t.foreground)))
      .child(div().text_size(11).text_color(t.dim).child(`1〜${last} 行（「行:列」も可）`)));
  }

  // 日本語版: ステータスバー（行・列、インデント、文字コード、改行、言語、折り返し、自動保存）。押せる項目は押して切り替える。
  statusBar(t, modal) {
    const tab = this.tab;
    this.cursor();
    const p = tab.pos ?? { line: 1, col: 1, sel: 0 };
    const item = (id, label, tip, click) => div().id(id).h_full().px(6).flex().items_center().flex_none()
      .when(Boolean(tip), (e) => e.tooltip(tip))
      .when(Boolean(click), (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => click(cx))).child(label);
    const indent = tab.indent ?? { tabs: false, size: 2 };
    return h_flex().id("files-status").h(24).flex_none().px(4).items_center().overflow_hidden().border_t(1).border_color(t.border).bg(t.raised).text_size(11).text_color(t.muted)
      .child(item("st-state", tab.saving ? "保存中…" : tab.dirty ? "● 未保存" : tab.editable ? "保存済み" : "読み取り専用"))
      .child(div().flex_1())
      .child(item("st-pos", `行 ${p.line}、列 ${p.col}${p.sel ? `（${p.sel} 文字選択）` : ""}`, "行へ移動 (ctrl-g)", (cx) => this.openGoto(cx)))
      .child(item("st-indent", indent.tabs ? `タブ: ${indent.size}` : `スペース: ${indent.size}`, tab.editable ? "インデントを切り替える（スペース 2 → 4 → タブ）" : null, tab.editable ? (cx) => this.cycleIndent(cx) : null))
      .when(modal, (el) => el.child(item("st-enc", "UTF-8")).child(item("st-eol", tab.eol ?? "LF")).child(item("st-lang", LANG_NAME[langFor(tab.file)] ?? langFor(tab.file))))
      .child(item("st-wrap", `折り返し: ${this.wrap ? "オン" : "オフ"}`, "折り返しを切り替える (alt-z)", (cx) => this.setWrap(!this.wrap, cx)))
      .child(item("st-auto", `自動保存: ${this.autoSave ? "オン" : "オフ"}`, "自動保存を切り替える（入力が止まって 1 秒後に保存）", (cx) => this.setAutoSave(!this.autoSave, cx)));
  }
}

// 日本語版: this.file・this.code などは、いま表に出ているタブの値（タブがなければ空）。
for (const k of ["file", "code", "text", "orig", "dirty", "editable", "md", "img", "fileError", "target", "saving"]) {
  Object.defineProperty(Files.prototype, k, { configurable: true, get() { return this.tab ? this.tab[k] : null; }, set(v) { if (this.tab) this.tab[k] = v; } });
}

export default Files;
