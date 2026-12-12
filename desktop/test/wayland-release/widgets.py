import os
from pathlib import Path
import subprocess
import sys
import time
import uuid

import gi
gi.require_version("Gtk", "4.0")
from gi.repository import Gdk, Gio, GLib, Gtk

Gtk.init()
windows = []

def draw_widget(widget, context, width, height, colour):
    glow = 0.07 * (1.0 + (GLib.get_monotonic_time() // 120_000) % 3)
    red, green, blue = colour
    context.set_source_rgb(red + glow, green, blue)
    context.rectangle(0, 0, width, height)
    context.fill()

for label, colour in (("KithMoot Lab Green", (0, 0.9, 0.04)), ("KithMoot Lab Blue", (0, 0.1, 0.95))):
    window = Gtk.Window(title=label, default_width=320, default_height=240)
    view = Gtk.DrawingArea()
    view.set_draw_func(draw_widget, colour)
    window.set_child(view)
    window.present()
    windows.append(window)
    GLib.timeout_add(120, lambda presenter=view: (presenter.queue_draw() or True))

def fixture_actions():
    resize = Path("/tmp/resize-green")
    close = Path("/tmp/close-green")
    if resize.exists():
        resize.unlink()
        windows[0].set_default_size(520, 350)
        windows[0].present()
    if close.exists():
        close.unlink()
        windows[0].close()
        return GLib.SOURCE_REMOVE
    return GLib.SOURCE_CONTINUE

GLib.timeout_add(100, fixture_actions)
GLib.MainLoop().run()
