#include <linux/input-event-codes.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <wayland-client.h>

#include "fake-input-client.h"

static void on_global(void *data, struct wl_registry *registry, uint32_t name,
                      const char *interface, uint32_t version)
{
    struct org_kde_kwin_fake_input **input = data;
    if (version >= 3 && strcmp(interface, org_kde_kwin_fake_input_interface.name) == 0) {
        *input = wl_registry_bind(registry, name, &org_kde_kwin_fake_input_interface, 3);
    }
}

static void on_global_remove(void *data, struct wl_registry *registry, uint32_t name)
{
    (void)data;
    (void)registry;
    (void)name;
}

int main(int argc, char **argv)
{
    int x, y;
    char excess;
    if (argc != 3 || sscanf(argv[1], "%d%c", &x, &excess) != 1
        || sscanf(argv[2], "%d%c", &y, &excess) != 1
        || x < 0 || x >= 1024 || y < 0 || y >= 768) {
        fputs("Expected a point within the virtual test display\n", stderr);
        return 1;
    }

    struct wl_display *display = wl_display_connect(NULL);
    if (!display) {
        fputs("Could not connect to the test display\n", stderr);
        return 1;
    }
    struct org_kde_kwin_fake_input *input = NULL;
    struct wl_registry *registry = wl_display_get_registry(display);
    const struct wl_registry_listener listener = {
        .global = on_global,
        .global_remove = on_global_remove,
    };
    wl_registry_add_listener(registry, &listener, &input);
    if (wl_display_roundtrip(display) < 0 || !input) {
        fputs("KWin did not expose the test input interface\n", stderr);
        wl_display_disconnect(display);
        return 1;
    }
    org_kde_kwin_fake_input_authenticate(input, "KithMoot picker test", "Exercise the native window picker");
    org_kde_kwin_fake_input_pointer_motion_absolute(input, wl_fixed_from_int(x), wl_fixed_from_int(y));
    org_kde_kwin_fake_input_button(input, BTN_LEFT, WL_POINTER_BUTTON_STATE_PRESSED);
    org_kde_kwin_fake_input_button(input, BTN_LEFT, WL_POINTER_BUTTON_STATE_RELEASED);
    const int result = wl_display_roundtrip(display);
    wl_display_disconnect(display);
    return result < 0;
}
