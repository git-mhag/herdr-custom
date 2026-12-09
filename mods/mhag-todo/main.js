// A simple todo list in the side panel. Done items move to a collapsed "Done" section.
// The send arrows paste "- task" lines into the last focused terminal without Enter, so several can be collected;
// `todo` in a terminal prints that space's list (bin/todo.js reads shared.json).
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea } from "gpui-base";
import { theme, shared, setShared, spaces, panes, focused, run, notify, exec, home, checking, readTextFile, writeTextFile } from "herdr";

// Todos are kept per space (a branch's worktree is its own space): shared "todo.bySpace" = { spaceId: [items] }.
const all = () => { const v = shared("todo.bySpace"); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; };
const current = () => spaces().find(s => s.active)?.id;
const items = () => { const l = all()[current()]; return Array.isArray(l) ? l : []; };
// Mirrors every space's open tasks as Claude commands (/todo-<task>) through bin/todo.js.
const sync = (by) => {
  if (checking()) return;
  const names = Object.fromEntries(spaces().map(s => [s.id, s.name]));
  const open = Object.entries(by).filter(([id]) => names[id]).flatMap(([id, l]) => (Array.isArray(l) ? l : []).filter(i => !i.done).map(i => ({ space: names[id], text: i.text })));
  exec("node", [`${home()}/.local/bin/todo.js`, "--sync", JSON.stringify(open)])
    .then(r => { if (r.code) notify({ title: "Todo: Claude commands not updated", body: r.stderr, level: "error" }); }, e => notify({ title: "Todo: Claude commands not updated", body: String(e), level: "error" }));
};
// Textareas wrap long tasks; Enter still means "done typing", so a typed or pasted newline becomes a space.
const oneLine = (v) => v.replace(/\s*\n\s*/g, " ").trim();
const put = (id, list) => { const by = { ...all(), [id]: list }; setShared("todo.bySpace", by); sync(by); };

// Each local space's list is also kept as a Markdown checklist at the top of its git repo (worktree), so
// committing it carries the todos to another machine. The file wins when it differs (e.g. after a pull).
const FILE = ".herdr-todo.md";
const toMd = (list) => list.map(i => `- [${i.done ? "x" : " "}] ${i.text}\n`).join("");
const fromMd = (md) => md.split(/\r?\n/).flatMap((l, n) => { const m = /^\s*[-*] \[([ xX])\] (.*)$/.exec(l); return m && m[2].trim() ? [{ id: `f${n}`, text: m[2].trim(), done: m[1] !== " " }] : []; });
const paths = {}; // spaceId -> its file, once load found the repo
const seen = {}; // file -> text last read or written (writeTextFile refuses a stale one)
// A space's folder is where it was made (often home); its repo is where its first terminal is now, as in the sidebar.
const dirOf = (s) => { const tabs = new Set((s.tabs ?? []).map(t => t.id)); return panes().find(p => tabs.has(p.tab) && p.cwd)?.cwd || s.folder; };
const repoOf = async (s) => {
  const dir = dirOf(s);
  if (s.machine || !dir) return null; // writeTextFile is local only
  const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: dir });
  const root = r.code ? "" : r.stdout.trim();
  const norm = (x) => x.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return root && norm(root) !== norm(home()) ? root : null; // a dotfiles repo at home is not a project
};
const load = async (s) => {
  if (checking()) return;
  try {
    const root = await repoOf(s);
    if (!root) return void delete paths[s.id];
    const path = paths[s.id] = `${root}/${FILE}`;
    const text = seen[path] = await readTextFile(path);
    const list = Array.isArray(all()[s.id]) ? all()[s.id] : [];
    if (text === null) { if (list.length) store(s, list); }
    else if (text !== toMd(list)) put(s.id, fromMd(text));
  } catch (e) { notify({ title: "Todo: could not read " + FILE, body: String(e), level: "error" }); }
};
const store = (s, list) => {
  const path = paths[s.id];
  if (!path || checking() || (seen[path] == null && !list.length)) return;
  const text = toMd(list);
  if (text === seen[path]) return;
  writeTextFile(path, text, seen[path] ?? null).then(() => { seen[path] = text; },
    e => { notify({ title: "Todo: " + FILE + " changed on disk, reloaded it", body: String(e), level: "warning" }); load(s); });
};
const save = (list) => { const s = spaces().find(x => x.active); if (!s) return; put(s.id, list); store(s, list); };

export default class Todo extends View {
  init() {
    sync(all());
    this.doneOpen = false;
    this.typing = false;
    this.input = TextareaState.new({});
    this.input.set_auto_grow(1, 6);
    this.text = "";
    this.input.on("change", (_e, cx) => { if (this.input.value().includes("\n")) return this.add(cx); this.text = this.input.value(); cx.notify(); });
    this.input.on("submit", (_e, cx) => this.add(cx));
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    // Clicking a task's text edits it in place; Enter or clicking away saves (an emptied text keeps the old one).
    this.editing = null;
    this.edit = TextareaState.new({});
    this.edit.set_auto_grow(1, 8);
    this.edit.on("change", (_e, cx) => { if (this.edit.value().includes("\n")) this.commit(cx); });
    this.edit.on("submit", (_e, cx) => this.commit(cx));
    this.edit.on("blur", (_e, cx) => this.commit(cx));
  }

  add(cx) {
    const text = oneLine(this.input.value());
    this.input.set_value("");
    this.text = "";
    if (text) save([...items(), { id: `${Date.now()}${Math.floor(Math.random() * 1000)}`, text, done: false }]);
    cx.notify();
  }

  // Clicking this panel may take focus from the terminal, so remember the last focused one.
  // hc send always presses Enter, so paste through the clipboard instead; each line ends in a newline
  // so the next send starts on its own line.
  send(texts, cx) {
    const term = this.lastTerm;
    if (!term) return notify({ title: "Todo", body: "Click a terminal first, then send.", level: "warning" });
    cx.write_to_clipboard(texts.map(x => `- ${x}\n`).join(""));
    run("pane.focus", { terminal: term });
    run("terminal.paste");
  }

  sendButton(id, onClick, t) {
    return div().id(id).size(20).flex_none().flex().items_center().justify_center().rounded(5).text_color(t.dim).cursor_pointer()
      .hover(s => s.bg(t.raised).text_color(t.foreground)).on_click(onClick)
      .child(svg("mods/mhag-todo/send.svg").size(12));
  }

  startEdit(i, cx) {
    this.editing = i.id;
    this.edit.set_value(i.text);
    this.edit.focus();
    cx.notify();
  }

  commit(cx) {
    const id = this.editing;
    if (!id) return;
    this.editing = null;
    const text = oneLine(this.edit.value());
    if (text) this.update(id, x => [{ ...x, text }]);
    cx.notify();
  }

  update(id, fn) { save(items().flatMap(i => i.id === id ? fn(i) : [i])); }

  row(i, t) {
    const box = div().id(`todo-box-${i.id}`).size(16).flex_none().flex().items_center().justify_center().rounded_full().border_1().border_color(t.border).cursor_pointer()
      .on_click(() => this.update(i.id, x => [{ ...x, done: !x.done }]))
      .when(i.done, el => el.bg(t.border).child(svg("mods/mhag-todo/check.svg").size(11).text_color(t.background)));
    return h_flex().id(`todo-${i.id}`).min_h(30).flex_none().px(8).py(5).gap(9).items_center().rounded(7).hover(s => s.bg(t.hover))
      .child(box)
      .child(this.editing === i.id
        ? div().flex_1().min_w(0).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Textarea.new(this.edit).w_full().text_size(13).text_color(t.foreground))
        : div().id(`todo-text-${i.id}`).flex_1().min_w(0).text_size(13).text_color(i.done ? t.dim : t.muted).cursor_text().when(i.done, el => el.line_through())
          .on_click((_e, cx) => this.startEdit(i, cx)).child(i.text))
      .when(!i.done, el => el.child(this.sendButton(`todo-send-${i.id}`, (_e, cx) => this.send([i.text], cx), t)))
      .child(div().id(`todo-del-${i.id}`).size(20).flex_none().flex().items_center().justify_center().rounded(5).text_color(t.dim).cursor_pointer()
        .hover(s => s.bg(t.raised).text_color(t.foreground)).on_click(() => this.update(i.id, () => []))
        .child(svg("mods/mhag-todo/x.svg").size(12)));
  }

  render() {
    const t = theme();
    const f = focused();
    if (f?.terminal) this.lastTerm = f.terminal;
    // Re-read the repo's file whenever a space is shown again or its terminal moves to another folder.
    const s = spaces().find(x => x.active);
    const key = s && `${s.id}|${dirOf(s)}`;
    if (key !== this.loaded) { this.loaded = key; if (s) load(s); }
    const list = items();
    const open = list.filter(i => !i.done), done = list.filter(i => i.done);
    return v_flex().id("todo").size_full().min_h(0).overflow_hidden().bg(t.chrome).text_color(t.foreground).text_size(13)
      .child(h_flex().h(30).flex_none().px(10).gap(8).items_center().text_size(12).text_color(t.dim)
        .child(div().font_medium().child("Todo"))
        .child(div().flex_1().text_color(t.dim).text_right().child(open.length ? `${open.length} open` : ""))
        .when(open.length > 0, el => el.child(this.sendButton("todo-send-all", (_e, cx) => this.send(open.map(i => i.text), cx), t))))
      .child(h_flex().flex_none().m(8).min_h(32).gap(6).items_center()
        .child(div().id("todo-input").flex_1().min_w(0).min_h(32).px(10).py(7).flex().items_center().rounded(8).bg(t.background).cursor_text()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).relative().child(Textarea.new(this.input).w_full().text_size(12).text_color(t.muted))
          // Own placeholder, styled like the "Todo" header (the input's own can't be colored).
          .when(!this.text, el => el.child(div().id("todo-ph").absolute().left(10).top(0).bottom(0).flex().items_center().text_size(12).font_medium().text_color(t.dim)
            .on_click(() => this.input.focus()).child("Add a task")))))
      .child(v_flex().id("todo-list").flex_1().min_h(0).overflow_y_scrollbar().px(6).pb(6)
        .children(open.map(i => this.row(i, t)))
        .when(!open.length, el => el.child(div().p(8).text_size(12).text_color(t.dim).child(done.length ? "All done" : "Nothing to do"))))
      // Pinned to the bottom: opening it grows the done list upward, the header stays put.
      .child(v_flex().flex_none().px(6).pb(6)
        .when(this.doneOpen, el => el.child(v_flex().id("todo-done").max_h(280).overflow_y_scrollbar().children(done.map(i => this.row(i, t)))))
        .child(h_flex().id("todo-done-head").h(28).flex_none().px(8).gap(7).items_center().rounded(7).text_size(11.5).text_color(t.dim).cursor_pointer()
          .hover(s => s.text_color(t.foreground))
          .on_click((_e, cx) => { this.doneOpen = !this.doneOpen; cx.notify(); })
          .child(svg(`mods/mhag-todo/chevron-${this.doneOpen ? "down" : "right"}.svg`).size(11).flex_none())
          .child(`Done · ${done.length}`)));
  }
}
