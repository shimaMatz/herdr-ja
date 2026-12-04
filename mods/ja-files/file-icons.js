// 日本語版: ファイルの種類ごとのアイコン。ja-files と ja-changes に同じ内容で置く（mod は自分のフォルダの外を読めない）。
// 直したら cp mods/ja-files/file-icons.js mods/ja-changes/ で揃え、cmp で同じことを確かめる。
// 言語はアプリ同梱のロゴ（icons/、単色）を言語の色で塗る。それ以外は file.svg を種類ごとの色で塗る。
import { svg } from "gpui-kit";

const TS = ["icons/tsc.svg", "#3178c6"], JS = ["icons/node.svg", "#5fa04e"], SH = ["icons/shell.svg", null];
const DATA = "#d4a72c", IMAGE = "#a074c4", WEB = "#e37933";
const BY_EXT = {
  ts: TS, tsx: TS, mts: TS, cts: TS, js: JS, jsx: JS, mjs: JS, cjs: JS,
  py: ["icons/python.svg", "#3776ab"], go: ["icons/go.svg", "#00add8"], rs: ["icons/cargo.svg", "#dea584"],
  swift: ["icons/swift.svg", "#f05138"], kt: ["icons/kotlin.svg", "#7f52ff"], kts: ["icons/kotlin.svg", "#7f52ff"],
  java: ["icons/java.svg", "#e76f00"], rb: ["icons/ruby.svg", "#cc342d"], php: ["icons/php.svg", "#777bb4"],
  dart: ["icons/dart.svg", "#0175c2"], lua: ["icons/lua.svg", "#6c78d4"], zig: ["icons/zig.svg", "#f7a41d"],
  scala: ["icons/scala.svg", "#dc322f"], r: ["icons/r.svg", "#276dc3"], jl: ["icons/julia.svg", "#9558b2"],
  hs: ["icons/ghci.svg", "#8f7fd6"], erl: ["icons/erl.svg", "#a90533"], ml: ["icons/ocaml.svg", "#ec6813"],
  nix: ["icons/nix.svg", "#7ebae4"], tf: ["icons/terraform.svg", "#844fba"], prisma: ["icons/prisma.svg", "#5a67d8"],
  astro: ["icons/astro.svg", "#ff5d01"], sh: SH, bash: SH, zsh: SH,
  md: [null, "#519aba"], mdx: [null, "#519aba"],
  json: [null, DATA], jsonc: [null, DATA], yaml: [null, DATA], yml: [null, DATA], toml: [null, DATA],
  png: [null, IMAGE], jpg: [null, IMAGE], jpeg: [null, IMAGE], gif: [null, IMAGE], webp: [null, IMAGE], svg: [null, IMAGE], ico: [null, IMAGE],
  html: [null, WEB], htm: [null, WEB], css: [null, WEB], scss: [null, WEB],
};
const BY_NAME = {
  dockerfile: ["icons/docker.svg", "#2496ed"], makefile: ["icons/make.svg", null],
  ".gitignore": ["icons/git.svg", "#f05032"], ".gitattributes": ["icons/git.svg", "#f05032"], ".gitmodules": ["icons/git.svg", "#f05032"],
};

// size の大きさのアイコン。当てはまらない種類は従来どおり灰色の file.svg。
export function fileIcon(path, size, t) {
  const base = (path ?? "").split("/").pop().toLowerCase();
  const ext = base.includes(".") ? base.split(".").pop() : "";
  const [src, color] = BY_NAME[base] ?? (base.startsWith("dockerfile.") ? BY_NAME.dockerfile : BY_EXT[ext]) ?? [null, null];
  return svg(src ?? "mods/ja-files/file.svg").size(size).flex_none().text_color(color ?? t.muted);
}
