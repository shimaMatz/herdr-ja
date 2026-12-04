// 日本語版: ターミナルに出た「ファイル:行」（エージェントの出力の store/reins.ts:26 など）を cmd-click したら、
// 左のワークツリーパネルのファイル表示に切り替えて、そのファイルのその行を開く。
// ターミナルのフォルダの外のファイルとリンクでないものは "pass" にして、いつもどおり外のアプリで開く。
import { run, setShared } from "herdr";

export async function handleLink({ link, source }) {
  if (link.kind !== "file") return "pass";
  const cwd = source.cwd;
  // 別マシンなどでパスが解決できないときは、元の文字列から行番号を外して使う。
  let path = link.path ?? link.raw.replace(/^file:\/\//, "").replace(/(?::\d+(?:[-:–]\d+)?|#L\d+(?:-L?\d+)?)$/, "");
  if (!path || /^[a-z]+:/i.test(path)) return "pass";
  if (path.startsWith("/") && (!cwd || !path.startsWith(cwd + "/"))) return "pass";
  // 行の範囲（:5-12 / #L5-L12）は終わりの行も拾う。
  const range = /(?::\d+[-–]|#L\d+-L?)(\d+)$/.exec(link.raw);
  const line = link.line ?? null, end = line && range && Number(range[1]) >= line ? Number(range[1]) : line;
  run("layout.select", { stack: "wt-panel-body", child: "wt-files" });
  run("layout.show", { id: "wt-panel" });
  setShared("ja-jump", { path, line, end, col: link.column ?? null, at: Date.now() });
  return "handled";
}
