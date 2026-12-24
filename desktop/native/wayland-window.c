// One consented window per process. The portal must identify the source as a
// window before this helper opens the session's scoped PipeWire connection.
#include <errno.h>
#include <fcntl.h>
#include <gio/gio.h>
#include <glib-unix.h>
#include <libportal/portal.h>
#include <pipewire/pipewire.h>
#include <signal.h>
#include <spa/buffer/meta.h>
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
  // Holding a frame keeps one buffer from the compositor. Some compositors
  // make a frame only when they have a buffer free and never retry, so hold
  // only when the pool leaves them at least two more.
  hold_min_buffers = 4,
  // The largest pointer image drawn, per side; GNOME's largest pointer size
  // (96) at scale 4 fits.
  pointer_max = 384,
};

#define POINTER_META_SIZE(w, h) \
  (sizeof(struct spa_meta_cursor) + sizeof(struct spa_meta_bitmap) + (w) * (h) * 4)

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
  // Pacing: when the next frame may be sent, and the newest frame skipped
  // for it, kept so a window's final picture is not lost; buffers counts the
  // stream's pool, which decides whether a frame may be held. send_watch
  // sends the held frame, or a pointer move, when it is due.
  gint64 next_due;
  struct pw_buffer *held;
  gint64 held_at;
  guint buffers;
  guint send_watch;
  gint status;
  // The pointer, drawn here from the compositor's cursor metadata when
  // draw_pointer is set (see pointer_plan), so it moves for viewers even
  // while the window is still. Its position and hotspot are in the source
  // picture's pixels; pixels holds a private, premultiplied RGBA copy.
  gboolean draw_pointer;
  gboolean pointer_visible;
  gint32 pointer_x;
  gint32 pointer_y;
  gint32 hotspot_x;
  gint32 hotspot_y;
  guint pointer_width;
  guint pointer_height;
  guint8 *pointer_pixels;
  gboolean pointer_dirty;
  gboolean pointer_meta_missing;
  // 2 when the person asked for a larger pointer.
  guint pointer_scale;
  // The picture in output and what is needed to move the pointer on it:
  // its source size, whether the pointer can be placed on it, and the
  // output pixels under the pointer as drawn, restored before it moves.
  gboolean picture_ready;
  gboolean picture_placeable;
  guint source_width;
  guint source_height;
  guint output_width;
  guint output_height;
  guint8 *under;
  guint under_x;
  guint under_y;
  guint under_width;
  guint under_height;
} Capture;

typedef struct {
  const guint8 *origin;
  gsize stride;
  guint width;
  guint height;
  // Cursor positions are relative to the buffer; with a crop that does not
  // start at its corner, where the pointer belongs is not known.
  gboolean at_origin;
} Picture;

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

static void output_idle(Capture *capture);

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
  else
    output_idle(capture);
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

// Locates a buffer's picture, or refuses a buffer that would not produce one:
// empty, corrupt, or with a crop or stride that does not fit its memory.
static gboolean frame_picture(const Capture *capture, const struct spa_buffer *buffer,
                              Picture *picture) {
  if (buffer->n_datas != 1 || !capture->format.size.width || !capture->format.size.height)
    return FALSE;
  const struct spa_data *plane = &buffer->datas[0];
  const struct spa_chunk *chunk = plane->chunk;
  if (!plane->data || !plane->maxsize || !chunk || !chunk->size
      || chunk->flags & (SPA_CHUNK_FLAG_CORRUPTED | SPA_CHUNK_FLAG_EMPTY)
      || chunk->stride < (gint)capture->format.size.width * bytes_per_pixel)
    return FALSE;

  struct spa_region region;
  if (!frame_region(buffer, capture->format.size, &region))
    return FALSE;
  const guint offset = chunk->offset % plane->maxsize;
  const gsize stride = chunk->stride;
  const guint source_width = region.size.width;
  const guint source_height = region.size.height;
  const gsize byte_end = (region.position.y + source_height - 1) * stride
                         + (region.position.x + source_width) * bytes_per_pixel;
  if (byte_end > MIN(chunk->size, plane->maxsize - offset))
    return FALSE;
  *picture = (Picture){
    .origin = (const guint8 *)plane->data + offset + region.position.y * stride
              + region.position.x * bytes_per_pixel,
    .stride = stride, .width = source_width, .height = source_height,
    .at_origin = !region.position.x && !region.position.y,
  };
  return TRUE;
}

// Copies a new pointer image out of the cursor metadata, which lives in
// memory the compositor controls: every field is read once and every bound
// checked before a pixel is read. An image that cannot be used, or a 0x0
// one (the compositor's way of saying the pointer is hidden), leaves no
// image, so nothing is drawn rather than a stale shape. So does a wholly
// transparent one, the way some X11 apps hide their pointer.
static void copy_pointer_image(Capture *capture, const struct spa_meta *meta,
                               const struct spa_meta_cursor *cursor) {
  capture->pointer_width = capture->pointer_height = 0;
  capture->hotspot_x = capture->hotspot_y = 0;
  const guint64 size = meta->size;
  const guint64 offset = cursor->bitmap_offset;
  if (offset < sizeof(struct spa_meta_cursor) || offset % 4
      || offset + sizeof(struct spa_meta_bitmap) > size)
    return;
  struct spa_meta_bitmap bitmap;
  memcpy(&bitmap, (const guint8 *)meta->data + offset, sizeof bitmap);
  const guint64 width = bitmap.size.width;
  const guint64 height = bitmap.size.height;
  if (!width || !height)
    return;
  const gint64 stride = bitmap.stride;
  if ((bitmap.format != SPA_VIDEO_FORMAT_RGBA && bitmap.format != SPA_VIDEO_FORMAT_BGRA)
      || width > pointer_max || height > pointer_max
      || stride < (gint64)(width * 4) || bitmap.offset < sizeof(struct spa_meta_bitmap)
      || offset + bitmap.offset + (height - 1) * (guint64)stride + width * 4 > size
      || cursor->hotspot.x < 0 || (guint64)cursor->hotspot.x >= width
      || cursor->hotspot.y < 0 || (guint64)cursor->hotspot.y >= height)
    return;
  const guint8 *pixels = (const guint8 *)meta->data + offset + bitmap.offset;
  const gboolean blue_first = bitmap.format == SPA_VIDEO_FORMAT_BGRA;
  guint8 *next = capture->pointer_pixels;
  guint8 opacity = 0;
  for (guint64 y = 0; y < height; y++) {
    // Each row is copied before it is read, so every value is read once.
    guint8 row[pointer_max * 4];
    memcpy(row, pixels + y * (guint64)stride, width * 4);
    for (guint64 x = 0; x < width; x++) {
      const guint8 *pixel = row + x * 4;
      const guint8 alpha = pixel[3];
      opacity = MAX(opacity, alpha);
      // Premultiplied: no colour above alpha, so blending cannot overflow.
      *next++ = MIN(pixel[blue_first ? 2 : 0], alpha);
      *next++ = MIN(pixel[1], alpha);
      *next++ = MIN(pixel[blue_first ? 0 : 2], alpha);
      *next++ = alpha;
    }
  }
  if (!opacity)
    return;
  capture->pointer_width = width;
  capture->pointer_height = height;
  capture->hotspot_x = cursor->hotspot.x;
  capture->hotspot_y = cursor->hotspot.y;
}

// Reads a buffer's cursor metadata, before the buffer goes back to the
// compositor; returns whether the pointer changed. A buffer without the
// metadata changes nothing. Pointer state is used only to draw.
static gboolean read_pointer(Capture *capture, const struct spa_buffer *buffer) {
  if (!capture->draw_pointer)
    return FALSE;
  const struct spa_meta *meta = spa_buffer_find_meta(buffer, SPA_META_Cursor);
  if (!meta || !meta->data || meta->size < sizeof(struct spa_meta_cursor))
    return FALSE;
  struct spa_meta_cursor cursor;
  memcpy(&cursor, meta->data, sizeof cursor);
  // An invalid id: the pointer is not over the window's visible part.
  if (cursor.id == SPA_ID_INVALID || !cursor.id) {
    const gboolean changed = capture->pointer_visible;
    capture->pointer_visible = FALSE;
    return changed;
  }
  gboolean changed = !capture->pointer_visible || cursor.position.x != capture->pointer_x
                     || cursor.position.y != capture->pointer_y;
  // Without an image the last one stays; any image present replaces it.
  if (cursor.bitmap_offset) {
    copy_pointer_image(capture, meta, &cursor);
    changed = TRUE;
  }
  capture->pointer_visible = TRUE;
  capture->pointer_x = cursor.position.x;
  capture->pointer_y = cursor.position.y;
  return changed;
}

static guint8 *output_pixel(const Capture *capture, guint x, guint y) {
  return capture->output + header_bytes + ((gsize)y * capture->output_width + x) * bytes_per_pixel;
}

// Puts back the output pixels the drawn pointer covered.
static void restore_under(Capture *capture) {
  for (guint y = 0; y < capture->under_height; y++)
    memcpy(output_pixel(capture, capture->under_x, capture->under_y + y),
           capture->under + (gsize)y * capture->under_width * bytes_per_pixel,
           (gsize)capture->under_width * bytes_per_pixel);
  capture->under_width = capture->under_height = 0;
}

typedef struct {
  gint64 left, top, width, height;
  gint64 x0, y0, x1, y1;
} PointerArea;

// Where the pointer goes on the picture in output, scaled with it; FALSE
// when no part of it would be drawn.
static gboolean pointer_area(const Capture *capture, PointerArea *area) {
  if (!capture->draw_pointer || !capture->pointer_visible || !capture->pointer_width
      || !capture->picture_placeable || !capture->source_width || !capture->source_height)
    return FALSE;
  const gint64 out_width = capture->output_width;
  const gint64 out_height = capture->output_height;
  // The pointer's size in the source, scaled up if asked, never past
  // pointer_max a side (the saved patch's size), its hotspot with it.
  gint64 width = (gint64)capture->pointer_width * MAX(1, capture->pointer_scale);
  gint64 height = (gint64)capture->pointer_height * MAX(1, capture->pointer_scale);
  const gint64 longest = MAX(width, height);
  if (longest > pointer_max) {
    width = MAX(1, width * pointer_max / longest);
    height = MAX(1, height * pointer_max / longest);
  }
  const gint64 hotspot_x = (gint64)capture->hotspot_x * width / capture->pointer_width;
  const gint64 hotspot_y = (gint64)capture->hotspot_y * height / capture->pointer_height;
  area->left = ((gint64)capture->pointer_x - hotspot_x) * out_width / capture->source_width;
  area->top = ((gint64)capture->pointer_y - hotspot_y) * out_height / capture->source_height;
  // The output is never larger than the source, so this is at most the
  // patch's size already; the clamp keeps that true whatever changes.
  area->width = CLAMP(width * out_width / capture->source_width, 1, pointer_max);
  area->height = CLAMP(height * out_height / capture->source_height, 1, pointer_max);
  area->x0 = MAX(area->left, 0);
  area->x1 = MIN(area->left + area->width, out_width);
  area->y0 = MAX(area->top, 0);
  area->y1 = MIN(area->top + area->height, out_height);
  return area->x0 < area->x1 && area->y0 < area->y1;
}

// Whether a pointer change alters the picture: only then is a picture sent
// for it, so a pointer that is not drawn (hidden by the app, or one the
// helper cannot place) never makes the window send pictures as it moves.
static gboolean pointer_shows_change(const Capture *capture) {
  PointerArea area;
  return capture->under_width || pointer_area(capture, &area);
}

// Draws the pointer on the picture in output, scaled with it, first saving
// the pixels it covers. Never called while output is being written.
static void draw_pointer(Capture *capture) {
  capture->under_width = capture->under_height = 0;
  PointerArea area;
  if (!pointer_area(capture, &area))
    return;
  const gint64 left = area.left, top = area.top, width = area.width, height = area.height;
  const gint64 x0 = area.x0, x1 = area.x1, y0 = area.y0, y1 = area.y1;
  capture->under_x = x0;
  capture->under_y = y0;
  capture->under_width = x1 - x0;
  capture->under_height = y1 - y0;
  for (gint64 y = y0; y < y1; y++) {
    guint8 *row = output_pixel(capture, x0, y);
    memcpy(capture->under + (gsize)(y - y0) * capture->under_width * bytes_per_pixel, row,
           (gsize)capture->under_width * bytes_per_pixel);
    const guint8 *image = capture->pointer_pixels
      + (gsize)((y - top) * capture->pointer_height / height) * capture->pointer_width * 4;
    for (gint64 x = x0; x < x1; x++, row += bytes_per_pixel) {
      const guint8 *source = image + (gsize)((x - left) * capture->pointer_width / width) * 4;
      const guint alpha = source[3];
      if (!alpha)
        continue;
      for (guint channel = 0; channel < 4; channel++)
        row[channel] = MIN(255u, source[channel] + row[channel] * (255u - alpha) / 255u);
    }
  }
}

static void pack_frame(Capture *capture, const Picture *picture) {
  const guint8 *origin = picture->origin;
  const gsize stride = picture->stride;
  const guint source_width = picture->width;
  const guint source_height = picture->height;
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
  capture->picture_ready = TRUE;
  capture->picture_placeable = picture->at_origin;
  capture->source_width = source_width;
  capture->source_height = source_height;
  capture->output_width = width;
  capture->output_height = height;
  draw_pointer(capture);
  capture->pointer_dirty = FALSE;
}

// Moves the pointer on the picture last sent, which output still holds.
static void repack_pointer(Capture *capture) {
  restore_under(capture);
  draw_pointer(capture);
  capture->written = 0;
  capture->last_frame = g_get_monotonic_time();
  capture->pointer_dirty = FALSE;
}

static void send_output(Capture *capture) {
  if (!capture->output_watch && capture->written < capture->output_size
      && write_frame(STDOUT_FILENO, G_IO_OUT, capture) == G_SOURCE_CONTINUE)
    capture->output_watch = g_unix_fd_add(STDOUT_FILENO, G_IO_OUT, write_frame, capture);
}

// Due times advance by a fixed step, so the average rate holds whatever the
// window's own cadence. A slot is never due at once after a late send, so a
// stall never turns into a burst.
static void take_slot(Capture *capture, gint64 now) {
  capture->next_due += frame_interval;
  if (capture->next_due <= now)
    capture->next_due = now + frame_interval;
}

// Returns the held buffer to its pool, which still exists.
static void release_held(Capture *capture) {
  g_clear_handle_id(&capture->send_watch, g_source_remove);
  if (capture->held) {
    pw_stream_queue_buffer(capture->stream, capture->held);
    capture->held = NULL;
  }
}

// Lets go of the held buffer without touching it: its pool is going or gone.
static void forget_held(Capture *capture) {
  g_clear_handle_id(&capture->send_watch, g_source_remove);
  capture->held = NULL;
}

// While the window keeps changing, frames go as they arrive once a slot is
// due, so what is sent is fresh. A held frame goes only after the window has
// been quiet for an interval: by then it is the window's final picture.
static gint64 held_due(const Capture *capture) {
  return MAX(capture->next_due, capture->held_at + frame_interval);
}

// A pointer move is sent as the last picture with the pointer moved, paced
// like any other picture, and only if the picture changes. It never takes a
// slot from a held frame (which is drawn with the pointer where it is now),
// and is not sent when the pool is too small to hold frames, where a slot it
// took could cost a real one.
static gboolean pointer_due(const Capture *capture) {
  return capture->pointer_dirty && !capture->held && capture->picture_ready
         && capture->buffers >= hold_min_buffers && pointer_shows_change(capture);
}

static gboolean send_due(gpointer data);

static void schedule_send(Capture *capture) {
  // While a frame is being written, output_idle schedules this afterwards.
  if (capture->send_watch || capture->output_watch || (!capture->held && !pointer_due(capture)))
    return;
  const gint64 due = capture->held ? held_due(capture) : capture->next_due;
  const gint64 wait = due - g_get_monotonic_time();
  capture->send_watch = g_timeout_add(MAX(1, (wait + 999) / 1000), send_due, capture);
}

static gboolean send_due(gpointer data) {
  Capture *capture = data;
  capture->send_watch = 0;
  if (capture->output_watch)
    return G_SOURCE_REMOVE;
  const gint64 now = g_get_monotonic_time();
  if (!capture->held) {
    if (!pointer_due(capture))
      return G_SOURCE_REMOVE;
    if (now < capture->next_due) {
      schedule_send(capture);
      return G_SOURCE_REMOVE;
    }
    repack_pointer(capture);
    take_slot(capture, now);
    send_output(capture);
    return G_SOURCE_REMOVE;
  }
  if (now < held_due(capture)) {
    schedule_send(capture);
    return G_SOURCE_REMOVE;
  }
  struct pw_buffer *held = capture->held;
  capture->held = NULL;
  Picture picture;
  if (frame_picture(capture, held->buffer, &picture)) {
    pack_frame(capture, &picture);
    take_slot(capture, now);
  }
  pw_stream_queue_buffer(capture->stream, held);
  send_output(capture);
  // A held frame that no longer gives a picture writes nothing, so nothing
  // else would schedule a pending pointer move.
  schedule_send(capture);
  return G_SOURCE_REMOVE;
}

static void output_idle(Capture *capture) {
  schedule_send(capture);
}

static void process_frame(void *data) {
  Capture *capture = data;
  // Drain queued frames, reading the pointer from each before it goes back
  // to the compositor, and keep the newest that has a picture. A stalled
  // renderer can hold one partial output frame without blocking the portal
  // or the compositor. A buffer without a picture, which is what GNOME sends
  // when only the pointer moved, never displaces one.
  struct pw_buffer *buffer = NULL;
  Picture picture = {0};
  struct pw_buffer *next;
  gboolean pointer_moved = FALSE;
  while ((next = pw_stream_dequeue_buffer(capture->stream))) {
    pointer_moved |= read_pointer(capture, next->buffer);
    Picture candidate;
    if (!frame_picture(capture, next->buffer, &candidate)) {
      pw_stream_queue_buffer(capture->stream, next);
      continue;
    }
    if (buffer)
      pw_stream_queue_buffer(capture->stream, buffer);
    buffer = next;
    picture = candidate;
  }
  if (pointer_moved)
    capture->pointer_dirty = TRUE;
  // A frame that would not produce a picture never displaces a held one; a
  // pointer move alone is sent when due.
  if (!buffer) {
    schedule_send(capture);
    return;
  }
  release_held(capture);
  const gint64 now = g_get_monotonic_time();
  if (!capture->output_watch && now >= capture->next_due) {
    pack_frame(capture, &picture);
    take_slot(capture, now);
    pw_stream_queue_buffer(capture->stream, buffer);
    send_output(capture);
    return;
  }
  if (capture->buffers < hold_min_buffers) {
    pw_stream_queue_buffer(capture->stream, buffer);
    return;
  }
  // Too soon, or the previous frame is still being written: hold this one
  // rather than dropping it, in case it is the last before the window stops.
  capture->held = buffer;
  capture->held_at = now;
  schedule_send(capture);
}

static void buffer_added(void *data, struct pw_buffer *buffer) {
  Capture *capture = data;
  capture->buffers++;
  if (capture->draw_pointer && !capture->pointer_meta_missing
      && !spa_buffer_find_meta(buffer->buffer, SPA_META_Cursor)) {
    capture->pointer_meta_missing = TRUE;
    g_printerr("The desktop sends no pointer for this window\n");
  }
}

static void buffer_removed(void *data, struct pw_buffer *buffer) {
  Capture *capture = data;
  if (capture->buffers)
    capture->buffers--;
  if (capture->held == buffer)
    forget_held(capture);
}

static void format_changed(void *data, uint32_t id, const struct spa_pod *param) {
  Capture *capture = data;
  if (id != SPA_PARAM_Format)
    return;
  // A held frame belongs to the previous format's buffers, and the pointer
  // is never moved on a picture of another format.
  release_held(capture);
  capture->format = (struct spa_video_info_raw){0};
  capture->picture_ready = FALSE;
  capture->pointer_dirty = FALSE;
  capture->under_width = capture->under_height = 0;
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
  guint8 storage[1024];
  struct spa_pod_builder builder = SPA_POD_BUILDER_INIT(storage, sizeof storage);
  const struct spa_pod *params[3] = {
    // Room to hold a frame (see hold_min_buffers). Every compositor checked
    // offers a range that meets this one; with fewer than four, nothing is
    // held.
    spa_pod_builder_add_object(&builder, SPA_TYPE_OBJECT_ParamBuffers, SPA_PARAM_Buffers,
      SPA_PARAM_BUFFERS_buffers, SPA_POD_CHOICE_RANGE_Int(4, 3, 16),
      SPA_PARAM_BUFFERS_dataType, SPA_POD_CHOICE_FLAGS_Int((1u << SPA_DATA_MemFd) | (1u << SPA_DATA_MemPtr))),
    spa_pod_builder_add_object(&builder, SPA_TYPE_OBJECT_ParamMeta, SPA_PARAM_Meta,
      SPA_PARAM_META_type, SPA_POD_Id(SPA_META_VideoCrop),
      SPA_PARAM_META_size, SPA_POD_Int(sizeof(struct spa_meta_region))),
  };
  guint count = 2;
  if (capture->draw_pointer)
    params[count++] = spa_pod_builder_add_object(&builder, SPA_TYPE_OBJECT_ParamMeta, SPA_PARAM_Meta,
      SPA_PARAM_META_type, SPA_POD_Id(SPA_META_Cursor),
      SPA_PARAM_META_size, SPA_POD_CHOICE_RANGE_Int(POINTER_META_SIZE(pointer_max, pointer_max),
        POINTER_META_SIZE(1, 1), POINTER_META_SIZE(pointer_max, pointer_max)));
  if (pw_stream_update_params(capture->stream, params, count) < 0)
    capture_failed(capture, "The selected window could not negotiate its video buffers");
}

static void stream_state(void *data, enum pw_stream_state previous, enum pw_stream_state state,
                         const char *error) {
  Capture *capture = data;
  if (state == PW_STREAM_STATE_ERROR || state == PW_STREAM_STATE_UNCONNECTED)
    forget_held(capture);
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
    .state_changed = stream_state, .param_changed = format_changed, .process = process_frame,
    .add_buffer = buffer_added, .remove_buffer = buffer_removed };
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

// How the person wants the pointer shown in a shared window, from the one
// argument the app always passes.
typedef enum { pointer_shown, pointer_larger, pointer_hidden } PointerChoice;

static gboolean parse_pointer_choice(int argc, char **argv, PointerChoice *choice) {
  *choice = pointer_shown;
  if (argc != 2)
    return FALSE;
  if (!strcmp(argv[1], "--pointer=shown"))
    *choice = pointer_shown;
  else if (!strcmp(argv[1], "--pointer=larger"))
    *choice = pointer_larger;
  else if (!strcmp(argv[1], "--pointer=hidden"))
    *choice = pointer_hidden;
  else
    return FALSE;
  return TRUE;
}

typedef struct {
  XdpCursorMode mode;
  gboolean draw;
  guint scale;
} PointerPlan;

// What the portal is asked for and what the helper draws. GNOME draws the
// pointer into a window share only when the window repaints or the pointer
// moves quickly, so there the helper asks for it as metadata and draws it.
// Other desktops keep the pointer they draw in until their metadata can be
// checked, at its usual size. Left out uses hidden mode, on GNOME only,
// the one desktop seen to honour it; elsewhere, or where the portal does
// not offer it (or its modes cannot be read, modes < 0), there is no plan:
// the window is not shared rather than shared with the pointer.
static gboolean pointer_plan(PointerChoice choice, gboolean gnome, gint64 modes, PointerPlan *plan) {
  if (choice == pointer_hidden) {
    if (!gnome || modes < 0 || !(modes & XDP_CURSOR_MODE_HIDDEN))
      return FALSE;
    *plan = (PointerPlan){ .mode = XDP_CURSOR_MODE_HIDDEN, .draw = FALSE, .scale = 1 };
    return TRUE;
  }
  const gboolean draw = gnome && modes >= 0 && (modes & XDP_CURSOR_MODE_METADATA);
  *plan = (PointerPlan){ .mode = draw ? XDP_CURSOR_MODE_METADATA : XDP_CURSOR_MODE_EMBEDDED,
                         .draw = draw, .scale = draw && choice == pointer_larger ? 2 : 1 };
  return TRUE;
}

static gboolean desktop_is_gnome(void) {
  const gchar *desktop = g_getenv("ORIGINAL_XDG_CURRENT_DESKTOP");
  if (!desktop || !*desktop)
    desktop = g_getenv("XDG_CURRENT_DESKTOP");
  if (!desktop)
    return FALSE;
  g_auto(GStrv) names = g_strsplit(desktop, ":", -1);
  gboolean gnome = FALSE;
  for (guint i = 0; names[i]; i++)
    gnome |= !g_ascii_strcasecmp(names[i], "GNOME");
  return gnome;
}

// The portal's AvailableCursorModes, or -1 if it cannot be read.
static gint64 available_cursor_modes(void) {
  g_autoptr(GDBusConnection) bus = g_bus_get_sync(G_BUS_TYPE_SESSION, NULL, NULL);
  if (!bus)
    return -1;
  g_autoptr(GVariant) reply = g_dbus_connection_call_sync(bus, "org.freedesktop.portal.Desktop",
    "/org/freedesktop/portal/desktop", "org.freedesktop.DBus.Properties", "Get",
    g_variant_new("(ss)", "org.freedesktop.portal.ScreenCast", "AvailableCursorModes"),
    G_VARIANT_TYPE("(v)"), G_DBUS_CALL_FLAGS_NONE, 5000, NULL, NULL);
  if (!reply)
    return -1;
  g_autoptr(GVariant) modes = NULL;
  g_variant_get(reply, "(v)", &modes);
  return g_variant_is_of_type(modes, G_VARIANT_TYPE_UINT32) ? (gint64)g_variant_get_uint32(modes) : -1;
}

int main(int argc, char **argv) {
  // Exit 2: no choice, or one the helper does not know. Exit 3: the pointer
  // was to be left out and this desktop cannot; both before any dialog.
  PointerChoice choice;
  if (!parse_pointer_choice(argc, argv, &choice))
    return 2;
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

  const gboolean gnome = desktop_is_gnome();
  const gint64 modes = gnome ? available_cursor_modes() : -1;
  PointerPlan plan;
  if (!pointer_plan(choice, gnome, modes, &plan))
    return 3;
  g_autofree guint8 *frame = g_malloc(header_bytes + max_width * max_height * bytes_per_pixel);
  g_autofree guint8 *pointer = plan.draw ? g_malloc(pointer_max * pointer_max * 4) : NULL;
  g_autofree guint8 *under = plan.draw ? g_malloc(pointer_max * pointer_max * bytes_per_pixel) : NULL;
  Capture capture = { .loop = loop, .request = request, .output = frame, .draw_pointer = plan.draw,
                      .pointer_scale = plan.scale, .pointer_pixels = pointer, .under = under };
  g_unix_signal_add(SIGTERM, stop_capture, &capture);
  xdp_portal_create_screencast_session(portal, XDP_OUTPUT_WINDOW, XDP_SCREENCAST_FLAG_NONE,
    plan.mode, XDP_PERSIST_MODE_NONE, NULL, request, session_created, &capture);
  g_main_loop_run(loop);

  g_cancellable_cancel(request);
  g_clear_handle_id(&capture.output_watch, g_source_remove);
  g_clear_handle_id(&capture.pipewire_watch, g_source_remove);
  forget_held(&capture);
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
