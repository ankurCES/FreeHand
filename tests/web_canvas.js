"use strict";
// The canvas rules of src/freehand/web/canvas.js, without a browser: node web_canvas.js <case> <canvas.js>.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const context = vm.createContext({ console, URL });
vm.runInContext(fs.readFileSync(process.argv[3], "utf8"), context);
const c = context.freehandCanvas.core;
// values made inside the vm have its prototypes; compare them as plain data
const plain = (v) => JSON.parse(JSON.stringify(v));
const lines = (...statements) => statements.join("\n") + "\n";
const BOARD = lines('root = Grid([a, b])', 'a = Card("A", [Text("one")])', 'b = Card("B", [Text("two")])');
const board = () => c.commit(c.EMPTY, BOARD);
const names = (canvas) => [...c.statements(canvas.program).keys()];
const drawn = (program, read) => plain(c.evaluate(program, read));

const cases = {
  // OpenUI's editing fixtures 001, 002 and 006: replace and add, delete and collect, no root no collection
  merge() {
    assert.equal(c.merge('root = Stack([a, b])\na = Text("A")\nb = Text("B")',
      'root = Stack([a, b, c])\na = Text("A2")\nc = Text("C")'),
    'root = Stack([a, b, c])\na = Text("A2")\nb = Text("B")\nc = Text("C")');
    assert.equal(c.merge('root = Stack([a, b, c])\n$x = 1\na = Text("A")\nb = Text("B")\nc = Text("C")',
      "root = Stack([a])\nb = null"), 'root = Stack([a])\n$x = 1\na = Text("A")');
    assert.equal(c.merge('page = Stack([a])\na = Text("A")\nx = Text("X")', 'x = Text("X2")'),
      'page = Stack([a])\na = Text("A")\nx = Text("X2")');
    assert.equal(c.patchOf("Words.\n\n```openui-lang\na = Text(\"```\")\n```\nmore\n```js\nx = 1\n```\n"),
      'a = Text("```")\n');
  },
  // a half-written statement never replaces the good one, and a newline inside a string or bracket ends nothing
  streaming() {
    const canvas = board();
    assert.equal(c.preview(canvas, 'a = Card("A2", [Te'), canvas.program);
    assert.equal(c.preview(canvas, 'root = Grid(['), canvas.program);
    assert.equal(c.preview(canvas, 'a = Card("A2", [\n  Text("x")'), canvas.program);
    assert.match(c.preview(canvas, 'a = Card("A2", [\n  Text("x")])\nb = Card("B'), /a = Card\("A2"/);
    assert.equal(c.finishedPrefix('a = Text("x\ny")\nb = Te'), 'a = Text("x\ny")\n');
    assert.deepEqual(plain(c.commit(canvas, 'a = Card("A2", [Text("x")])\nb = Card("B', false).errors), []);
    const cut = c.commit(canvas, 'a = Card("A2", [Text("x")])\nb = Card("B');
    assert.match(c.statements(cut.program).get("a"), /A2/);
    assert.match(c.statements(cut.program).get("b"), /"two"/);
    assert.ok(cut.errors.some((e) => e.includes("cut off")));
  },
  // what cannot be read is left out and said; the rest still draws
  drop_and_render() {
    const found = drawn(lines('root = Grid([x, gone, y])',
      'x = Card("T", [Nope("a"), Stat("no value"), Text("kept", 1, 2)])',
      'gone = Callout("loud", "wrong tone")', 'y = Card("Y", [Stat("n", 3, null, "bad"), Text(broken])'));
    assert.deepEqual(found.root.props.children.map((child) => child.sid), ["x"]);
    assert.deepEqual(found.root.props.children[0].props.children,
      [{ type: "element", name: "Text", props: { text: "kept" } }]);
    for (const part of ["no component Nope", "Stat needs value", "gone: Callout: tone is not Tone", "y: "]) {
      assert.ok(found.errors.some((e) => e.includes(part)), part);
    }
    assert.ok(drawn('root = Grid([a])\na = Text(b)').errors.includes("b is used but never defined"));
    const cycle = drawn('root = Grid([a])\na = Stack([a])').root.props.children;
    assert.deepEqual(cycle.map((child) => child.props.children), [[]]);             // a cycle draws nothing
    assert.equal(drawn('root = Card("T", [Stat("n", 1, "h", "good")])').root.props.children[0].props.tone, "good");
  },
  pins() {
    let canvas = c.setPinned(board(), "a", true);
    canvas = c.commit(canvas, lines("root = Grid([b])", "a = null"));
    assert.deepEqual(plain(c.topLevel(canvas.program)), ["b", "a"]);               // the model cannot remove it
    assert.match(c.statements(canvas.program).get("a"), /"one"/);
    canvas = c.commit(canvas, lines('a = Card("A", [Text("changed")])'));
    assert.match(c.statements(canvas.program).get("a"), /changed/);                // but it can change it
    const refused = c.commit(canvas, lines("root = Grid(cards)", "cards = [b]"));
    assert.equal(refused.program, canvas.program);
    assert.ok(refused.errors[0].includes("a is pinned"));
    canvas = c.shelve(canvas, "a");                                                 // put away: no longer pinned
    assert.deepEqual(plain(canvas.pins), []);
    assert.deepEqual(plain(c.topLevel(canvas.program)), ["b"]);
  },
  shelf_and_history() {
    let canvas = c.commit(board(), lines("root = Grid([b])"));
    assert.deepEqual(names(canvas), ["root", "b"]);
    assert.deepEqual(plain(canvas.shelf), [{ name: "a", title: "A", source: 'a = Card("A", [Text("one")])' }]);
    assert.equal(canvas.history.length, 1);
    canvas = c.restore(canvas, "a");
    assert.deepEqual(plain(c.topLevel(canvas.program)), ["b", "a"]);
    assert.deepEqual(plain(canvas.shelf), []);
    const back = c.backTo(canvas, 0);
    assert.deepEqual(plain(c.topLevel(back.program)), ["a", "b"]);
    assert.equal(back.history.length, 3);                                           // going back can be undone too
    assert.deepEqual([...c.changedCards(BOARD, c.commit(board(), 'a = Card("A", [Text("new")])\n').program)], ["a"]);
    for (let i = 0; i < 60; i++) canvas = c.commit(canvas, `b = Card("B", [Text("${i}")])\n`);
    assert.equal(canvas.history.length, 50);
    const saved = c.normalize({ program: 7, pins: ["a", 3], shelf: [{ name: "a" }], history: "x" });
    assert.deepEqual(plain(saved), { program: "", pins: ["a"], shelf: [], history: [], errors: [] });
  },
  // the mistakes models make: a new card left out of root, and a root built on a canvas that has since changed
  repairs() {
    let canvas = c.commit(board(), lines('extra = Card("Extra", [Text("three")])'));
    assert.deepEqual(plain(c.topLevel(canvas.program)), ["a", "b", "extra"]);
    assert.deepEqual(plain(c.topLevel(c.commit(c.EMPTY, 'only = Card("Only", [Text("x")])\n').program)), ["only"]);
    assert.equal(c.commit(board(), lines("root = Grid([a, ghost])")).program, board().program);
    canvas = c.commit(board(), lines("root = Grid([a, ghost])", 'a = Card("A", [Text("new")])'));
    assert.deepEqual(plain(c.topLevel(canvas.program)), ["a", "b"]);
    assert.ok(canvas.errors.some((e) => e.includes("ghost") && e.includes("kept")));
    canvas = c.commit(board(), lines("root = Grid([a, b])", 'loose = Text("unused")', "inner = Stack([loose])"));
    assert.deepEqual(names(canvas), ["root", "a", "b", "loose", "inner"]);
    assert.deepEqual(plain(c.topLevel(canvas.program)), ["a", "b", "inner"]);   // the outer one, which holds the other
    assert.equal(c.commit(board(), "# only a comment\n").program, board().program);
  },
  limits() {
    const canvas = board();
    const bomb = ["root = Grid([s0])", ...Array.from({ length: 14 }, (_, i) => `s${i} = Stack([s${i + 1}, s${i + 1}])`),
      's14 = Text("x")'].join("\n") + "\n";
    assert.ok(c.tooLarge(bomb));
    assert.equal(c.commit(canvas, bomb).program, canvas.program);
    assert.ok(c.commit(canvas, bomb).errors[0].includes("too many times"));
    const long = `a = Card("A", [Text("${"x".repeat(c.MAX_PROGRAM)}")])\n`;
    assert.equal(c.commit(canvas, long).program, canvas.program);
    assert.ok(c.commit(canvas, long).errors[0].includes("32000 characters"));
    const rootless = c.commit(canvas, "root = null\n");
    assert.equal(rootless.program, canvas.program);
    assert.ok(rootless.errors[0].includes("no root"));
    const wide = `root = Grid([${Array.from({ length: 12000 }, () => 'Text("x")').join(", ")}])\n`;
    assert.equal(drawn(wide).over, true);                                           // refused rather than drawn slowly
  },
  // a press is the person's next message, so the page decides what one may do, not the program
  actions() {
    const action = (source) => drawn(`root = Grid([b])\nb = ${source}`).root.props.children[0].props.action;
    assert.deepEqual(plain(c.effects(undefined, "Run the tests")), [{ say: "From the canvas: Run the tests" }]);
    assert.deepEqual(plain(c.effects(action('Button("Go", @ToAssistant("Fix it", {file: "a.py"}))'), "Go")),
      [{ say: 'From the canvas: Fix it\nContext: {"file":"a.py"}' }]);
    assert.deepEqual(plain(c.effects(action('Button("Go", @ToAssistant("Send"))'), "Go", { name: "x", ok: true })),
      [{ say: 'From the canvas: Send\nContext: {"name":"x","ok":true}' }]);
    const big = c.effects(action(`Button("Go", @ToAssistant("m", {blob: "${"y".repeat(5000)}"}))`), "Go")[0].say;
    assert.ok(big.length < 2100 && big.endsWith("…"));
    for (const url of ["javascript:alert(1)", "file:///etc/passwd", "https://user:pw@example.com/", "example.com"]) {
      const bad = action(`Button("Open", @OpenUrl("${url}"))`);
      assert.ok(c.effects(bad, "Open")[0].refused, url);
      assert.deepEqual(plain(c.destination(bad)), { host: null, bad: true });
    }
    const web = action('Button("Docs", Action([@OpenUrl("https://example.com/a b"), @ToAssistant("Opened")]))');
    assert.deepEqual(plain(c.effects(web, "Docs")), [{ open: "https://example.com/a%20b" },
      { say: "From the canvas: Opened" }]);
    assert.deepEqual(plain(c.destination(web)), { host: "example.com", bad: false });
    for (const source of ['Button("X", @Set($x, 1))', 'Button("X", @Reset(q))']) {
      assert.deepEqual(plain(c.effects(action(source), "X")), [{ refused: "The canvas cannot do that." }]);
    }
  },
  queries() {
    const program = lines("root = Grid([n, list])", 'n = Stat("Running", q.running)',
      'list = Stack([@Each(q.sessions, "s", SessionCard(s.project, s.title, s.status))])',
      'q = Query("sessions.status", {}, {running: 0, sessions: []}, 2)');
    assert.equal(drawn(program).root.props.children[0].props.value, 0);            // its defaults until it is read
    const asked = [];
    const live = drawn(program, (tool, args, defaults, seconds) => {
      asked.push([tool, seconds]);
      return { running: 2, sessions: [{ project: "web", title: "Fix auth", status: "running" },
        { project: "api", title: "Docs", status: "sleeping" }] };
    });
    assert.deepEqual(asked, [["sessions.status", 2]]);                              // read once, however often used
    assert.equal(live.root.props.children[0].props.value, 2);
    assert.deepEqual(live.root.props.children[1].props.children.map((card) => card.props.title), ["Fix auth"]);
    assert.ok(live.errors.some((e) => e.includes("status is not Status")));
    const inline = drawn('root = Grid([a])\na = Card("T", [Stat("n", Query("usage.status", {}, {}, 5))])');
    assert.ok(inline.errors.some((e) => e.includes("Query must be a statement of its own")));
    assert.ok(drawn('root = Grid([a])\na = Mutation("x")').errors.some((e) => e.includes("Mutation")));
    assert.equal(drawn('root = Grid([a])\na = Stat("n", q.missing.deeper, "h")\nq = Query("x", {}, {}, 5)')
      .root.props.children.length, 0);
  },
};

cases[process.argv[2]]();
console.log("ok");
