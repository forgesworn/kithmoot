from pathlib import Path
from itertools import count
import re
import subprocess
import time

import pyatspi


def descendants(node, depth=0):
    if depth < 16:
        yield node
        for child in node:
            yield from descendants(child, depth + 1)


def chooser_nodes():
    for app in pyatspi.Registry.getDesktop(0):
        if app.name == "xdg-desktop-portal-kde":
            return list(descendants(app))
    return []


def visible(node):
    return node.getState().contains(pyatspi.STATE_SHOWING)


def card(title):
    return next((node for node in chooser_nodes()
                 if node.name == title and node.getRole() == pyatspi.ROLE_PUSH_BUTTON
                 and visible(node)), None)


def wait_for(condition, seconds, message):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = condition()
        if value:
            return value
        time.sleep(0.15)
    print("PLASMA_CHOOSER", [(node.name, node.getRoleName()) for node in chooser_nodes()], flush=True)
    raise RuntimeError(message)


def input_event(*args):
    subprocess.run(["/usr/local/bin/kithmoot-plasma-test-click", *args], check=True, timeout=8)


def choose_with_keyboard(title):
    for _ in range(18):
        node = card(title)
        if node is None:
            return
        if node.getState().contains(pyatspi.STATE_FOCUSED):
            print(f"PLASMA_CHOOSER_FOCUS {title}", flush=True)
            input_event("space")
            return
        input_event("tab")
    focus = [node.name for node in chooser_nodes() if node.getState().contains(pyatspi.STATE_FOCUSED)]
    raise RuntimeError(f"Could not focus {title}. Current chooser focus {focus}")


def press(node):
    bounds = node.queryComponent().getExtents(pyatspi.WINDOW_COORDS)
    if bounds.width <= 0 or bounds.height <= 0:
        raise RuntimeError(f"Cannot locate chooser button {node.name}")
    log = Path("/tmp/kwin.log")
    with log.open(encoding="utf-8", errors="replace") as output:
        output.seek(0, 2)
        run_on_chooser("""
workspace.activeWindow = chooser;
const rect = chooser.clientGeometry;
console.warn("KITHMOOT_CHOOSER_ORIGIN " + Math.round(rect.x) + " " + Math.round(rect.y));
""")
        origin = re.search(r"KITHMOOT_CHOOSER_ORIGIN (-?\d+) (-?\d+)", output.read())
    if origin is None:
        raise RuntimeError("KWin did not report the chooser's screen position")
    x = int(origin[1]) + bounds.x + bounds.width // 2
    y = int(origin[2]) + bounds.y + bounds.height // 2
    print(f"PLASMA_CHOOSER_POINTER {node.name} {x},{y}", flush=True)
    title = node.name
    input_event(str(x), str(y))
    time.sleep(0.4)
    if card(title) is not None:
        choose_with_keyboard(title)


def kwin_call(path, method, *args):
    return subprocess.check_output(
        ["gdbus", "call", "--timeout", "8", "--session", "--dest", "org.kde.KWin",
         "--object-path", path, "--method", method, *args],
        text=True,
    )


script_numbers = count(1)


def run_on_chooser(action):
    name = f"kithmoot-test-chooser-{next(script_numbers)}"
    script = Path(f"/tmp/{name}.js")
    script.write_text("""
const windows = Array.from(workspace.windowList()).filter(window => window.caption === "Screen Sharing");
if (windows.length !== 1) throw new Error("Expected one Screen Sharing picker");
const chooser = windows[0];
""" + action, encoding="utf-8")
    output = kwin_call("/Scripting", "org.kde.kwin.Scripting.loadScript",
                       str(script), name)
    match = re.fullmatch(r"\((\d+),\)\s*", output)
    assert match, output
    kwin_call(f"/Scripting/Script{match[1]}", "org.kde.kwin.Script.run")
    kwin_call("/Scripting", "org.kde.kwin.Scripting.unloadScript", name)


green, blue = "KithMoot Lab Green", "KithMoot Lab Blue"
wait_for(Path("/tmp/native-fixture-ready").exists, 55, "Native window fixture did not start")
Path("/tmp/input-fixture-ready").touch()
for sequence, title in enumerate((green, blue), start=1):
    node = wait_for(lambda: card(title), 20, f"Missing window {title} from chooser {sequence}")
    press(node)
    wait_for(lambda: card(title) is None, 6, f"Chooser {sequence} did not close")
    print(f"NATIVE_PICKER_{sequence}: {title}", flush=True)

wait_for(lambda: card(green), 25, "The cancellation picker did not open")
# In single-window mode there is no Cancel button. Close the identified window.
run_on_chooser("chooser.closeWindow();")
wait_for(lambda: card(green) is None, 6, "The cancelled picker did not close")
print("NATIVE_PICKER_CANCELLED", flush=True)
Path("/tmp/third-picker-cancelled").touch()
