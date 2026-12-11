// One consented window per process. The portal must identify the source as a
// window before this helper opens the session's scoped PipeWire connection.
#include <errno.h>
#include <fcntl.h>
#include <gio/gio.h>
#include <glib-unix.h>
#include <libportal/portal.h>
#include <pipewire/pipewire.h>
#include <signal.h>
#include <spa/param/video/format-utils.h>
#include <spa/pod/builder.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

enum {
  max_width = 1920,
  max_height = 1080,
  max_source_size = 16384,
  bytes_per_pixel = 4,
  header_bytes = 8,
  frame_interval = G_USEC_PER_SEC / 24,
};

typedef struct {
  GMainLoop *loop;
  GCancellable *request;
  XdpSession *session;
  struct pw_loop *pipewire_loop;
  struct pw_context *context;
  struct pw_core *core;
  struct pw_stream *stream;
  struct spa_hook core_listener;
  struct spa_hook stream_listener;
  struct spa_video_info_raw format;
  guint pipewire_watch;
  guint output_watch;
  guint8 *output;
  gsize output_size;
  gsize written;
  gint64 last_frame;
  gint status;
} Capture;

static gboolean stop_capture(gpointer data) {
  Capture *capture = data;
  g_main_loop_quit(capture->loop);
  return G_SOURCE_REMOVE;
}

static void capture_failed(Capture *capture, const char *message) {
  g_printerr("%s\n", message);
  capture->status = 1;
  g_main_loop_quit(capture->loop);
}

static void request_failed(Capture *capture, const GError *error) {
  if (g_error_matches(error, G_IO_ERROR, G_IO_ERROR_CANCELLED))
    stop_capture(capture);
  else
    capture_failed(capture, error ? error->message : "The screen sharing portal did not respond");
}

static void session_closed(XdpSession *session, gpointer data) {
  (void)session;
  stop_capture(data);
}

static gboolean write_frame(gint fd, GIOCondition condition, gpointer data) {
  Capture *capture = data;
  while (!(condition & (G_IO_HUP | G_IO_ERR | G_IO_NVAL))
         && capture->written < capture->output_size) {
    const ssize_t size = write(fd, capture->output + capture->written,
                               capture->output_size - capture->written);
    if (size > 0) {
      capture->written += size;
    } else if (size < 0 && errno == EINTR) {
      continue;
    } else if (size < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
      return G_SOURCE_CONTINUE;
    } else {
      break;
    }
  }
  capture->output_watch = 0;
  if (capture->written < capture->output_size)
    stop_capture(capture);
  return G_SOURCE_REMOVE;
}

static gboolean frame_region(const struct spa_buffer *buffer, const struct spa_rectangle size,
                             struct spa_region *region) {
  *region = SPA_REGION(0, 0, size.width, size.height);
  const struct spa_meta_region *crop = spa_buffer_find_meta_data(buffer, SPA_META_VideoCrop,
                                                               sizeof(*crop));
  // Compositors can negotiate exact-sized buffers. When they supply a crop,
  // validate it every frame because a shared window can resize in place.
  if (crop)
    *region = crop->region;
  const struct spa_point origin = region->position;
  const struct spa_rectangle bounds = region->size;
  return bounds.width && bounds.height
    && origin.x >= 0 && origin.y >= 0
    && (guint)origin.x <= size.width && bounds.width <= size.width - (guint)origin.x
    && (guint)origin.y <= size.height && bounds.height <= size.height - (guint)origin.y;
}

static void pack_frame(Capture *capture, const struct spa_buffer *buffer) {
  if (buffer->n_datas != 1 || !capture->format.size.width || !capture->format.size.height)
    return;
  const struct spa_data *plane = &buffer->datas[0];
  const struct spa_chunk *chunk = plane->chunk;
  if (!plane->data || !plane->maxsize || !chunk || !chunk->size
      || chunk->flags & (SPA_CHUNK_FLAG_CORRUPTED | SPA_CHUNK_FLAG_EMPTY)
      || chunk->stride < (gint)capture->format.size.width * bytes_per_pixel)
    return;

  struct spa_region region;
  if (!frame_region(buffer, capture->format.size, &region))
    return;
  const guint offset = chunk->offset % plane->maxsize;
  const gsize stride = chunk->stride;
  const guint source_width = region.size.width;
  const guint source_height = region.size.height;
  const gsize byte_end = (region.position.y + source_height - 1) * stride
                         + (region.position.x + source_width) * bytes_per_pixel;
  if (byte_end > MIN(chunk->size, plane->maxsize - offset))
    return;

  guint width = source_width;
  guint height = source_height;
  if (width > max_width || height > max_height) {
    if (width * max_height >= height * max_width) {
      height = MAX(1u, height * max_width / width);
      width = max_width;
    } else {
      width = MAX(1u, width * max_height / height);
      height = max_height;
    }
  }
  const guint8 *origin = (guint8 *)plane->data + offset + region.position.y * stride
                         + region.position.x * bytes_per_pixel;
  const gboolean blue_first = capture->format.format == SPA_VIDEO_FORMAT_BGRx
                              || capture->format.format == SPA_VIDEO_FORMAT_BGRA;
  const gboolean has_alpha = capture->format.format == SPA_VIDEO_FORMAT_RGBA
                             || capture->format.format == SPA_VIDEO_FORMAT_BGRA;
  const guint32 header[] = { GUINT32_TO_LE(width), GUINT32_TO_LE(height) };
  memcpy(capture->output, header, sizeof header);
  guint8 *next = capture->output + header_bytes;
  for (guint y = 0; y < height; y++) {
    const guint8 *row = origin + (y * source_height / height) * stride;
    for (guint x = 0; x < width; x++) {
      const guint8 *pixel = row + (x * source_width / width) * bytes_per_pixel;
      *next++ = pixel[blue_first ? 2 : 0];
      *next++ = pixel[1];
      *next++ = pixel[blue_first ? 0 : 2];
      *next++ = has_alpha ? pixel[3] : 255;
    }
  }
  capture->written = 0;
  capture->output_size = next - capture->output;
  capture->last_frame = g_get_monotonic_time();
}

static void process_frame(void *data) {
  Capture *capture = data;
  struct pw_buffer *buffer = pw_stream_dequeue_buffer(capture->stream);
  if (!buffer)
    return;
  // Drain queued frames and keep the newest. A stalled renderer can hold one
  // partial output frame without blocking the portal or the compositor.
  struct pw_buffer *next;
  while ((next = pw_stream_dequeue_buffer(capture->stream))) {
    pw_stream_queue_buffer(capture->stream, buffer);
    buffer = next;
  }
  if (!capture->output_watch && g_get_monotonic_time() - capture->last_frame >= frame_interval)
    pack_frame(capture, buffer->buffer);
  pw_stream_queue_buffer(capture->stream, buffer);
  if (!capture->output_watch && capture->written < capture->output_size) {
    if (write_frame(STDOUT_FILENO, G_IO_OUT, capture) == G_SOURCE_CONTINUE)
      capture->output_watch = g_unix_fd_add(STDOUT_FILENO, G_IO_OUT, write_frame, capture);
  }
}

static void format_changed(void *data, uint32_t id, const struct spa_pod *param) {
  Capture *capture = data;
  if (id != SPA_PARAM_Format)
    return;
  capture->format = (struct spa_video_info_raw){0};
  if (!param)
    return;
  uint32_t type, subtype;
  struct spa_video_info_raw format = {0};
  if (spa_format_parse(param, &type, &subtype) < 0
      || type != SPA_MEDIA_TYPE_video || subtype != SPA_MEDIA_SUBTYPE_raw
      || spa_format_video_raw_parse(param, &format) < 0
      || !format.size.width || format.size.width > max_source_size
      || !format.size.height || format.size.height > max_source_size
      || (format.format != SPA_VIDEO_FORMAT_BGRx && format.format != SPA_VIDEO_FORMAT_BGRA
          && format.format != SPA_VIDEO_FORMAT_RGBx && format.format != SPA_VIDEO_FORMAT_RGBA)) {
    capture_failed(capture, "The window uses an unsupported video format");
    return;
  }
  capture->format = format;
  guint8 storage[512];
  struct spa_pod_builder builder = SPA_POD_BUILDER_INIT(storage, sizeof storage);
  const struct spa_pod *params[] = {
    spa_pod_builder_add_object(&builder, SPA_TYPE_OBJECT_ParamBuffers, SPA_PARAM_Buffers,
      SPA_PARAM_BUFFERS_dataType, SPA_POD_CHOICE_FLAGS_Int((1u << SPA_DATA_MemFd) | (1u << SPA_DATA_MemPtr))),
    spa_pod_builder_add_object(&builder, SPA_TYPE_OBJECT_ParamMeta, SPA_PARAM_Meta,
      SPA_PARAM_META_type, SPA_POD_Id(SPA_META_VideoCrop),
      SPA_PARAM_META_size, SPA_POD_Int(sizeof(struct spa_meta_region))),
  };
  if (pw_stream_update_params(capture->stream, params, G_N_ELEMENTS(params)) < 0)
    capture_failed(capture, "The selected window could not negotiate its video buffers");
}

static void stream_state(void *data, enum pw_stream_state previous, enum pw_stream_state state,
                         const char *error) {
  Capture *capture = data;
  if (state == PW_STREAM_STATE_ERROR) {
    // The compositor can remove the node before the portal announces that
    // the window closed. After a frame, end the track on either event.
    if (capture->last_frame)
      stop_capture(capture);
    else
      capture_failed(capture, error ? error : "The selected window's video stopped");
  } else if (state == PW_STREAM_STATE_UNCONNECTED && previous != PW_STREAM_STATE_UNCONNECTED) {
    stop_capture(capture);
  }
}

static void core_error(void *data, uint32_t id, int sequence, int result, const char *message) {
  (void)sequence;
  (void)result;
  if (id == PW_ID_CORE)
    capture_failed(data, message ? message : "The PipeWire connection closed");
}

static gboolean dispatch_pipewire(gint fd, GIOCondition condition, gpointer data) {
  (void)fd;
  Capture *capture = data;
  if (condition & (G_IO_HUP | G_IO_ERR | G_IO_NVAL)
      || pw_loop_iterate(capture->pipewire_loop, 0) < 0)
    capture_failed(capture, "The PipeWire event loop stopped");
  return G_SOURCE_CONTINUE;
}

static gboolean open_stream(Capture *capture, guint node, guint64 serial) {
  static const struct pw_core_events core_events = { PW_VERSION_CORE_EVENTS, .error = core_error };
  static const struct pw_stream_events stream_events = { PW_VERSION_STREAM_EVENTS,
    .state_changed = stream_state, .param_changed = format_changed, .process = process_frame };
  capture->pipewire_loop = pw_loop_new(NULL);
  if (!capture->pipewire_loop)
    return FALSE;
  pw_loop_enter(capture->pipewire_loop);
  capture->context = pw_context_new(capture->pipewire_loop, NULL, 0);
  if (!capture->context)
    return FALSE;
  const gint remote = xdp_session_open_pipewire_remote(capture->session);
  if (remote < 0)
    return FALSE;
  capture->core = pw_context_connect_fd(capture->context, remote, NULL, 0);
  if (!capture->core)
    return FALSE;
  pw_core_add_listener(capture->core, &capture->core_listener, &core_events, capture);

  struct pw_properties *properties = pw_properties_new(
    PW_KEY_MEDIA_TYPE, "Video", PW_KEY_MEDIA_CATEGORY, "Capture", PW_KEY_MEDIA_ROLE, "Screen",
    PW_KEY_NODE_DONT_RECONNECT, "true", "node.dont-fallback", "true",
    "target.dont-fallback", "true", NULL);
  if (!properties)
    return FALSE;
  if (serial)
    pw_properties_setf(properties, PW_KEY_TARGET_OBJECT, "%" G_GUINT64_FORMAT, serial);
  capture->stream = pw_stream_new(capture->core, "KithMoot window share", properties);
  if (!capture->stream)
    return FALSE;
  pw_stream_add_listener(capture->stream, &capture->stream_listener, &stream_events, capture);
  guint8 storage[512];
  struct spa_pod_builder builder = SPA_POD_BUILDER_INIT(storage, sizeof storage);
  const struct spa_pod *format = spa_pod_builder_add_object(&builder,
    SPA_TYPE_OBJECT_Format, SPA_PARAM_EnumFormat,
    SPA_FORMAT_mediaType, SPA_POD_Id(SPA_MEDIA_TYPE_video),
    SPA_FORMAT_mediaSubtype, SPA_POD_Id(SPA_MEDIA_SUBTYPE_raw),
    SPA_FORMAT_VIDEO_format, SPA_POD_CHOICE_ENUM_Id(5, SPA_VIDEO_FORMAT_BGRx, SPA_VIDEO_FORMAT_BGRx,
      SPA_VIDEO_FORMAT_RGBx, SPA_VIDEO_FORMAT_BGRA, SPA_VIDEO_FORMAT_RGBA),
    SPA_FORMAT_VIDEO_size, SPA_POD_CHOICE_RANGE_Rectangle(
      &SPA_RECTANGLE(1920, 1080), &SPA_RECTANGLE(1, 1), &SPA_RECTANGLE(max_source_size, max_source_size)),
    SPA_FORMAT_VIDEO_framerate, SPA_POD_CHOICE_RANGE_Fraction(
      &SPA_FRACTION(24, 1), &SPA_FRACTION(0, 1), &SPA_FRACTION(240, 1)));
  if (pw_stream_connect(capture->stream, PW_DIRECTION_INPUT, serial ? PW_ID_ANY : node,
        PW_STREAM_FLAG_AUTOCONNECT | PW_STREAM_FLAG_MAP_BUFFERS | PW_STREAM_FLAG_DONT_RECONNECT,
        &format, 1) < 0)
    return FALSE;
  capture->pipewire_watch = g_unix_fd_add(pw_loop_get_fd(capture->pipewire_loop), G_IO_IN,
                                         dispatch_pipewire, capture);
  return TRUE;
}

static void session_started(GObject *object, GAsyncResult *result, gpointer data) {
  Capture *capture = data;
  XdpSession *session = XDP_SESSION(object);
  g_autoptr(GError) error = NULL;
  if (!xdp_session_start_finish(session, result, &error)) {
    request_failed(capture, error);
    return;
  }
  GVariant *streams = xdp_session_get_streams(session);
  if (!streams || g_variant_n_children(streams) != 1) {
    capture_failed(capture, "The portal did not grant exactly one window");
    return;
  }
  g_autoptr(GVariant) properties = NULL;
  guint node, source_type;
  guint64 serial = 0;
  g_variant_get_child(streams, 0, "(u@a{sv})", &node, &properties);
  if (!node || !g_variant_lookup(properties, "source_type", "u", &source_type)
      || source_type != XDP_OUTPUT_WINDOW) {
    capture_failed(capture, "The portal could not verify that the selected source is a window");
    return;
  }
  g_variant_lookup(properties, "pipewire-serial", "t", &serial);
  if (!open_stream(capture, node, serial))
    capture_failed(capture, "The selected window's PipeWire connection could not start");
}

static void session_created(GObject *object, GAsyncResult *result, gpointer data) {
  Capture *capture = data;
  g_autoptr(GError) error = NULL;
  capture->session = xdp_portal_create_screencast_session_finish(XDP_PORTAL(object), result, &error);
  if (!capture->session) {
    request_failed(capture, error);
    return;
  }
  g_signal_connect(capture->session, "closed", G_CALLBACK(session_closed), capture);
  xdp_session_start(capture->session, NULL, capture->request, session_started, capture);
}

int main(void) {
  struct stat output;
  const gint flags = fcntl(STDOUT_FILENO, F_GETFL);
  if (flags < 0 || fstat(STDOUT_FILENO, &output) < 0
      || !(S_ISFIFO(output.st_mode) || S_ISSOCK(output.st_mode))
      || fcntl(STDOUT_FILENO, F_SETFL, flags | O_NONBLOCK) < 0)
    return 1;
  signal(SIGPIPE, SIG_IGN);
  pw_init(NULL, NULL);
  g_autoptr(XdpPortal) portal = xdp_portal_new();
  g_autoptr(GMainLoop) loop = g_main_loop_new(NULL, FALSE);
  g_autoptr(GCancellable) request = g_cancellable_new();
  if (!portal)
    return 1;

  g_autofree guint8 *frame = g_malloc(header_bytes + max_width * max_height * bytes_per_pixel);
  Capture capture = { .loop = loop, .request = request, .output = frame };
  g_unix_signal_add(SIGTERM, stop_capture, &capture);
  xdp_portal_create_screencast_session(portal, XDP_OUTPUT_WINDOW, XDP_SCREENCAST_FLAG_NONE,
    XDP_CURSOR_MODE_EMBEDDED, XDP_PERSIST_MODE_NONE, NULL, request, session_created, &capture);
  g_main_loop_run(loop);

  g_cancellable_cancel(request);
  g_clear_handle_id(&capture.output_watch, g_source_remove);
  g_clear_handle_id(&capture.pipewire_watch, g_source_remove);
  if (capture.stream)
    pw_stream_destroy(capture.stream);
  if (capture.core)
    pw_core_disconnect(capture.core);
  if (capture.context)
    pw_context_destroy(capture.context);
  if (capture.pipewire_loop) {
    pw_loop_leave(capture.pipewire_loop);
    pw_loop_destroy(capture.pipewire_loop);
  }
  if (capture.session) {
    if (xdp_session_get_session_state(capture.session) != XDP_SESSION_CLOSED)
      xdp_session_close(capture.session);
    g_object_unref(capture.session);
  }
  pw_deinit();
  return capture.status;
}
