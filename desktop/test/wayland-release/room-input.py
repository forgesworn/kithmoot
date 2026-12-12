from pathlib import Path
import re
import subprocess
import time

import pyatspi

def press(*args):
    subprocess.run(["xdotool", *args], check=True, timeout=5)

def wait_for(condition, seconds, message):
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        value = condition()
        if value:
            return value
        time.sleep(0.15)
    raise RuntimeError(message)

def children(node, level=0):
    if level < 16:
        yield node
        for child in node:
            yield from children(child, level + 1)

def portal_nodes():
    for app in pyatspi.Registry.getDesktop(0):
        if app.name == "xdg-desktop-portal-gnome":
            return list(children(app))
    return []

def pickable(name):
    return next((node for node in portal_nodes()
                 if node.name == name and node.getRole() == pyatspi.ROLE_LIST_ITEM), None)

def sharing_button():
    return next((node for node in portal_nodes()
                 if node.name == "Share" and node.getRole() == pyatspi.ROLE_PUSH_BUTTON), None)

wait_for(Path("/tmp/native-fixture-ready").exists, 55, "Native window fixture did not start")
tree = subprocess.check_output(["xwininfo", "-root", "-tree"], text=True)
stage = re.findall(r'^\s*(0x[0-9a-f]+) "gnome-shell"', tree, re.MULTILINE)
assert len(stage) == 1, tree
press("mousemove", "--window", stage[0], "650", "170", "windowfocus", "--sync", stage[0], "key", "Escape")
Path("/tmp/input-fixture-ready").touch()

for sequence, title in enumerate(("KithMoot Lab Green", "KithMoot Lab Blue"), start=1):
    row = wait_for(lambda: pickable(title), 20, f"Missing window {title} from native chooser {sequence}")
    button = wait_for(sharing_button, 3, f"Missing Share button from native chooser {sequence}")
    row_box = row.queryComponent().getExtents(pyatspi.WINDOW_COORDS)
    button_box = button.queryComponent().getExtents(pyatspi.WINDOW_COORDS)
    frame = next(node for node in portal_nodes()
                 if node.name == "Share Screen" and node.getRole() == pyatspi.ROLE_FRAME)
    bounds = frame.queryComponent().getExtents(pyatspi.WINDOW_COORDS)
    # A centred 660x500 dialog on this virtual 1024x768 GNOME desktop.
    assert (bounds.width, bounds.height) == (660, 500), bounds
    x_offset = (1024 - bounds.width) // 2
    y_offset = 32 + (768 - 32 - bounds.height) // 2
    row_x = x_offset + row_box.x + min(row_box.width // 2, 44)
    row_y = y_offset + row_box.y + row_box.height // 2
    # Focus the chooser through its exposed header. The two fixture windows
    # can cover the centre rows while the portal is still in the background.
    press("mousemove", str(x_offset + 560), str(y_offset + 25), "click", "1")
    time.sleep(0.3)
    press("mousemove", str(row_x), str(row_y), "click", "1")
    time.sleep(0.3)
    if not sharing_button().getState().contains(pyatspi.STATE_SENSITIVE):
        press("mousemove", str(row_x), str(row_y), "click", "1")
    wait_for(lambda: sharing_button().getState().contains(pyatspi.STATE_SENSITIVE), 3, "Selection failed")
    print(f"NATIVE_PICKER_{sequence}: {title}", flush=True)
    press("mousemove", str(x_offset + button_box.x + button_box.width // 2),
          str(y_offset + button_box.y + button_box.height // 2), "click", "1")
    wait_for(lambda: sharing_button() is None, 6, "Native chooser did not close")

wait_for(sharing_button, 25, "The cancellation picker did not open")
press("mousemove", "742", "175", "click", "1")
time.sleep(0.3)
press("mousemove", "230", "173", "click", "1")
wait_for(lambda: sharing_button() is None, 6, "The cancelled picker did not close")
print("NATIVE_PICKER_CANCELLED", flush=True)

Path("/tmp/third-picker-cancelled").touch()
