"""The canvas: off by default, taught to the model only where the person turned it on, and kept with its session."""
from __future__ import annotations

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

import test_server as api
from freehand import server, session
from freehand.runtime import canvas
from freehand.runtime.agent import DEFAULT_CONFIG, Agent

client = api.client
PAGE = Path(server.__file__).parent / "web" / "canvas.js"


def create(client, tmp_path):
    session.set_trust(tmp_path, True)
    status, made = client.request("/api/sessions", {})
    assert status == 200
    return made["id"], client.hub.controller(made["id"])


def test_the_prompt_and_the_page_have_the_same_signatures():
    # what the model is told a component takes is, word for word, what the page checks a drawing against
    page = re.search(r"const SIGNATURES = `\n(.*?)\n`\.trim\(\);", PAGE.read_text(encoding="utf-8"), re.S).group(1)
    assert page == canvas.SIGNATURES
    assert canvas.SIGNATURES in canvas.PROMPT
    assert all(len(line) <= 120 for line in canvas.PROMPT.splitlines())


def test_off_by_default_everywhere(client, tmp_path):
    assert "canvas" not in DEFAULT_CONFIG                    # benchmark and headless runs: nothing new to read
    assert client.request("/api/settings")[1]["values"]["canvas"] is None
    _, c = create(client, tmp_path)
    assert c.state()["canvas"] is False and "## Canvas" not in c.agent.prompt
    for interactive in (False, True):
        d = session.create(tmp_path, interactive=interactive)
        assert "canvas" not in json.loads((d / "config.json").read_text())
        assert "## Canvas" not in Agent(d).prompt


def test_new_web_sessions_inherit_the_choice_and_terminal_sessions_never_do(client, tmp_path):
    for value in (True, False, None):
        status, saved = client.request("/api/settings", {"key": "canvas", "value": value})
        assert status == 200 and saved["values"]["canvas"] is value
        _, c = create(client, tmp_path)
        assert c.state()["canvas"] is (value is True)
        assert (canvas.PROMPT in c.agent.prompt) is (value is True)
    session.save_setting("canvas", True)
    d = session.create(tmp_path, interactive=True)           # the terminal cannot draw one
    assert "canvas" not in json.loads((d / "config.json").read_text())
    assert canvas.PROMPT not in Agent(d).prompt


@pytest.mark.parametrize("value", [1, 0, "true", {}, []])
def test_settings_reject_non_booleans(client, tmp_path, value):
    assert client.request("/api/settings", {"key": "canvas", "value": value})[0] == 400
    sid, _ = create(client, tmp_path)
    assert client.request(f"/api/sessions/{sid}/config", {"key": "canvas", "value": value})[0] == 409


def test_an_open_session_turns_it_on_and_off_without_rewriting_its_prompt_file(client, tmp_path):
    sid, c = create(client, tmp_path)
    prompt, before = (c.dir / "prompt.md").read_text(), c.agent.prompt
    for value in (True, False):
        status, result = client.request(f"/api/sessions/{sid}/config", {"key": "canvas", "value": value})
        assert status == 200 and result["state"]["canvas"] is value
        assert (canvas.PROMPT in c.agent.prompt) is value
        assert (c.dir / "prompt.md").read_text() == prompt
        assert json.loads((c.dir / "config.json").read_text())["canvas"] is value
        assert session.read_settings()["canvas"] is value
        c.agent.start()                                      # a resume reads the same choice
        assert (canvas.PROMPT in c.agent.prompt) is value
    assert c.agent.prompt == before                          # off again: the prompt it had


def test_the_model_is_told_only_in_the_conversation_itself(client, tmp_path):
    from fakes import FakeResponses, say

    srv = FakeResponses([[say("The result.")], [say("A useful title")]])
    try:
        session.save_setting("api_base", srv.url)
        session.save_setting("canvas", True)
        _, c = create(client, tmp_path)
        assert c.agent.submit("check this") == ("replied", "The result.")
        assert session.auto_title(c.dir) == "A useful title"
        assert canvas.PROMPT in srv.requests[0]["instructions"]
        assert srv.requests[1]["instructions"] == session.TITLE_PROMPT     # not the call that names it
    finally:
        srv.close()


def test_the_canvas_is_kept_with_the_session_and_two_windows_cannot_overwrite_each_other(client, tmp_path):
    sid, c = create(client, tmp_path)
    url = f"/api/sessions/{sid}/canvas"
    assert client.request(url) == (200, {"saved": False, "canvas": {"at": 0}})
    drawn = {"program": 'root = Grid([a])\na = Text("one")', "pins": ["a"], "shelf": [], "history": [], "errors": []}
    status, first = client.request(url, {"canvas": {**drawn, "extra": "dropped"}, "base": 0})
    assert status == 200 and first["saved"] is True and first["canvas"] == {**drawn, "at": first["canvas"]["at"]}
    assert json.loads((c.dir / ".state" / "canvas.json").read_text()) == first["canvas"]
    assert client.request(url)[1]["canvas"] == first["canvas"]
    # a window that read before that save gets the saved canvas back instead of writing over it
    status, stale = client.request(url, {"canvas": {**drawn, "pins": []}, "base": 0})
    assert status == 200 and stale == {"saved": False, "canvas": first["canvas"]}
    status, second = client.request(url, {"canvas": {**drawn, "pins": []}, "base": first["canvas"]["at"]})
    assert second["saved"] is True and second["canvas"]["pins"] == [] and second["canvas"]["at"] > first["canvas"]["at"]
    for bad in ({"program": 7}, "text", {**drawn, "history": ["x" * 4_000_001]}):
        assert client.request(url, {"canvas": bad, "base": second["canvas"]["at"]})[0] == 409
    assert client.request(url)[1]["canvas"] == second["canvas"]
    # nothing of it reaches the model: the context is what it was
    assert "canvas" not in json.dumps(c.agent.items)


@pytest.mark.parametrize("case", ["merge", "streaming", "drop_and_render", "pins", "shelf_and_history", "repairs",
                                  "limits", "actions", "queries"])
def test_canvas_rules(case):
    node = shutil.which("node")
    if not node:
        pytest.skip("node is not installed")
    result = subprocess.run([node, str(Path(__file__).with_name("web_canvas.js")), case, str(PAGE)],
                            capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stdout + result.stderr
    assert result.stdout == "ok\n"
