// The canvas: cards the model draws in the side panel, for the person to read and press. A reply carries a patch in an
// openui-lang fence; statements merge by name, so a card that changes keeps its place. The language is a subset of
// OpenUI Lang (thesysdev/openui, MIT; see THIRD_PARTY_NOTICES.md), implemented here: no dependency and no build
// step. The first half of this file is the language and the canvas rules, the second the page.
// Everything here is for the person: the model is told how to draw by runtime/canvas.py, and only when they ask.
"use strict";
(() => {
  // ---- the library ------------------------------------------------------------------------------------------------
  // These lines are the schema checked here and, word for word, the signatures in the model's prompt
  // (runtime/canvas.py; tests/test_canvas.py fails when the two differ).
  const SIGNATURES = `
Tone = "neutral" | "good" | "warn" | "bad"
Status = "queued" | "running" | "waiting" | "done" | "failed" | "stopped"
Variant = "primary" | "secondary" | "danger"
Kind = "text" | "number" | "choice" | "check"
Grid(children: Component[]) — The canvas: cards in a responsive grid. Always the root.
Section(title: string, children: Component[]) — A titled group that spans the whole canvas.
Card(title: string, children: Component[], size?: "sm" | "md" | "lg") — A titled surface holding other components.
Stack(children: Component[], direction?: "column" | "row") — Items in a column, or a row.
Text(text: string | number) — A short line of text.
Stat(label: string, value: string | number, hint?: string, tone?: Tone) — One number or short value with a label.
Progress(label: string, done: number, total: number) — Work done out of a total.
Sparkline(label: string, values: number[]) — A small trend line.
Chart(title: string, labels: string[], values: number[]) — A small bar chart.
Table(columns: string[], rows: (string | number)[][]) — A compact table.
Timeline(events: {when: string, text: string, tone?: Tone}[]) — Events in order.
Callout(tone: Tone, text: string) — Something that needs attention.
Markdown(text: string) — A few lines of formatted text. Images are not shown.
Code(code: string, label?: string) — A short piece of code or output.
Diff(path: string, before: string, after: string) — A change to one file.
ProjectTile(name: string, running: number, unread?: number) — A project at a glance.
SessionCard(project: string, title: string, status: Status) — One conversation.
JobCard(title: string, status: Status, detail?: string) — One background job.
Button(label: string, action?: Action, variant?: Variant) — A press sends its label as a message, or runs its action.
Choices(buttons: Button[]) — A row of buttons for a decision.
Field(name: string, label: string, kind?: Kind, options?: string[], placeholder?: string) — One input in a Form.
Form(title: string, fields: Field[], submitLabel: string, action?: Action) — Submitting sends the field values too.
`.trim();

  const isElement = (v) => Boolean(v) && v.type === "element";
  const BASE = {
    string: (v) => typeof v === "string", number: (v) => typeof v === "number" && Number.isFinite(v),
    boolean: (v) => typeof v === "boolean", Component: isElement, Action: (v) => Array.isArray(v?.steps),
  };
  // A type as the signatures write it, into a check of a value.
  function typeCheck(src) {
    let i = 0;
    const ws = () => { while (src[i] === " ") i++; };
    const union = () => {
      const alts = [postfix()];
      for (ws(); src[i] === "|"; ws()) { i++; alts.push(postfix()); }
      return alts.length === 1 ? alts[0] : (v) => alts.some((t) => t(v));
    };
    const postfix = () => {
      let t = base();
      for (ws(); src.startsWith("[]", i); ws()) {
        i += 2;
        const item = t;
        t = (v) => Array.isArray(v) && v.every(item);
      }
      return t;
    };
    const base = () => {
      ws();
      if (src[i] === "(") { i++; const t = union(); ws(); i++; return t; }
      if (src[i] === '"') {
        const end = src.indexOf('"', i + 1), word = src.slice(i + 1, end);
        i = end + 1;
        return (v) => v === word;
      }
      if (src[i] === "{") {
        const fields = [];
        for (i++, ws(); src[i] !== "}"; ws()) {
          const m = /^(\w+)(\??):/.exec(src.slice(i));
          i += m[0].length;
          fields.push([m[1], !m[2], union()]);
          ws();
          if (src[i] === ",") i++;
        }
        i++;
        return (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v)
          && fields.every(([k, needed, t]) => (v[k] == null ? !needed : t(v[k])));
      }
      const word = /^\w+/.exec(src.slice(i))[0];
      i += word.length;
      return BASE[word] || ((v) => isElement(v) && v.name === word);   // a type's name, else a component's
    };
    return union();
  }
  const LIBRARY = {};
  for (const line of SIGNATURES.split("\n")) {
    const alias = /^(\w+) = (.*)$/.exec(line);
    if (alias) { BASE[alias[1]] = typeCheck(alias[2]); continue; }
    const [, name, inner] = /^(\w+)\((.*)\) — /.exec(line);
    const parts = [];
    let from = 0;
    walk(inner, (ch, i, depth) => {
      if (ch === "," && depth === 0) { parts.push(inner.slice(from, i)); from = i + 1; }
    });
    parts.push(inner.slice(from));
    LIBRARY[name] = parts.map((part) => {
      const [, param, optional, type] = /^\s*(\w+)(\??):\s*(.*)$/.exec(part);
      // a list of components: one that could not be drawn leaves the list, and the rest still draw
      const item = /^[A-Z]\w*\[\]$/.test(type) ? typeCheck(type.slice(0, -2)) : null;
      return { name: param, optional: Boolean(optional), type, check: typeCheck(type), item };
    });
  }

  // ---- the language -----------------------------------------------------------------------------------------------
  const FENCE = /^```openui(?:-lang)?[^\n]*\n([\s\S]*?)(?:^```[ \t\r]*$|(?![\s\S]))/gm;
  /** The statements a reply's fences carry, so far. Safe on half-streamed text. */
  const patchOf = (reply) => [...String(reply || "").matchAll(FENCE)].map((m) => m[1]).join("\n");

  // Visits each character outside strings and comments with its bracket depth, and says whether the text ends
  // inside a string or a bracket: a statement the model has not finished.
  function walk(text, at, comment) {
    let depth = 0, quote = "";
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quote) {
        if (ch === "\\") i++;
        else if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === "#" || (ch === "/" && text[i + 1] === "/")) {
        const start = i;
        while (i + 1 < text.length && text[i + 1] !== "\n") i++;
        if (comment) comment(start, i + 1);
        continue;
      }
      if ("([{".includes(ch)) { at(ch, i, depth); depth++; continue; }
      if (")]}".includes(ch)) depth = Math.max(0, depth - 1);
      at(ch, i, depth);
    }
    return depth > 0 || quote !== "";
  }
  /** The longest prefix ending on a statement boundary: a newline outside any string or bracket. */
  function finishedPrefix(text) {
    let end = 0;
    walk(text, (ch, i, depth) => { if (ch === "\n" && depth === 0) end = i + 1; });
    return text.slice(0, end);
  }
  function withoutComments(text) {
    let out = "", from = 0;
    walk(text, () => {}, (start, end) => { out += text.slice(from, start); from = end; });
    return out + text.slice(from);
  }
  const nameOf = (source) => /^(\$?[A-Za-z_]\w*)\s*=/.exec(source)?.[1] ?? "";
  const isNull = (source) => /=\s*null\s*$/.test(source);
  /** A program's statements by name, in order. */
  function statements(program) {
    const out = new Map(), cuts = [0];
    walk(program, (ch, i, depth) => { if (ch === "\n" && depth === 0) cuts.push(i + 1); });
    cuts.push(program.length);
    for (let i = 0; i + 1 < cuts.length; i++) {
      const source = program.slice(cuts[i], cuts[i + 1]).trim(), name = nameOf(source);
      if (name) out.set(name, source);
    }
    return out;
  }
  function references(source) {
    let bare = "", last = 0;
    // only what walk visits, so a word inside a string is not a reference
    walk(source, (ch, i) => { bare += (i > last + 1 ? " " : "") + ch; last = i; });
    // not a field read (q.running) or an object key ({running: 0})
    return bare.replace(/\.\s*[$A-Za-z_]\w*/g, " ").replace(/([{,]\s*)[$A-Za-z_]\w*\s*:/g, "$1")
      .match(/[$A-Za-z_]\w*/g) ?? [];
  }
  /** A statement and everything it reaches, itself first. */
  function closure(program, name) {
    const all = typeof program === "string" ? statements(program) : program, seen = new Set(), out = [];
    const visit = (n) => {
      const source = all.get(n);
      if (!source || seen.has(n)) return;
      seen.add(n);
      out.push(source);
      references(source.slice(source.indexOf("=") + 1)).forEach(visit);
    };
    visit(name);
    return out;
  }
  const reachable = (program) => new Set(closure(program, "root").map(nameOf));
  /** Edit mode: a patch's statements replace those of the same name or join the end, `name = null` removes one,
   *  and what root no longer reaches goes. With no root nothing is known to be unused, so nothing is removed. */
  function merge(program, patch) {
    const all = statements(program);
    for (const [name, source] of statements(patch)) {
      if (isNull(source)) all.delete(name); else all.set(name, source);
    }
    if (all.has("root")) {
      const kept = new Set(closure(all, "root").map(nameOf));
      for (const name of [...all.keys()]) if (!kept.has(name) && name[0] !== "$") all.delete(name);
    }
    return [...all.values()].join("\n");
  }

  function parseExpression(src) {
    let i = 0;
    const fail = (what) => { throw new Error(what); };
    const ws = () => { while (i < src.length && /\s/.test(src[i])) i++; };
    const word = () => {
      const m = /^\$?[A-Za-z_]\w*/.exec(src.slice(i));
      if (!m) fail(`unexpected ${src[i] === undefined ? "end" : `"${src[i]}"`}`);
      i += m[0].length;
      return m[0];
    };
    const string = () => {
      const quote = src[i++];
      let out = "";
      for (; i < src.length && src[i] !== quote; i++) {
        if (src[i] !== "\\") { out += src[i]; continue; }
        const ch = src[++i];
        if (ch === "u" && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 1, i + 5))) {
          out += String.fromCharCode(parseInt(src.slice(i + 1, i + 5), 16));
          i += 4;
        } else out += { n: "\n", t: "\t", r: "\r" }[ch] ?? ch ?? "";
      }
      if (src[i++] !== quote) fail("a string is not closed");
      return out;
    };
    const list = (close) => {
      const items = [];
      for (ws(); src[i] !== close; ws()) {
        items.push(value());
        ws();
        if (src[i] === ",") i++;
        else if (src[i] !== close) fail(`expected , or ${close}`);
      }
      i++;
      return items;
    };
    function value() {
      ws();
      const ch = src[i];
      if (ch === '"' || ch === "'") return { lit: string() };
      if (ch === "[") { i++; return { arr: list("]") }; }
      if (ch === "{") {
        const entries = [];
        for (i++, ws(); src[i] !== "}"; ws()) {
          const key = src[i] === '"' || src[i] === "'" ? string() : word();
          ws();
          if (src[i++] !== ":") fail("expected : after a key");
          entries.push([key, value()]);
          ws();
          if (src[i] === ",") i++;
          else if (src[i] !== "}") fail("expected , or }");
        }
        i++;
        return { obj: entries };
      }
      const number = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(src.slice(i));
      if (number) { i += number[0].length; return { lit: Number(number[0]) }; }
      const builtin = ch === "@";
      if (builtin) i++;
      const name = word();
      ws();
      if (src[i] === "(") { i++; return { call: (builtin ? "@" : "") + name, args: list(")") }; }
      if (builtin) fail(`@${name} needs arguments`);
      if (name === "true" || name === "false") return { lit: name === "true" };
      if (name === "null") return { lit: null };
      const path = [];
      while (src[i] === ".") { i++; path.push(word()); }
      return { ref: name, path };
    }
    const node = value();
    ws();
    if (i < src.length) fail(`unexpected "${src[i]}"`);
    return node;
  }

  const MAX_NODES = 10000, MAX_DEPTH = 60, TOO_LARGE = "too large to draw";
  /**
   * A program as plain data: components as {type: "element", name, props, sid}, where sid is the statement that
   * named it. What cannot be read is left out and said in errors, and the rest still draws (drop and render);
   * over says the program was too large to draw at all. readQuery(tool, args, defaults, seconds) answers a Query
   * statement; without it a query gives its defaults.
   */
  function evaluate(program, readQuery) {
    const all = statements(program), values = new Map(), resolving = [], errors = [];
    let nodes = 0;
    const say = (what) => errors.push(`${resolving[resolving.length - 1] || "program"}: ${what}`);
    function named(name) {
      if (values.has(name)) return values.get(name);
      const source = all.get(name);
      if (!source) { errors.push(`${name} is used but never defined`); values.set(name, null); return null; }
      if (resolving.includes(name) || resolving.length > MAX_DEPTH) return null;   // a cycle draws nothing
      resolving.push(name);
      let v = null;
      try {
        const node = parseExpression(source.slice(source.indexOf("=") + 1));
        if (node.call === "Query") {
          const [tool, args, defaults, seconds] = node.args.map((n) => run(n, null));
          v = readQuery ? readQuery(String(tool), args, defaults ?? null, Number(seconds) || 0) : defaults ?? null;
        } else {
          v = run(node, null);
          if (isElement(v)) v = { ...v, sid: name };
        }
      } catch (err) {
        if (err.message === TOO_LARGE) throw err;
        say(err.message);
      }
      resolving.pop();
      values.set(name, v);
      return v;
    }
    function run(node, env) {
      if ("lit" in node) return node.lit;
      if (node.arr) return node.arr.map((n) => run(n, env));
      if (node.obj) {
        return Object.fromEntries(node.obj.filter(([k]) => k !== "__proto__").map(([k, n]) => [k, run(n, env)]));
      }
      if (node.ref !== undefined) {
        let v = env && Object.hasOwn(env, node.ref) ? env[node.ref] : node.ref.startsWith("$") ? null : named(node.ref);
        for (const key of node.path) v = v !== null && typeof v === "object" && Object.hasOwn(v, key) ? v[key] : null;
        return v ?? null;
      }
      const name = node.call;
      if (name === "@Each") {                              // its variable reaches the repeated component only
        const items = run(node.args[0] || { lit: null }, env), as = run(node.args[1] || { lit: null }, env);
        if (!Array.isArray(items) || typeof as !== "string" || !node.args[2]) return [];
        return items.map((item) => run(node.args[2], { ...env, [as]: item }));
      }
      if (name === "@Run") return { steps: [{ refresh: node.args[0]?.ref || "" }] };
      const args = node.args.map((n) => run(n, env));
      if (name === "@ToAssistant") return { steps: [{ say: text(args[0]), context: args[1] ?? null }] };
      if (name === "@OpenUrl") return { steps: [{ open: args[0] }] };
      if (name[0] === "@") return { steps: [{ refused: "The canvas cannot do that." }] };
      if (name === "Action") return { steps: list(args[0]).flatMap((a) => list(a?.steps)) };
      // data is read by a statement of its own, and nothing on the canvas changes anything directly
      if (name === "Query" || name === "Mutation") { say(`${name} must be a statement of its own`); return null; }
      const params = LIBRARY[name];
      if (!params) { say(`there is no component ${name}`); return null; }
      if (++nodes > MAX_NODES) throw new Error(TOO_LARGE);
      const props = {};
      for (const [at, p] of params.entries()) {         // arguments beyond the signature are dropped
        let v = args[at] ?? null;
        if (p.item && Array.isArray(v)) {
          const given = v.flat(Infinity).filter((x) => x != null);
          v = given.filter(p.item);
          if (v.length < given.length) say(`${name}: an item of ${p.name} is not ${p.type.slice(0, -2)}`);
        }
        if (v === null) {
          if (p.optional) continue;
          say(`${name} needs ${p.name}`);
          return null;
        }
        if (!p.check(v)) {
          say(`${name}: ${p.name} is not ${p.type}`);
          if (p.optional) continue;
          return null;
        }
        props[p.name] = v;
      }
      return { type: "element", name, props };
    }
    let root = null, over = false;
    if (all.has("root")) {
      try { root = named("root"); } catch (err) { over = true; errors.push(`program: ${err.message}`); }
    }
    return { root: isElement(root) ? root : null, over, errors: [...new Set(errors)] };
  }

  // ---- the canvas rules -------------------------------------------------------------------------------------------
  // What the canvas shows, as pure functions over one merged program. While a reply streams only its finished
  // statements are merged: a half-written root or card would replace the good one. When the reply ends the whole
  // patch is merged once more, and what it broke is said in errors.
  const EMPTY = { program: "", pins: [], shelf: [], history: [], errors: [] };
  const MAX_PROGRAM = 32000, MAX_STATEMENTS = 300, MAX_HISTORY = 50, MAX_SHELF = 12, MAX_ERRORS = 10;
  const MAX_EXPANDED = 5000;

  /** A saved canvas as this code expects it, whatever older or partial data holds. */
  const normalize = (c) => ({
    program: typeof c?.program === "string" ? c.program : "",
    pins: list(c?.pins).filter((p) => typeof p === "string"),
    shelf: list(c?.shelf).filter((s) => s && typeof s.name === "string" && typeof s.source === "string"),
    history: list(c?.history).filter((h) => typeof h === "string"),
    errors: list(c?.errors).filter((e) => typeof e === "string"),
  });
  // The array a Grid is called with, as written: where it sits and what it holds. null when root is not a plain
  // list, like Grid(cards).
  function rootList(source) {
    if (!source) return null;
    let open = -1, close = -1, from = 0;
    const items = [];
    walk(source, (ch, i, depth) => {
      if (close >= 0) return;
      if (open < 0) { if (ch === "[" && depth === 1) { open = i; from = i + 1; } return; }
      if (depth === 2 && ch === ",") { items.push(source.slice(from, i).trim()); from = i + 1; }
      if (depth === 1 && ch === "]") { items.push(source.slice(from, i).trim()); close = i; }
    });
    if (open < 0 || close < 0) return null;
    // an opening paren before the list means it is not the first argument
    if (source.slice(source.indexOf("=") + 1, open).split("(").length !== 2) return null;
    return { open, close, items: items.filter(Boolean) };
  }
  const isName = (s) => /^[A-Za-z_]\w*$/.test(s);
  /** The cards a program shows at the top level, by statement name. */
  const topLevel = (program) => (rootList(statements(program).get("root"))?.items ?? []).filter(isName);
  function withRootItems(program, items) {
    const source = statements(program).get("root"), found = rootList(source);
    return found ? source.slice(0, found.open + 1) + items.join(", ") + source.slice(found.close) : null;
  }
  // `a = Stack([b, b])` doubles with each line, and a few hundred characters could hang the window. This counts
  // before anything is drawn.
  function tooLarge(program) {
    const all = statements(program), sizes = new Map();
    const size = (name) => {
      if (sizes.has(name)) return sizes.get(name);
      sizes.set(name, 1);                                // a cycle counts once, and draws nothing
      const source = all.get(name) ?? "";
      const total = references(source.slice(source.indexOf("=") + 1))
        .reduce((sum, r) => sum + (all.has(r) ? size(r) : 1), 1);
      sizes.set(name, Math.min(total, 1e9));
      return sizes.get(name);
    };
    return [...all.keys()].some((name) => size(name) > MAX_EXPANDED);
  }
  // A pinned card the merge dropped comes back as it was: the model cannot remove what the person chose to keep.
  // It can still change one.
  function holdPins(before, after, pins) {
    const now = statements(after), items = rootList(now.get("root"))?.items;
    if (!items) return after;
    const drawn = reachable(after), had = statements(before);
    const back = pins.filter((p) => !drawn.has(p) && had.has(p));
    if (!back.length) return after;
    const root = withRootItems(after, [...items, ...back.filter((p) => !items.includes(p))]);
    if (!root) return after;
    const missing = back.flatMap((p) => closure(had, p)).filter((source) => !now.has(nameOf(source)));
    return merge(after, [...missing, root].join("\n"));
  }
  // names a root lists that neither it nor the canvas before it defines
  function undefinedInRoot(before, program) {
    const all = statements(program), had = statements(before);
    return topLevel(program).filter((n) => !all.has(n) && !had.has(n));
  }
  // The model's picture of the canvas goes stale when the person puts a card away or goes back a version, and a
  // reply built on it lists a card that is nowhere now. That list is not a choice: the cards on the canvas stay,
  // and only `name = null` removes one.
  function keepStale(before, after, patch) {
    const now = statements(after), had = statements(before);
    if (!undefinedInRoot(before, after).length || !rootList(had.get("root"))) return after;
    const nulled = [...statements(patch)].filter(([, s]) => isNull(s)).map(([n]) => n);
    const kept = topLevel(before).filter((n) => !nulled.includes(n));
    const root = withRootItems(after, kept);
    if (!root) return after;
    const missing = kept.flatMap((n) => closure(had, n)).filter((source) => !now.has(nameOf(source)));
    return merge(after, [...missing, root].join("\n"));
  }
  // A component the reply wrote and left out of root is one it meant to show. Only a new name: leaving out a card
  // already on the canvas is how one is removed.
  function listForgotten(before, after, patch) {
    const now = statements(after), had = statements(before), drawn = reachable(after);
    const loose = [...statements(patch)].filter(([n, s]) => !drawn.has(n) && !had.has(n) && !isNull(s));
    const inner = new Set(loose.flatMap(([, s]) => references(s.slice(s.indexOf("=") + 1))));
    const cards = loose.filter(([n, s]) => !inner.has(n) && /=\s*(?!Query\(|Mutation\()[A-Z]\w*\(/.test(s))
      .map(([n]) => n);
    if (!cards.length) return after;
    const root = now.has("root") ? withRootItems(after, [...(rootList(now.get("root"))?.items ?? []), ...cards])
      : !before.trim() && `root = Grid([${cards.join(", ")}])`;
    return root ? merge(after, [...loose.map(([, s]) => s), root].join("\n")) : after;
  }
  function problems(program) {
    const found = evaluate(program);
    return { root: Boolean(found.root), incomplete: walk(program, () => {}),
      errors: found.errors.slice(0, MAX_ERRORS) };
  }
  // Merges a patch, holding pins. Whatever is wrong with it, the canvas that works stays.
  // ponytail: a Query written inside a card's list is a read error for that card, said to the person. Lifting it
  // into a statement of its own is the upgrade if models keep writing it that way.
  function apply(c, patch) {
    const over = `The canvas would be over ${MAX_PROGRAM} characters. Remove something first.`;
    if (patch.length > MAX_PROGRAM) return { program: c.program, errors: [over] };
    const clean = withoutComments(patch), merged = merge(c.program, clean);
    const stale = undefinedInRoot(c.program, merged);
    const next = listForgotten(c.program, holdPins(c.program, keepStale(c.program, merged, clean), c.pins), clean);
    const count = statements(next).size;
    // something already over a limit may still shrink
    if (count > MAX_STATEMENTS && count > statements(c.program).size) {
      return { program: c.program,
        errors: [`The canvas would hold over ${MAX_STATEMENTS} statements. Remove something first.`] };
    }
    if (next.length > MAX_PROGRAM && next.length >= c.program.length) return { program: c.program, errors: [over] };
    if (tooLarge(next)) {
      return { program: c.program, errors: ["The patch repeats statements inside each other too many times to "
        + "draw, so it was not applied."] };
    }
    const drawn = reachable(next), had = statements(c.program);
    const lostPins = c.pins.filter((p) => had.has(p) && !drawn.has(p));
    if (lostPins.length) {
      return { program: c.program, errors: [`Keep root a plain Grid([...]) of names while ${lostPins.join(", ")} `
        + "is pinned. The patch was not applied."] };
    }
    const p = problems(next);
    if (!p.root) {
      return { program: c.program,
        errors: ["The patch left the canvas with no root, so it was not applied.", ...p.errors].slice(0, MAX_ERRORS) };
    }
    const written = statements(clean);
    const notes = [
      ...(clean.trim() && !written.size ? ["That block held no statements, so nothing changed."] : []),
      ...(stale.length && next !== c.program && !undefinedInRoot(c.program, next).length
        ? [`root listed ${stale.join(", ")}, which is not on the canvas, so the cards already there were kept. `
          + "Build root from the canvas as it is now, and set a card to null to remove it."] : []),
      ...[...written].filter(([n, s]) => !drawn.has(n) && !isNull(s))
        .map(([n]) => `${n} is not used by root, so it was dropped. List it in root to draw it.`),
      ...(rootList(statements(next).get("root")) ? []
        : ["Write root as Grid([a, b]) with statement names, so cards can be pinned and put away."]),
    ];
    return { program: next, errors: [...p.errors, ...notes].slice(0, MAX_ERRORS) };
  }
  /** What to show while a reply streams. Changes nothing that is saved. */
  function preview(c, patch) {
    const done = finishedPrefix(patch);
    return done.trim() ? apply(c, done).program : c.program;
  }
  // a card's first string names it, except where the first is its project
  function titleOf(source, fallback) {
    const strings = [...source.slice(0, 2000).matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
    const raw = strings[/=\s*SessionCard\(/.test(source) ? 1 : 0];
    if (!raw) return fallback;
    try { return JSON.parse(`"${raw}"`) || fallback; } catch { return raw; }
  }
  function shelfWith(shelf, program, names) {
    const all = statements(program);
    const added = [...new Set(names)].map((name) => {
      const parts = closure(all, name);
      return { name, title: titleOf(parts[0] ?? "", name), source: parts.join("\n") };
    }).filter((item) => item.source);
    const taken = new Set(added.map((a) => a.name));
    return [...added, ...shelf.filter((s) => !taken.has(s.name))].slice(0, MAX_SHELF);
  }
  // Moves the canvas to a new program: what left goes to the shelf, what came back leaves it, and the old program
  // joins the history.
  function moveTo(c, program, errors) {
    if (program.trim() === c.program.trim()) return { ...c, errors };
    const drawn = reachable(program), gone = topLevel(c.program).filter((n) => !drawn.has(n));
    return { ...c, program, errors,
      shelf: shelfWith(c.shelf, c.program, gone).filter((s) => !drawn.has(s.name)),
      history: c.program ? [...c.history, c.program].slice(-MAX_HISTORY) : c.history };
  }
  /** Merges a reply's patch for good. complete is false when the reply was cut short or went on to a command, so
   *  only its finished statements count. A last statement the model never finished is left out and said. */
  function commit(c, patch, complete = true) {
    const whole = complete ? patch : finishedPrefix(patch);
    if (!whole.trim()) return c.errors.length ? { ...c, errors: [] } : c;
    let { program, errors } = apply(c, whole);
    if (complete && program !== c.program && problems(program).incomplete) {
      ({ program, errors } = apply(c, finishedPrefix(patch)));
      errors = [...errors, "The last statement was cut off, so it was left out."].slice(0, MAX_ERRORS);
    }
    return moveTo(c, program, errors);
  }
  /** The cards a change touched, which are the ones to draw the eye to. */
  function changedCards(before, after) {
    const was = statements(before), now = statements(after);
    return new Set(topLevel(after).filter((n) => closure(was, n).join("\n") !== closure(now, n).join("\n")));
  }
  function setPinned(c, name, on) {
    const pins = c.pins.filter((p) => p !== name);
    return { ...c, pins: on ? [...pins, name] : pins };
  }
  /** The person put a card away. It is no longer pinned, or it would come straight back. */
  function shelve(c, name) {
    const items = rootList(statements(c.program).get("root"))?.items;
    const root = items && withRootItems(c.program, items.filter((n) => n !== name));
    return root ? moveTo(setPinned(c, name, false), merge(c.program, root), []) : c;
  }
  function restore(c, name) {
    const item = c.shelf.find((s) => s.name === name);
    if (!item) return c;
    const now = statements(c.program), items = rootList(now.get("root"))?.items;
    if (now.has("root") && !items) return c;             // a root that is not a plain list has nowhere to put it
    const root = !items ? `root = Grid([${name}])`
      : withRootItems(c.program, items.includes(name) ? items : [...items, name]);
    // statements written since it left stay: the card may share them with one still drawn
    const parts = [...statements(item.source)].filter(([n]) => n === name || !now.has(n)).map(([, source]) => source);
    const next = merge(c.program, [...parts, root].join("\n"));
    return next.length > MAX_PROGRAM ? c : moveTo(c, next, []);
  }
  /** Goes back to an earlier version. It joins the history, so it can be undone too. */
  function backTo(c, index) {
    const old = c.history[index];
    if (old === undefined) return c;
    const next = holdPins(c.program, old, c.pins);
    return next.length > MAX_PROGRAM ? c : moveTo(c, next, []);
  }

  // ---- what a press may do ----------------------------------------------------------------------------------------
  // A program is written by a model that may have read something hostile, so this decides, not it.
  const list = (v) => (Array.isArray(v) ? v : []);
  const text = (v) => {
    try { return v == null ? "" : typeof v === "object" ? JSON.stringify(v) ?? "" : String(v); } catch { return ""; }
  };
  const num = (v) => (typeof v !== "object" && Number.isFinite(Number(v)) ? Number(v) : 0);
  /** Only a real web address. No javascript:, no file:, no user:pass@ to dress up the host. */
  function safeUrl(raw) {
    try {
      const u = new URL(typeof raw === "string" ? raw : "");
      return (u.protocol === "http:" || u.protocol === "https:") && u.hostname && !u.username && !u.password ? u : null;
    } catch { return null; }
  }
  /** Where a press goes if it leaves the app. The page draws this beside the label, which could lie. */
  function destination(action) {
    const urls = list(action?.steps).filter((s) => s && "open" in s).map((s) => safeUrl(s.open));
    return { host: [...new Set(urls.flatMap((u) => (u ? [u.hostname] : [])))].join(", ") || null,
      bad: urls.some((u) => !u) };
  }
  const PRESSED = "From the canvas: ", MAX_CONTEXT = 2000;
  // A press is the person's next message, marked so both they and the model can tell it from typing.
  function said(message, context, values) {
    const more = values && Object.keys(values).length
      ? { ...(context && typeof context === "object" && !Array.isArray(context) ? context
        : context != null ? { context } : {}), ...values } : context;
    let out = PRESSED + message;
    if (more != null && !(typeof more === "object" && !Object.keys(more).length)) {
      // a model can pass a whole component as context; only its data is worth sending
      const json = JSON.stringify(more, (_k, v) => (isElement(v) ? undefined : v)) ?? "";
      out += `\nContext: ${json.length > MAX_CONTEXT ? json.slice(0, MAX_CONTEXT) + "…" : json}`;
    }
    return out;
  }
  /** What a press does. With no action it says its label. */
  function effects(action, label, values) {
    const steps = list(action?.steps);
    if (!steps.length) return [{ say: said(label, null, values) }];
    return steps.map((s) => {
      if (s && "say" in s) return { say: said(s.say || label, s.context, values) };
      if (s && "open" in s) {
        const u = safeUrl(s.open);
        return u ? { open: u.href } : { refused: "That link is not a web address, so it was not opened." };
      }
      return s && "refresh" in s ? { refresh: s.refresh } : { refused: "The canvas cannot do that." };
    });
  }

  const core = { SIGNATURES, LIBRARY, EMPTY, MAX_PROGRAM, patchOf, finishedPrefix, statements, merge, evaluate,
    normalize, topLevel, tooLarge, preview, commit, changedCards, setPinned, shelve, restore, backTo, safeUrl,
    destination, effects };
  if (typeof document === "undefined") { globalThis.freehandCanvas = { core }; return; }   // the Node contract tests


  // ---- the page ---------------------------------------------------------------------------------------------------
  const zh = () => document.documentElement.lang === "zh-CN";
  const tr = (en, cn) => (zh() && cn ? cn : en);
  ICONS.canvas = "M4 5h7v6H4zM13 5h7v9h-7zM4 13h7v6H4zM13 16h7v3h-7z";
  const REFRESH_FLOOR = 5, REFRESH_CEILING = 3600, REFRESH_IDLE = 15;   // seconds between reads of live data
  // one conversation's canvas: loaded from the service, which keeps it with the session
  let cur = { sid: null };
  // The session's own setting. While its history is read back the page has no state yet, so what it opened with
  // stands in: a reply drawn then must already know whether its patch is a canvas chip or a block of code.
  const on = () => view.session === cur.sid && (view.state || cur.opening)?.canvas === true;
  const busy = () => atWork(view.state);
  const loaded = () => cur.sid === view.session && Boolean(cur.canvas);
  const shows = () => Boolean(view.session) && (on() || (loaded() && Boolean(cur.canvas.program)));
  const part = (tag, cls) => el(tag, cls);
  const strip = part("ul", "cv-strip"), tools = part("span", "cv-tools"), range = part("input", "");
  const bar = part("div", "cv-bar"), shelf = part("ul", "cv-shelf"), trouble = part("details", "cv-problems");
  const grid = part("div", "cv-grid"), blank = part("div", "cv-blank"), host = part("div", "canvas");
  bar.append(tools, range);
  host.append(strip, bar, shelf, trouble, grid, blank);
  let kept = new Map(), rows = null, timer = 0, every = REFRESH_IDLE, frame = 0;

  function start(sid, opening = null) {
    cur = { sid, opening, canvas: null, at: 0, queue: [], reply: "", replyAt: 0, shown: null, viewing: null,
      shelfOpen: false, fresh: new Set(), saving: null, dirty: false, last: null };
    kept = new Map();
    grid.replaceChildren();
    const mine = cur;
    api(`/api/sessions/${sid}/canvas`).then(({ canvas }) => {
      if (cur !== mine) return;
      cur.canvas = normalize(canvas);
      cur.at = Number(canvas?.at) || 0;
      for (const entry of cur.queue.splice(0)) merged(entry);
      window.freehandPanels?.drawTabs(view.drawer);        // a conversation with a canvas has its tab
      draw();
    }).catch(() => {});                                    // an older service: no canvas, and no tab for one
  }
  // The service stamps each save. A reply read back from the journal is merged only if it is newer than that
  // stamp: it ended while no page was open. A live one always is.
  function merged(entry) {
    if (!cur.canvas) { cur.queue.push(entry); return; }
    if (!on() || (!entry.live && entry.at <= cur.at)) return;
    const before = cur.canvas, next = commit(before, entry.patch, entry.complete);
    if (next === before) return;
    cur.fresh = changedCards(before.program, next.program);
    cur.last = entry;
    change(next, entry.live);
  }
  // drawn: the model drew this just now, so the panel opens beside the conversation, unless another is open or it
  // would cover the conversation. What the person did, or what is read back, only redraws.
  function change(next, drawn = false) {
    cur.canvas = next;
    cur.viewing = null;
    save();
    reveal(drawn);
  }
  const reveal = (drawn) => (drawn && !view.drawer && innerWidth > 1000 ? open() : draw());
  // One save at a time, each of the canvas as it is by then. A page that did not have the latest (another window
  // pinned a card) takes the saved one, merges its own last patch again, which changes nothing twice, and saves.
  function save() {
    const mine = cur;
    if (mine.saving) { mine.dirty = true; return; }
    mine.dirty = false;
    mine.saving = api(`/api/sessions/${mine.sid}/canvas`, { canvas: mine.canvas, base: mine.at }).then((res) => {
      mine.at = Number(res.canvas?.at) || 0;
      if (res.saved) return;
      const theirs = normalize(res.canvas);
      mine.canvas = mine.last ? commit(theirs, mine.last.patch, mine.last.complete) : theirs;
      mine.dirty = mine.dirty || mine.canvas !== theirs;
      if (cur === mine) draw();
    }).catch((err) => { if (cur === mine) toast(err.message); }).finally(() => {
      mine.saving = null;
      if (mine.dirty && cur === mine) save();
    });
  }

  // Each event the page shows, live or read back. Text gathers until the model goes on to a command or the turn
  // ends; then its patch is merged.
  function event(ev) {
    if (view.session && cur.sid !== view.session) start(view.session);
    if (cur.sid !== view.session) return;
    if (ev.type === "text") {
      cur.reply += ev.delta;
      if (!frame && cur.reply.includes("```openui")) frame = requestAnimationFrame(streaming);
    } else if (ev.type === "assistant") {
      cur.reply += `${ev.text}\n`;
      cur.replyAt = ev.at || 0;
    } else if (ev.type === "tool_start" || ev.type === "tool" || ev.type === "interrupt") flush(false);
    else if (ev.type === "turn_end") flush(ev.status === "replied" || ev.status === "done");
    else if (ev.type === "user" && !ev.queued) flush(false);
    else if (ev.type === "hello" || ev.type === "idle") draw();   // presses follow whether the model works
  }
  function flush(complete) {
    const patch = patchOf(cur.reply), at = cur.replyAt;
    cur.reply = "";
    cur.replyAt = 0;
    cur.shown = null;
    if (patch.trim()) merged({ patch, complete, at, live: !view.replaying });
    draw();
  }
  function streaming() {
    frame = 0;
    if (!loaded() || !on()) return;
    const next = preview(cur.canvas, patchOf(cur.reply));
    if (next === (cur.shown ?? cur.canvas.program)) return;
    cur.shown = next;
    reveal(true);
  }

  // ---- live data: what a Query may read, and the strip of work in progress ------------------------------------------
  const STATES = { replied: "done", done: "done", "": "done", interrupted: "stopped" };
  const stateOf = (r) => (r.busy ? "running" : STATES[r.status] || "failed");
  const unread = (r) => !r.busy && r.id in seen && r.updated > seen[r.id] + 1;
  const untitled = () => tr("(no title)", "（无标题）");
  const SOURCES = {
    "sessions.status": (all) => ({
      running: all.filter((r) => r.busy).length, unread: all.filter(unread).length,
      sessions: all.slice(0, 30).map((r) => ({ title: r.title || untitled(), project: r.project, status: stateOf(r) })),
    }),
    "projects.list": (all) => ({
      projects: [...new Set(all.map((r) => r.project))].map((name) => ({ name,
        running: all.filter((r) => r.project === name && r.busy).length,
        unread: all.filter((r) => r.project === name && unread(r)).length })),
    }),
    "usage.status": (all) => {
      const cost = all.reduce((sum, r) => sum + num(r.cost), 0);
      const used = all.reduce((sum, r) => sum + num(r.input) + num(r.output), 0);
      return { spent: `$${cost.toFixed(2)}`, tokens: tokens(used), spentUsd: cost, conversations: all.length };
    },
  };
  function readQuery(tool, _args, defaults, seconds) {
    if (!Object.hasOwn(SOURCES, tool)) return defaults;
    if (seconds > 0) every = Math.min(every, Math.min(REFRESH_CEILING, Math.max(REFRESH_FLOOR, seconds)));
    return rows ? SOURCES[tool](rows) : defaults;
  }
  // Only while the panel is open and the window is looked at; closed, nothing is read.
  async function refresh() {
    clearTimeout(timer);
    timer = 0;
    if (view.drawer !== "canvas" || document.hidden) return;
    try {
      rows = (await api("/api/workbench/tasks")).items.sort((a, b) => b.updated - a.updated);
    } catch { /* the strip keeps what it had; the next read may work */ }
    if (view.drawer !== "canvas") return;
    draw();
    clearTimeout(timer);
    timer = setTimeout(refresh, every * 1000);
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden && !timer) refresh(); });

  // ---- drawing ----------------------------------------------------------------------------------------------------
  // key: what the control is, so the same one has the focus again after a redraw
  const button = (cls, label, act, key = "") => {
    const b = el("button", cls, label);
    b.type = "button";
    if (key) b.dataset.key = key;
    b.addEventListener("click", act);
    return b;
  };
  const labelled = (b, title) => { b.title = title; b.setAttribute("aria-label", title); return b; };
  const svg = (tag, attrs) => {
    const made = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) made.setAttribute(k, v);
    return made;
  };
  const flat = (v) => list(v).flat(Infinity).filter((x) => x != null);
  const kids = (v, c) => flat(v)
    .map((child) => (isElement(child) ? node(child, c) : el("span", "", text(child))));
  const box = (tag, cls, ...children) => { const b = el(tag, cls); b.append(...children); return b; };
  const titled = (tag, cls, heading, title, children, c) =>
    box(tag, cls, el(heading, "", title), box("div", "cv-stack", ...kids(children, c)));
  const hue = (name) => [...name].reduce((h, ch) => (h * 31 + ch.codePointAt(0)) % 360, 7);
  const WORDS = { queued: ["Queued", "排队中"], running: ["Running", "运行中"],
    waiting: ["Needs you", "等待你"], done: ["Done", "已完成"], failed: ["Failed", "失败"],
    stopped: ["Stopped", "已停止"] };
  const word = (status) => tr(...WORDS[status]);
  function fleet(name, sub, status) {
    const card = box("article", "cv-fleet", el("span", "cv-name", name));
    if (sub) card.append(el("span", "cv-sub", sub));
    card.append(box("span", `cv-status ${status}`, el("i"), word(status)));
    return card;
  }

  const DRAW = {
    Grid: (p, c) => box("div", "cv-grid", ...kids(p.children, c)),
    Section: (p, c) => titled("section", "cv-section", "h2", p.title, p.children, c),
    Card: (p, c) => titled("article", "cv-card", "h3", p.title, p.children, c),
    Stack: (p, c) => box("div", `cv-stack${p.direction === "row" ? " row" : ""}`, ...kids(p.children, c)),
    Text: (p) => el("p", "cv-text", text(p.text)),
    Stat: (p) => {
      const stat = box("div", `cv-stat tone-${p.tone || "neutral"}`, el("span", "cv-label", p.label),
        el("span", "cv-value", text(p.value)));
      if (p.hint) stat.append(el("span", "cv-hint", p.hint));
      return stat;
    },
    Progress: (p) => {
      const fill = el("i"), track = box("div", "cv-track", fill);
      fill.style.width = `${p.total > 0 ? Math.min(100, Math.max(0, p.done / p.total * 100)) : 0}%`;
      track.setAttribute("role", "progressbar");
      track.setAttribute("aria-label", p.label);
      for (const [k, v] of [["min", 0], ["max", p.total], ["now", p.done]]) track.setAttribute(`aria-value${k}`, v);
      return box("div", "cv-progress", box("div", "cv-row", el("span", "cv-label", p.label),
        el("span", "cv-count", tr(`${p.done} of ${p.total}`, `${p.done} / ${p.total}`))), track);
    },
    Sparkline: (p) => {
      const v = p.values, low = Math.min(...v), span = Math.max(...v) - low || 1;
      const chart = svg("svg", { viewBox: "0 0 100 24", preserveAspectRatio: "none", class: "cv-spark", role: "img",
        "aria-label": p.label });
      if (v.length) {
        chart.append(svg("polyline", { fill: "none", "vector-effect": "non-scaling-stroke", points: v.map((y, i) =>
          `${v.length > 1 ? i / (v.length - 1) * 100 : 50},${22 - (y - low) / span * 20}`).join(" ") }));
      }
      return box("div", "cv-sparkline", el("span", "cv-label", p.label), chart);
    },
    Chart: (p) => {
      const top = Math.max(...p.values, 0) || 1, bars = el("div", "cv-bars");
      p.values.forEach((value, i) => {
        const fill = el("i");
        fill.style.height = `${Math.max(0, value) / top * 100}%`;
        const slot = box("div", "cv-bar-slot", fill, el("span", "", p.labels[i] ?? ""));
        slot.title = `${p.labels[i] ?? ""}: ${value}`;
        bars.append(slot);
      });
      return box("div", "cv-chart", el("span", "cv-label", p.title), bars);
    },
    Table: (p) => {
      const cells = (tag, values) => box("tr", "", ...values.map((v) => el(tag, "", text(v))));
      const head = cells("th", p.columns);
      for (const th of head.children) th.scope = "col";
      return box("div", "cv-scroll", box("table", "", box("thead", "", head),
        box("tbody", "", ...p.rows.map((r) => cells("td", r)))));
    },
    Timeline: (p) => box("ol", "cv-timeline", ...p.events.map((ev) =>
      box("li", `tone-${ev.tone || "neutral"}`, el("time", "", ev.when), el("span", "", ev.text)))),
    Callout: (p) => el("p", `cv-callout tone-${p.tone}`, p.text),
    Markdown: (p) => {
      // The page's own renderer, which escapes what it is given. Through a template, whose images never load.
      const md = el("div", "cv-md"), inert = document.createElement("template");
      inert.innerHTML = markdown(p.text);
      inert.content.querySelectorAll("img, .md-img, .code-tools").forEach((n) => n.remove());
      md.append(inert.content);
      // a link must not take the app away: it opens outside, if it is a web address
      md.addEventListener("click", (e) => {
        const a = e.target.closest("a");
        if (!a) return;
        e.preventDefault();
        e.stopPropagation();
        const u = safeUrl(a.getAttribute("href"));
        if (u) window.open(u.href, "_blank", "noopener");
      });
      return md;
    },
    Code: (p) => {
      const code = box("div", "cv-code", el("pre", "", p.code));
      if (p.label) code.prepend(el("span", "cv-label", p.label));
      return code;
    },
    // ponytail: one changed region, between the lines the two texts share at the start and the end. Two edits far
    // apart show what lies between them as changed too; a line diff if that matters.
    Diff: (p) => {
      const a = p.before.split("\n"), b = p.after.split("\n"), most = Math.min(a.length, b.length);
      let head = 0, tail = 0;
      while (head < most && a[head] === b[head]) head++;
      while (tail < most - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
      const pre = el("pre");
      for (const line of a.slice(head, a.length - tail)) pre.append(el("del", "", `- ${line}\n`));
      for (const line of b.slice(head, b.length - tail)) pre.append(el("ins", "", `+ ${line}\n`));
      return box("div", "cv-code cv-diff", el("span", "cv-label", p.path), pre);
    },
    ProjectTile: (p) => {
      const dot = el("i", "cv-dot");
      dot.style.background = `hsl(${hue(p.name)} 62% 62%)`;
      // nothing to report is no line at all
      const counts = [p.running ? tr(`${p.running} running`, `${p.running} 个运行中`) : "",
        p.unread ? tr(`${p.unread} unread`, `${p.unread} 个未读`) : ""].filter(Boolean).join(", ");
      const tile = box("div", "cv-tile", dot, el("span", "cv-name", p.name));
      if (counts) tile.append(el("span", "cv-sub", counts));
      return tile;
    },
    SessionCard: (p) => fleet(p.title, p.project, p.status),
    JobCard: (p) => fleet(p.title, p.detail, p.status),
    Button: (p, c) => pressable(button(`btn cv-press ${{ primary: "ink", danger: "danger" }[p.variant] || ""}`,
      p.label, () => c.press(p.action, p.label)), p.action, p.label),
    Choices: (p, c) => box("div", "cv-choices", ...kids(p.buttons, c)),
    Field: (p, c) => {
      const kind = p.kind || "text", set = (v) => { if (c.form) c.form[p.name] = v; };
      let input;
      if (kind === "choice") {
        input = el("select");
        const none = el("option");
        none.value = "";
        none.hidden = true;
        input.append(none, ...list(p.options).map((o) => el("option", "", o)));
        input.addEventListener("change", () => set(input.value));
      } else {
        input = el("input");
        input.type = { check: "checkbox", number: "number" }[kind] || "text";
        if (p.placeholder && kind !== "check") input.placeholder = p.placeholder;
        input.addEventListener("input", () => set(kind === "check" ? input.checked
          : kind === "number" ? input.valueAsNumber : input.value));
      }
      input.classList.add("cv-input");
      return box("label", `cv-field${kind === "check" ? " check" : ""}`, el("span", "", p.label), input);
    },
    Form: (p, c) => {
      const values = {}, form = box("form", "cv-form", el("span", "cv-title", p.title),
        ...kids(p.fields, { ...c, form: values }));
      const submit = pressable(el("button", "btn ink cv-press", p.submitLabel), p.action, p.submitLabel);
      submit.type = "submit";
      form.append(submit);
      form.addEventListener("submit", (e) => { e.preventDefault(); c.press(p.action, p.submitLabel, values); });
      return form;
    },
  };
  // The page says where a press goes and what it sends: a label is the model's word for it.
  function pressable(b, action, label) {
    const dest = destination(action);
    if (dest.host) b.append(el("small", "", dest.host));
    if (dest.bad) b.dataset.bad = "1";
    b.title = dest.bad ? tr("Not a web address, so it does not open", "不是网页地址，无法打开")
      : dest.host ? tr(`Opens ${dest.host} in your browser`, `在浏览器中打开 ${dest.host}`)
        : effects(action, label).map((e) => e.say || "").filter(Boolean).join("\n");
    return b;
  }
  function node(element, c) {
    const made = DRAW[element.name](element.props, c);
    if (element.sid) made.dataset.sid = element.sid;
    return made;
  }

  let pressing = false;                                 // a double click is one press, not two messages
  async function press(action, label, values) {
    if (busy() || pressing || cur.viewing !== null) return;
    pressing = true;
    try {
      for (const e of effects(action, label, values)) {
        if ("refresh" in e) refresh();
        else if (e.open) window.open(e.open, "_blank", "noopener");
        else if (e.refused) toast(e.refused);
        else await say(e.say);
      }
    } finally { pressing = false; }
  }
  // As the composer sends, without touching what the person is writing in it.
  const say = guard(async (message) => {
    const sent = view.session, state = view.state;
    await api(at("message"), { mode: "steer", text: message, images: [] });
    if (view.session !== sent) return;
    view.turnStart = Date.now();
    if (view.state === state) setState({ ...view.state, busy: true, stopping: false });
    loadOverview().catch(() => {});
  });

  // Everything running anywhere, as small checkboxes. The page draws this from the service's own account of the
  // work, never from what a model wrote, so it stays true.
  function drawStrip() {
    const work = (rows || []).filter((r) => r.busy || unread(r)).slice(0, 10);
    strip.setAttribute("aria-label", tr("Work in progress", "进行中的工作"));
    strip.hidden = !work.length;
    strip.replaceChildren(...work.map((r) => {
      const state = stateOf(r), title = r.title || untitled();
      const check = labelled(button(`cv-check ${state}`, state === "done" ? "✓" : state === "running" ? "" : "×",
        () => { markSeen(r.id, r.updated); draw(); }, `check:${r.id}`),
      `${title}: ${word(state)}${r.busy ? "" : tr(". Press to dismiss", "。点击以忽略")}`);
      check.setAttribute("role", "checkbox");
      check.setAttribute("aria-checked", state === "running" ? "mixed" : String(state === "done"));
      check.disabled = r.busy;
      const name = button("cv-work", "", guard(() => openSession(r.id)), `work:${r.id}`);
      name.append(el("span", "", title), el("small", "", r.project));
      return box("li", "", check, name);
    }));
  }

  function draw() {
    if (view.drawer !== "canvas") return;
    const focused = host.contains(document.activeElement) ? document.activeElement.dataset.key : "";
    const c = loaded() ? cur.canvas : EMPTY, versions = c.history.length;
    if (busy() || (cur.viewing !== null && cur.viewing >= versions)) cur.viewing = null;   // new work: back to now
    const past = cur.viewing !== null, shown = past ? c.history[cur.viewing] : cur.shown ?? c.program;
    drawStrip();

    tools.replaceChildren();
    if (c.shelf.length) {
      const toggle = button("link", tr(`Shelf, ${c.shelf.length}`, `搁置 ${c.shelf.length}`),
        () => { cur.shelfOpen = !cur.shelfOpen; draw(); }, "shelf");
      toggle.setAttribute("aria-expanded", String(Boolean(cur.shelfOpen)));
      tools.append(toggle);
    }
    if (past) {
      tools.append(el("span", "cv-old", tr("An earlier canvas", "较早的画布")),
        button("link strong", tr("Keep this one", "保留这一版"), () => change(backTo(c, cur.viewing)), "keep"),
        button("link", tr("Back to now", "回到现在"), () => { cur.viewing = null; draw(); }, "now"));
    }
    // the slider itself stays in place while it is dragged; only what it shows is redrawn
    Object.assign(range, { type: "range", min: 0, max: versions, value: cur.viewing ?? versions, disabled: busy(),
      hidden: !versions });
    range.setAttribute("aria-label", tr("Earlier versions of the canvas", "画布的较早版本"));
    bar.hidden = !versions && !c.shelf.length;
    shelf.setAttribute("aria-label", tr("Cards on the shelf", "搁置的卡片"));
    shelf.hidden = !cur.shelfOpen || !c.shelf.length;
    shelf.replaceChildren(...c.shelf.map((item) => {
      const back = button("", item.title, () => change(restore(c, item.name)), `restore:${item.name}`);
      back.title = tr("Bring back", "放回画布");
      back.disabled = busy() || past;
      return box("li", "", back);
    }));
    // What went wrong with the last patch is the person's to see. Nothing is sent to the model unless they send it.
    const errors = past ? [] : c.errors;
    if (trouble.dataset.errors !== errors.join("\n")) {
      trouble.dataset.errors = errors.join("\n");
      trouble.replaceChildren(el("summary", "", tr(`${plural(errors.length, "problem")} with the last update`,
        `上次更新有 ${errors.length} 个问题`)), box("ul", "", ...errors.map((e) => el("li", "", e))),
      button("link", tr("Tell the model", "告诉模型"), () => say(`${PRESSED}these problems came up drawing your `
        + `last block:\n${errors.map((e) => `- ${e}`).join("\n")}`), "tell"));
    }
    trouble.hidden = !errors.length;
    if (errors.length) trouble.querySelector("button").disabled = busy();

    every = REFRESH_IDLE;
    let tops = [];
    if (shown.trim() && !tooLarge(shown)) {
      const found = evaluate(shown, readQuery), root = found.root;
      // too large to draw: what was on screen stays
      tops = found.over ? null : !root ? [] : root.name !== "Grid" ? [root]
        : flat(root.props.children).filter(isElement);
    }
    if (tops) {
      const ctx = { press }, next = new Map(), live = new Set(past ? [] : topLevel(c.program));
      const boxes = tops.map((child) => item(child, ctx, next, c, live));
      kept = next;
      // untouched when nothing moved, so a field being typed in keeps its focus
      if (boxes.length !== grid.children.length || boxes.some((b, i) => grid.children[i] !== b)) {
        grid.replaceChildren(...boxes);
      }
    }
    const off = busy() || past;
    for (const b of grid.querySelectorAll(".cv-press, .cv-input")) b.disabled = off || Boolean(b.dataset.bad);
    grid.hidden = !grid.children.length;
    blank.hidden = !grid.hidden;
    if (grid.hidden && blank.dataset.on !== String(on()) + zh()) {
      blank.dataset.on = String(on()) + zh();
      blank.replaceChildren(on()
        ? panelEmpty("canvas", tr("Nothing on the canvas yet", "画布上还没有内容"),
          tr("Ask for a status board, a comparison or a plan, and the model draws it here as cards you can press.",
            "让模型给出状态面板、对比或计划，它会在这里画成可以点击的卡片。"))
        : panelEmpty("canvas", tr("Canvas is off for this conversation", "此会话未开启画布"),
          tr("Turned on, the model can draw cards here: tables, charts, progress and buttons.",
            "开启后，模型可以在这里绘制卡片：表格、图表、进度和按钮。"),
          button("btn", tr("Open Settings", "打开设置"), () => openSettings("defaults"), "settings")));
    }
    if (focused && document.activeElement?.dataset.key !== focused) {
      host.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
    }
  }
  range.addEventListener("input", () => {
    const versions = loaded() ? cur.canvas.history.length : 0;
    cur.viewing = Number(range.value) >= versions ? null : Number(range.value);
    draw();
  });
  // One top-level card with the controls the page owns, which a program cannot hide or restyle: pin and put away.
  // A card whose data did not change keeps its nodes, and with them what the person typed into it.
  function item(child, ctx, next, c, live) {
    const name = child.sid || "", key = JSON.stringify(child), old = name && kept.get(name);
    const wrap = old && old.key === key ? old.wrap : box("div", "", node(child, ctx));
    if (name) next.set(name, { key, wrap });
    const span = { md: " span-md", lg: " span-lg" }[child.props.size] || (child.name === "Section" ? " span-lg" : "");
    wrap.className = `cv-item${span}${cur.fresh.has(name) && live.has(name) ? " fresh" : ""}`;
    wrap.querySelector(":scope > .cv-host")?.remove();
    if (live.has(name) && !busy()) {
      const pinned = c.pins.includes(name);
      const pin = labelled(button(pinned ? "on" : "", "", () => change(setPinned(c, name, !pinned)), `pin:${name}`),
        pinned ? tr("Pinned: the model cannot remove this card. Press to unpin.",
          "已固定：模型无法移除此卡片。点击取消固定。")
          : tr("Pin, so the model cannot remove this card", "固定，使模型无法移除此卡片"));
      pin.append(icon("pin"));
      pin.setAttribute("aria-pressed", String(pinned));
      const away = labelled(button("", "", () => change(shelve(c, name)), `away:${name}`),
        tr("Put on the shelf", "搁置"));
      away.append(icon("close"));
      wrap.append(box("div", `cv-host${pinned ? " pinned" : ""}`, pin, away));
    }
    return wrap;
  }

  function open() {
    if (view.session && cur.sid !== view.session) start(view.session);
    openDrawer("canvas", tr("Canvas", "画布"), [], [host]);
    draw();
    refresh();
  }
  // In a reply the patch is one line that opens the canvas, not a block of code; Copy still has the reply as written.
  const chip = () => `<button type="button" class="chip canvas-chip" data-canvas>${
    tr("Canvas updated", "画布已更新")}</button>`;
  $("log").addEventListener("click", (e) => { if (e.target.closest("[data-canvas]")) open(); });

  window.freehandCanvas = { core, start, event, open, on, shows, chip };
})();
