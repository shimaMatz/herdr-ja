// Asks before something destructive, e.g. "Close space?". Opened as a
// dialog with props { title, detail, command: { name, args } }.
// Enter confirms (runs the command), Esc cancels.
// 日本語版: props.alt = { label, args } があれば 3 つ目のボタンを出す（例: 「保存 / 保存しない / キャンセル」）。
// 押すと command.shared に command.args と alt.args を合わせた値を入れる（command.shared のときだけ）。

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { run, props, closeOverlay, theme, setShared } from "herdr";

export default class Confirm extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  yes() {
    const p = props();
    closeOverlay(p.overlay);
    if (p.command.shared) setShared(p.command.shared, { ...(p.command.args ?? {}), at: Date.now() });
    else run(p.command.name, p.command.args ?? {});
  }

  alt() {
    const p = props();
    closeOverlay(p.overlay);
    if (p.command.shared) setShared(p.command.shared, { ...(p.command.args ?? {}), ...(p.alt.args ?? {}), at: Date.now() });
  }

  render(cx) {
    const t = theme();
    const p = props() ?? {};
    const button = (id, label, bg, fg, onClick) =>
      h_flex().id(id).h(32).px(14).items_center().rounded(8).border_1().border_color(id === "no" || id === "alt" ? t.input : bg).bg(bg).text_color(fg).cursor_pointer().hover((s) => s.opacity(0.88)).on_click(onClick).child(label);
    return v_flex()
      .id("confirm")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "enter") this.yes();
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.stop_propagation();
      })
      .size_full()
      .min_h(0)
      .p(18)
      .gap(12)
      .rounded(8)
      .bg(t.popover)
      .text_size(13)
      .child(h_flex().items_center().child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground).child(p.title ?? "よろしいですか？")).child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(div().flex_1().min_h(0).overflow_y_scrollbar().text_color(t.muted).child(p.detail ?? ""))
      .child(
        h_flex()
          .justify_end()
          .gap(8)
          .text_size(12)
          .child(button("no", "キャンセル", t.raised, t.foreground, () => closeOverlay(props().overlay)))
          .when(Boolean(p.alt?.label && p.command?.shared), (el) => el.child(button("alt", p.alt.label, t.raised, t.foreground, () => this.alt())))
          .child(button("yes", p.yes ?? "実行", t.solid, t.solid_foreground, () => this.yes())),
      );
  }
}
