"""The canvas in a real browser: a reply's patch is drawn in the side panel, without a model call."""
from __future__ import annotations

import json

import browser_ui as ui
import test_web_e2e as e2e
import test_web_timeline as timeline
from fakes import FakeResponses, call, say
from freehand import session

page = timeline.page
chrome_page = e2e.chrome_page

BOARD = """Here is where things stand.

```openui-lang
root = Grid([build, steps, pick])
build = Card("Build", [Stat("Tests", 128, "all passing", "good"), Progress("Files", 3, 10)])
steps = Timeline([{when: "09:10", text: "Cloned", tone: "good"}, {when: "09:14", text: "Two warnings", tone: "warn"}])
pick = Card("Next", [Choices([Button("Run the tests"), Button("Docs", @OpenUrl("https://example.com/docs"))])])
```
"""
FRAME = "new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))"
# messages a press would send are kept here instead of starting a turn
CATCH = ("window.sent = []; window.realApi = api; api = async (path, body) => { "
         "if (path.endsWith('/message')) { sent.push(body); return {result: 'started'}; } "
         "return realApi(path, body); }; true")


def opened(page, tmp_path, canvas=True):
    """A real session, with Canvas on, and its page."""
    session.set_trust(tmp_path, True)
    if canvas:
        session.save_setting("canvas", True)
    page.eval("api('/api/sessions', {}).then(made => openSession(made.id)).then(() => true)")
    page.wait_for("Boolean(view.session && view.state)")
    return page.eval("view.session")


def show(page, **event):
    page.eval(f"show({json.dumps(event)}); true")


def end(page, status="done"):
    page.eval(f"show({{type: 'turn_end', status: {json.dumps(status)}, state: {{...view.state, busy: false}}}}); true")


def reply(page, text, status="done"):
    """A reply as the stream delivers it: text in pieces, then the end of the turn."""
    half = len(text) // 2
    show(page, type="text", delta=text[:half])
    show(page, type="text", delta=text[half:])
    end(page, status)


def saved(page, expr):
    """Something about the canvas the service keeps for the open session, e.g. 'history.length'."""
    return page.eval(f"api(at('canvas')).then(r => r.canvas.{expr})")


def top(page):
    return page.eval("api(at('canvas')).then(r => freehandCanvas.core.topLevel(r.canvas.program))")


def cards(page):
    return page.eval("[...document.querySelectorAll('#drawer .cv-item')].map(n => n.firstChild.dataset.sid)")


def texts(page, selector):
    return page.eval(f"[...document.querySelectorAll({json.dumps(selector)})].map(n => n.textContent)")


def test_a_reply_draws_cards_and_a_press_is_the_next_message(page, tmp_path):
    sid = opened(page, tmp_path)
    assert page.eval("view.state.canvas") is True
    reply(page, BOARD)
    page.wait_for("document.querySelectorAll('#drawer .cv-item').length === 3")
    assert cards(page) == ["build", "steps", "pick"]
    assert page.eval("view.drawer") == "canvas"                     # the panel opened beside the conversation
    assert page.eval("document.querySelector('.drawer-tabs .on').dataset.panel") == "canvas"
    # in the reply the patch is one line, not a block of code; Copy keeps the reply as written
    assert page.eval("document.querySelectorAll('#log .say .code').length") == 0
    assert texts(page, "#log .say .canvas-chip") == ["Canvas updated"]
    assert "openui-lang" in page.eval("document.querySelector('#log .say').dataset.raw")
    assert texts(page, "#drawer .cv-value") == ["128"]
    # the page says where a link goes; a label is the model's word
    assert texts(page, "#drawer .cv-press small") == ["example.com"]
    page.eval(CATCH)
    ui.click(page, "#drawer .cv-press")
    page.wait_for("sent.length === 1")
    assert page.eval("sent[0]") == {"mode": "steer", "text": "From the canvas: Run the tests", "images": []}
    page.eval("api = realApi; true")
    ui.review_screenshots(page, "canvas-board")
    kept = json.loads((session.sessions_dir() / sid / ".state" / "canvas.json").read_text())
    assert kept["program"].startswith("root = Grid([build, steps, pick])") and kept["at"] > 0


def test_a_streaming_patch_keeps_the_cards_that_work_and_their_nodes(page, tmp_path):
    opened(page, tmp_path)
    reply(page, BOARD)
    page.wait_for("document.querySelectorAll('#drawer .cv-item').length === 3")
    page.eval("window.buildNode = document.querySelector('#drawer [data-sid=build]'); "
              "window.stepsNode = document.querySelector('#drawer [data-sid=steps]'); true")
    # a turn begins as it does for a person: the page is busy, then their message arrives
    page.eval("setState({...view.state, busy: true}); true")
    show(page, type="user", n=0, text="update it")
    # half a statement: nothing it names is replaced, and the cards stay
    show(page, type="text", delta='Updating.\n\n```openui-lang\nbuild = Card("Build", [Stat("Te')
    page.eval(FRAME)
    assert cards(page) == ["build", "steps", "pick"]
    assert page.eval("document.querySelector('#drawer [data-sid=build]') === buildNode")
    # presses wait while the model works, and the page's own controls are away
    assert page.eval("[...document.querySelectorAll('#drawer .cv-press')].every(b => b.disabled)")
    assert page.eval("document.querySelector('#drawer .cv-host')") is None
    # the statement ends: that card is drawn again, the others are the nodes they were
    show(page, type="text", delta='sts", 131)])\nextra = Callout("warn", "One flaky test")\n')
    page.wait_for("document.querySelector('#drawer [data-sid=build] .cv-value').textContent === '131'")
    assert page.eval("document.querySelector('#drawer [data-sid=steps]') === stepsNode")
    assert cards(page) == ["build", "steps", "pick", "extra"]      # a new card left out of root is still shown
    assert top(page) == ["build", "steps", "pick"]                  # nothing is saved until the reply ends
    show(page, type="text", delta="```\n")
    end(page)
    page.wait_for("api(at('canvas')).then(r => r.canvas.history.length === 1)")
    assert page.eval("[...document.querySelectorAll('#drawer .cv-item.fresh')].map(n => n.firstChild.dataset.sid)") \
        == ["build", "extra"]


def test_pin_shelf_and_earlier_versions_are_the_persons(page, tmp_path):
    opened(page, tmp_path)
    reply(page, BOARD)
    page.wait_for("document.querySelectorAll('#drawer .cv-item').length === 3")
    ui.click(page, "#drawer [data-key='pin:build']")
    page.wait_for("document.querySelector('#drawer .cv-host button').getAttribute('aria-pressed') === 'true'")
    assert page.eval("document.activeElement.dataset.key") == "pin:build"      # the focus survives the redraw
    reply(page, "Removed.\n\n```openui-lang\nroot = Grid([steps])\nbuild = null\n```\n")
    page.wait_for("document.querySelectorAll('#drawer .cv-item').length === 2")
    assert cards(page) == ["steps", "build"]                        # pinned: the model cannot remove it
    assert texts(page, "#drawer .cv-tools .link") == ["Shelf, 1"]
    ui.click(page, "#drawer [data-key='away:steps']")               # the person can put any card away
    page.wait_for("document.querySelector('#drawer .cv-tools .link').textContent === 'Shelf, 2'")
    ui.click(page, "#drawer [data-key='shelf']")
    assert texts(page, "#drawer .cv-shelf button") == ["09:10", "Next"]
    ui.click(page, "#drawer [data-key='restore:pick']")
    page.wait_for("document.querySelectorAll('#drawer .cv-item').length === 2")
    assert cards(page) == ["build", "pick"]
    # an earlier version is for looking at: its presses are off until it is kept
    assert page.eval("Number(document.querySelector('#drawer .cv-bar input').max)") == 3
    page.eval("const r = document.querySelector('#drawer .cv-bar input'); r.value = 0; "
              "r.dispatchEvent(new Event('input', {bubbles: true})); true")
    page.wait_for("document.querySelector('#drawer .cv-old') !== null")
    assert cards(page) == ["build", "steps", "pick"]
    assert page.eval("[...document.querySelectorAll('#drawer .cv-press')].every(b => b.disabled)")
    assert page.eval("document.querySelector('#drawer .cv-host')") is None
    ui.click(page, "#drawer [data-key='keep']")
    page.wait_for("document.querySelector('#drawer .cv-old') === null "
                  "&& document.querySelectorAll('#drawer .cv-item').length === 3")
    assert page.eval("[...document.querySelectorAll('#drawer .cv-press')].some(b => !b.disabled)")
    page.wait_for("api(at('canvas')).then(r => r.canvas.history.length === 4)")
    ui.review_screenshots(page, "canvas-shelf")


def test_a_reload_restores_the_canvas_and_merges_only_what_it_missed(page, tmp_path):
    sid = opened(page, tmp_path)
    reply(page, BOARD)
    page.wait_for("api(at('canvas')).then(r => r.canvas.at > 0)")
    stamp = saved(page, "at")
    page.eval("closeDrawer(); clearSession(); true")
    # read back: the first reply was merged before, the second ended while no page was open
    late = 'Later.\n\n```openui-lang\nnote = Callout("good", "Deployed")\n```\n'
    history = [{"type": "user", "n": 0, "at": stamp - 20, "text": "status?"},
               {"type": "assistant", "at": stamp - 10, "text": BOARD},
               {"type": "turn_end", "at": stamp - 9, "status": "done"},
               {"type": "user", "n": 1, "at": stamp + 20, "text": "deploy"},
               {"type": "assistant", "at": stamp + 30, "text": late},
               {"type": "turn_end", "at": stamp + 31, "status": "done"}]
    page.eval(f"view.session = {json.dumps(sid)}; freehandCanvas.start(view.session, {{canvas: true}}); "
              f"drawHistory({json.dumps(history)}); true")
    # replies read back are chips too, before the page has the session's state
    assert page.eval("document.querySelectorAll('#log .canvas-chip').length") == 2
    page.wait_for("api(at('canvas')).then(r => r.canvas.history.length === 1)")
    assert top(page) == ["build", "steps", "pick", "note"]
    assert page.eval("view.drawer") is None                          # read back, the panel stays as it was
    page.eval("api(`/api/sessions/${view.session}`).then(r => { setState(r.state); freehandCanvas.open(); })")
    page.wait_for("document.querySelectorAll('#drawer .cv-item').length === 4")


def test_off_by_default_a_block_is_code_and_settings_turns_it_on(page, tmp_path):
    opened(page, tmp_path, canvas=False)
    assert page.eval("view.state.canvas") is False
    reply(page, BOARD)
    page.wait_for("document.querySelectorAll('#log .say .code').length === 1")
    assert page.eval("document.querySelector('#log .canvas-chip')") is None
    assert page.eval("view.drawer") is None
    assert page.eval("api(at('canvas')).then(r => r.canvas)") == {"at": 0}
    page.eval("freehandPanels.openPanel('files'); true")
    page.wait_for("document.querySelectorAll('.drawer-tabs button').length > 0")
    assert "canvas" not in page.eval("[...document.querySelectorAll('.drawer-tabs button')].map(b => b.dataset.panel)")
    page.eval("closeDrawer(); void openSettings('defaults')")
    page.wait_for("Boolean(document.querySelector('#dialog .canvas-setting .switch'))")
    assert "Off by default" in page.eval("document.querySelector('.canvas-setting').textContent")
    ui.click(page, "#dialog .canvas-setting .switch")
    page.wait_for("Boolean(document.querySelector('dialog.stacked[open]'))")
    assert "1,300 tokens" in page.eval("document.querySelector('dialog.stacked').textContent")
    ui.click(page, "dialog.stacked .btn.ink")
    page.wait_for("view.state.canvas === true")
    assert session.read_settings()["canvas"] is True
    ui.review_screenshots(page, "canvas-setting")
    page.eval("document.querySelector('#dialog').close(); freehandPanels.openPanel('canvas'); true")
    page.wait_for("document.querySelector('.drawer-tabs .on')?.dataset.panel === 'canvas'")
    assert "Nothing on the canvas yet" in page.eval("document.querySelector('#drawer .panel-empty').textContent")


# a statement may run over lines inside its brackets
EVERYTHING = r"""```openui-lang
root = Grid([facts, more, work, ask])
facts = Card("Facts", [Text("A line"), Stat("Cost", "$1.20", "today", "warn"), Progress("Done", 2, 5), spark, bars],
  "lg")
spark = Sparkline("Trend", [1, 4, 2, 8])
bars = Chart("By day", ["Mon", "Tue"], [3, 5])
more = Section("More", [
  Table(["File", "Lines"], [["a.py", 12], ["b.py", 7]]), Callout("bad", "Disk is full"), md, code, diff])
md = Markdown("**Bold** and [a link](https://example.com) ![pic](x.png)")
code = Code("print(1)", "stdout")
diff = Diff("a.py", "x = 1\ny = 2", "x = 1\ny = 3")
work = Stack([
  ProjectTile("web", 2, 1), SessionCard("web", "Fix auth", "running"), JobCard("Tests", "failed", "exit 1")], "row")
ask = Form("Rename", [
  Field("name", "New name", "text", null, "report"), Field("kind", "Kind", "choice", ["a", "b"]),
  Field("force", "Overwrite", "check"), Field("n", "Copies", "number")], "Rename it", @ToAssistant("Rename the file"))
```
"""


def test_every_component_draws_and_a_form_sends_what_was_typed(page, tmp_path):
    opened(page, tmp_path)
    reply(page, EVERYTHING)
    page.wait_for("document.querySelectorAll('#drawer .cv-item').length === 4")
    for selector in (".cv-text", ".cv-stat.tone-warn", ".cv-progress [role=progressbar]", ".cv-spark polyline",
                     ".cv-bar-slot", "table th", ".cv-callout.tone-bad", ".cv-md strong", ".cv-code pre",
                     ".cv-diff ins", ".cv-tile", ".cv-status.running", ".cv-status.failed", ".cv-form select",
                     ".cv-item.span-lg .cv-card", ".cv-section"):
        assert page.eval(f"document.querySelector('#drawer {selector}') !== null"), selector
    assert page.eval("document.querySelector('#drawer .cv-md img')") is None           # images are not shown
    assert [line.strip() for line in texts(page, "#drawer .cv-diff del, #drawer .cv-diff ins")] \
        == ["- y = 2", "+ y = 3"]
    assert saved(page, "errors") == []
    page.eval(CATCH)
    ui.click(page, "#drawer .cv-field input[type=text]")
    for letter in "notes":
        ui.key(page, letter)
    ui.click(page, "#drawer .cv-field input[type=checkbox]")
    ui.click(page, "#drawer .cv-form .cv-press")
    page.wait_for("sent.length === 1")
    assert page.eval("sent[0].text") == 'From the canvas: Rename the file\nContext: {"name":"notes","force":true}'
    page.eval("api = realApi; true")
    ui.review_screenshots(page, "canvas-components")
    page.set_viewport(390, 844)
    assert page.eval("document.querySelector('#drawer .canvas').scrollWidth "
                     "<= document.querySelector('#drawer .canvas').clientWidth")
    ui.review_screenshots(page, "canvas-components-mobile")


HOSTILE = """```openui-lang
root = Grid([a, b, c])
a = Card("<img src=x onerror=window.pwned=1>", [Text("<script>window.pwned=1</script>"),
  Markdown("<img src=x onerror=window.pwned=1> [x](javascript:window.pwned=1)")])
b = Choices([Button("Open", @OpenUrl("javascript:window.pwned=1")), Button("/undo"), Button("Ok", @Run(q))])
c = Table(["__proto__"], [["constructor"]])
q = Query("no.such.query", {}, {}, 1)
```
"""


def test_a_program_cannot_run_script_leave_the_app_or_act_unseen(page, tmp_path):
    opened(page, tmp_path)
    page.eval("window.opened = []; window.open = (url) => { opened.push(url); }; true")
    reply(page, HOSTILE)
    page.wait_for("document.querySelectorAll('#drawer .cv-item').length === 3")
    assert texts(page, "#drawer .cv-card h3")[0].startswith("<img")
    assert page.eval("document.querySelector('#drawer .cv-grid script, #drawer .cv-grid img')") is None
    page.eval("document.querySelector('#drawer .cv-md a')?.click(); true")
    assert page.eval("document.querySelector('#drawer .cv-press').disabled") is True   # not a web address
    assert "does not open" in page.eval("document.querySelector('#drawer .cv-press').title")
    # the tooltip is what a press would send, and a press is never a command of the page
    assert page.eval("document.querySelectorAll('#drawer .cv-press')[1].title") == "From the canvas: /undo"
    assert page.eval("window.pwned") is None and page.eval("opened") == []
    assert page.eval("location.pathname") == "/"


LIVE = """Live.

```openui-lang
root = Grid([n, list, spend])
n = Stat("Running", q.running)
list = Stack([@Each(q.sessions, "s", SessionCard(s.project, s.title, s.status))])
spend = Stat("Spent", u.spent, u.tokens)
q = Query("sessions.status", {}, {running: 0, sessions: []}, 5)
u = Query("usage.status", {}, {spent: "none yet", tokens: ""}, 60)
oops = Nope("x")
```
"""


def test_live_data_the_strip_and_problems_are_the_pages_own(page, tmp_path):
    sid = opened(page, tmp_path)
    rows = [{"id": "other", "title": "Fix auth", "project": "web", "busy": True, "updated": 5, "status": "running",
             "cost": 0.5, "input": 900, "output": 100},
            {"id": sid, "title": "This one", "project": "api", "busy": False, "updated": 9, "status": "done",
             "cost": 1.25, "input": 2000, "output": 500}]
    page.eval(f"window.realApi = api; window.reads = 0; api = async (path, body) => {{ "
              f"if (path === '/api/workbench/tasks') {{ reads++; return {{items: {json.dumps(rows)}}}; }} "
              f"return realApi(path, body); }}; true")
    reply(page, LIVE)
    page.wait_for("document.querySelector('#drawer [data-sid=n] .cv-value')?.textContent === '1'")
    assert texts(page, "#drawer .cv-fleet .cv-name") == ["This one", "Fix auth"]
    assert texts(page, "#drawer [data-sid=spend] span") == ["Spent", "$1.75", "3.5K"]
    # work in progress, as the service reports it: the running conversation, not a box a model could tick
    assert texts(page, "#drawer .cv-strip li") == ["Fix authweb"]
    assert page.eval("document.querySelector('#drawer .cv-check').getAttribute('aria-checked')") == "mixed"
    assert page.eval("reads") == 1
    # what went wrong is shown to the person; the model hears of it only if they send it
    assert texts(page, "#drawer .cv-problems summary") == ["1 problem with the last update"]
    page.eval("window.sent = []; api = async (path, body) => { if (path.endsWith('/message')) { "
              "sent.push(body.text); return {result: 'started'}; } return realApi(path, body); }; "
              "document.querySelector('#drawer .cv-problems').open = true")
    ui.click(page, "#drawer [data-key='tell']")
    page.wait_for("sent.length === 1")
    assert page.eval("sent[0]").startswith("From the canvas: these problems came up")
    assert "there is no component Nope" in page.eval("sent[0]")
    page.eval("api = realApi; closeDrawer(); true")
    assert page.eval("reads") == 1                                  # closed, nothing is read


def test_chinese_labels_and_a_narrow_window_does_not_cover_the_conversation(page, tmp_path):
    page.set_viewport(900, 800)
    page.eval("freehandLanguage('zh')")
    opened(page, tmp_path)
    reply(page, BOARD.replace("Files", "文件 Files"))
    page.wait_for("document.querySelector('#log .canvas-chip')?.textContent === '画布已更新'")
    assert page.eval("view.drawer") is None                          # narrow: the panel would cover the reply
    ui.click(page, "#log .canvas-chip")
    page.wait_for("document.querySelectorAll('#drawer .cv-item').length === 3")
    assert texts(page, ".drawer-tabs .on") == ["画布"]
    # what the model wrote is never translated, only the page's own words
    assert texts(page, "#drawer .cv-progress .cv-label") == ["文件 Files"]
    assert texts(page, "#drawer .cv-card h3")[0] == "Build"
    assert "固定" in page.eval("document.querySelector('#drawer .cv-host button').title")


def test_end_to_end_a_model_draws_a_press_starts_the_next_turn_and_a_reload_keeps_the_canvas(
        tmp_path, isolated_home, chrome_page):
    # the whole path with a scripted model: its stream, the service's events, the page, the saved canvas
    change = 'Ran them.\n\n```openui-lang\nbuild = Card("Build", [Stat("Tests", 131, "all passing", "good")])\n```\n'
    srv = FakeResponses([[say(BOARD)], [say("Running."), call("bash", 1, command="echo ran")], [say(change)]])
    session.save_setting("canvas", True)
    httpd = e2e._serve_page(tmp_path, srv, chrome_page)
    try:
        e2e._type(chrome_page, "where do things stand?")
        e2e._press(chrome_page, "Enter", 13)
        chrome_page.wait_for("document.querySelectorAll('#drawer .cv-item').length === 3 && !view.state.busy",
                             timeout=20)
        assert "## Canvas" in srv.requests[0]["instructions"]
        ui.click(chrome_page, "#drawer .cv-press")                  # "Run the tests"
        chrome_page.wait_for("document.querySelector('#drawer .cv-value')?.textContent === '131' && !view.state.busy",
                             timeout=20)
        asked = json.dumps(srv.requests[-1]["input"])
        assert "From the canvas: Run the tests" in asked
        assert texts(chrome_page, "#log .you")[-1].strip().startswith("From the canvas: Run the tests")
        chrome_page.wait_for("api(at('canvas')).then(r => r.canvas.history.length === 1)")
        before = saved(chrome_page, "at")
        chrome_page.eval("location.reload()")
        chrome_page.wait_for("typeof view !== 'undefined' && Boolean(view.session && view.state) "
                             "&& document.querySelectorAll('#log .canvas-chip').length === 2", timeout=20)
        ui.click(chrome_page, "#log .canvas-chip")
        chrome_page.wait_for("document.querySelectorAll('#drawer .cv-item').length === 3")
        assert texts(chrome_page, "#drawer .cv-value") == ["131"]
        assert saved(chrome_page, "at") == before                   # read back, nothing was merged twice
        assert saved(chrome_page, "history.length") == 1
        assert not chrome_page.exceptions
    finally:
        httpd.shutdown()
        httpd.server_close()
        srv.close()
