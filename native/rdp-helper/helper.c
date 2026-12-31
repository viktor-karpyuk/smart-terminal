/*
 * Remote Control's RDP helper.
 *
 * The app speaks VNC itself, in JavaScript. Remote Desktop is another matter:
 * a login negotiated inside TLS, and pictures in codecs nobody should write
 * twice. FreeRDP already is all of that, so this is FreeRDP with nothing on
 * top but a pipe — one process for one connection, started by the app and
 * gone when the app stops listening.
 *
 * It draws no window. The screen lives in FreeRDP's own buffer, and the app is
 * sent the rectangles of it that changed — only when it asks, exactly as the
 * VNC side works: a picture, then nothing until the app says it drew that one.
 *
 * What it is told arrives on standard input and what it says goes out on the
 * descriptor that was standard output when it started. Every message, both
 * ways, is a letter, a 32-bit little-endian length, and that many bytes.
 *
 *   in   c  connect: host, user, domain, password, expected fingerprint (each a
 *           16-bit length and bytes), then port, width, height (16 bits each)
 *        r  request a picture: one byte, 1 for "only what changed"
 *        m  mouse: flags, x, y (16 bits each) — RDP's own flags
 *        s  key by scancode: flags (16 bits), code (8 bits)
 *        u  key by character: flags (16 bits), UTF-16 unit (16 bits)
 *        x  this computer's clipboard has this text (UTF-8), for the other to paste
 *        q  stop
 *
 *   out  R  ready: width, height, flags (16 bits each; flag 1 says the server
 *           takes keys as characters), then the certificate's fingerprint as text
 *        F  picture: a 16-bit count, then for each rectangle x, y, width,
 *           height (16 bits each) and its pixels as RGBA
 *        S  the screen changed size: width, height
 *        C  text was copied on the other computer (UTF-8)
 *        E  it is over: a short name, a newline, a sentence
 *
 * The password arrives on the pipe and never on the command line, where any
 * other program on this computer could read it.
 */

#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include <freerdp/freerdp.h>
#include <freerdp/client.h>
#include <freerdp/client/channels.h>
#include <freerdp/client/cliprdr.h>
#include <freerdp/channels/channels.h>
#include <freerdp/gdi/gdi.h>
#include <freerdp/gdi/gfx.h>
#include <freerdp/input.h>
#include <freerdp/settings.h>
#include <freerdp/utils/signal.h>

#include <winpr/crt.h>
#include <winpr/string.h>
#include <winpr/synch.h>
#include <winpr/wlog.h>

#ifndef CF_UNICODETEXT
#define CF_UNICODETEXT 13
#endif

#define MAX_DIRTY 32
#define MAX_MESSAGE (1024 * 1024)
/* The side of the squares a picture is compared in before it is sent. */
#define TILE 64
/* Rectangles in one message. Past this the rest of the picture goes as one more, around what is left. */
#define MAX_SENT 512

typedef struct
{
	int x;
	int y;
	int w;
	int h;
} Rect;

typedef struct
{
	rdpClientContext common;
} HelperContext;

static int out_fd = -1;
static Rect dirty[MAX_DIRTY];
static int dirty_count = 0;
/* A picture was asked for and there was nothing new to send: the next change goes out at once. */
static BOOL owed = FALSE;
static BOOL connected = FALSE;
static char expected_fingerprint[256] = "";
static char seen_fingerprint[256] = "";
static BOOL certificate_changed = FALSE;
static BOOL credentials_refused = FALSE;
/*
 * What the app was last sent, pixel for pixel. A server is free to send a
 * whole screen that is the screen it sent before — some do, thirty times a
 * second — and passing that on would be megabytes a frame to redraw nothing.
 * So what FreeRDP says changed is compared with this, a square at a time, and
 * only the squares that are different go out.
 */
static uint8_t* sent_pixels = NULL;
static int sent_width = 0;
static int sent_height = 0;
static int sent_stride = 0;

/* ── the pipe ─────────────────────────────────────────────────────────────── */

static BOOL write_all(const void* data, size_t length)
{
	const uint8_t* at = (const uint8_t*)data;
	while (length > 0)
	{
		const ssize_t wrote = write(out_fd, at, length);
		if (wrote < 0)
		{
			if (errno == EINTR || errno == EAGAIN)
				continue;
			return FALSE;
		}
		at += wrote;
		length -= (size_t)wrote;
	}
	return TRUE;
}

static void put16(uint8_t* at, unsigned value)
{
	at[0] = (uint8_t)(value & 0xff);
	at[1] = (uint8_t)((value >> 8) & 0xff);
}

static void put32(uint8_t* at, uint32_t value)
{
	at[0] = (uint8_t)(value & 0xff);
	at[1] = (uint8_t)((value >> 8) & 0xff);
	at[2] = (uint8_t)((value >> 16) & 0xff);
	at[3] = (uint8_t)((value >> 24) & 0xff);
}

static unsigned get16(const uint8_t* at)
{
	return (unsigned)at[0] | ((unsigned)at[1] << 8);
}

static BOOL send_message(char type, const void* payload, uint32_t length)
{
	uint8_t head[5];
	head[0] = (uint8_t)type;
	put32(head + 1, length);
	return write_all(head, sizeof(head)) && (length == 0 || write_all(payload, length));
}

static void send_error(const char* name, const char* sentence)
{
	char text[1024];
	const int length = snprintf(text, sizeof(text), "%s\n%s", name, sentence ? sentence : "");
	(void)send_message('E', text, (uint32_t)(length < (int)sizeof(text) ? length : (int)sizeof(text) - 1));
}

/* ── what changed on the screen ───────────────────────────────────────────── */

static void mark(int x, int y, int w, int h)
{
	if (w <= 0 || h <= 0)
		return;
	if (dirty_count < MAX_DIRTY)
	{
		dirty[dirty_count++] = (Rect){ x, y, w, h };
		return;
	}
	/* Too many to keep apart: one rectangle around them all. */
	int left = x;
	int top = y;
	int right = x + w;
	int bottom = y + h;
	for (int i = 0; i < dirty_count; i++)
	{
		if (dirty[i].x < left)
			left = dirty[i].x;
		if (dirty[i].y < top)
			top = dirty[i].y;
		if (dirty[i].x + dirty[i].w > right)
			right = dirty[i].x + dirty[i].w;
		if (dirty[i].y + dirty[i].h > bottom)
			bottom = dirty[i].y + dirty[i].h;
	}
	dirty[0] = (Rect){ left, top, right - left, bottom - top };
	dirty_count = 1;
}

static BOOL remember_size(const rdpGdi* gdi)
{
	if (sent_pixels && sent_width == gdi->width && sent_height == gdi->height)
		return TRUE;
	free(sent_pixels);
	sent_width = gdi->width;
	sent_height = gdi->height;
	sent_stride = gdi->width * 4;
	/* Zeroed, where every real pixel has its fourth byte set: nothing matches until it has been sent once. */
	sent_pixels = (uint8_t*)calloc((size_t)sent_stride, (size_t)sent_height);
	return sent_pixels != NULL;
}

/* One rectangle of the screen goes out, and is remembered as sent. */
static BOOL send_rect(const rdpGdi* gdi, Rect r)
{
	const size_t size = (size_t)r.w * (size_t)r.h * 4;
	uint8_t* pixels = (uint8_t*)malloc(size);
	if (!pixels)
		return FALSE;
	for (int row = 0; row < r.h; row++)
	{
		const uint8_t* from = gdi->primary_buffer + (size_t)(r.y + row) * gdi->stride + (size_t)r.x * 4;
		uint8_t* to = pixels + (size_t)row * (size_t)r.w * 4;
		memcpy(to, from, (size_t)r.w * 4);
		/* The buffer's fourth byte is spare. A canvas reads it as how opaque the pixel is. */
		for (int col = 0; col < r.w; col++)
			to[col * 4 + 3] = 0xff;
		memcpy(sent_pixels + (size_t)(r.y + row) * (size_t)sent_stride + (size_t)r.x * 4, to, (size_t)r.w * 4);
	}
	uint8_t where[8];
	put16(where, (unsigned)r.x);
	put16(where + 2, (unsigned)r.y);
	put16(where + 4, (unsigned)r.w);
	put16(where + 6, (unsigned)r.h);
	const BOOL fine = write_all(where, sizeof(where)) && write_all(pixels, size);
	free(pixels);
	return fine;
}

/* Whether a square of the screen is, but for the spare byte, what was last sent. */
static BOOL same_as_sent(const rdpGdi* gdi, int x, int y, int w, int h)
{
	for (int row = 0; row < h; row++)
	{
		const uint8_t* now = gdi->primary_buffer + (size_t)(y + row) * gdi->stride + (size_t)x * 4;
		const uint8_t* before = sent_pixels + (size_t)(y + row) * (size_t)sent_stride + (size_t)x * 4;
		for (int col = 0; col < w; col++)
		{
			if (now[col * 4] != before[col * 4] || now[col * 4 + 1] != before[col * 4 + 1] ||
			    now[col * 4 + 2] != before[col * 4 + 2] || before[col * 4 + 3] != 0xff)
				return FALSE;
		}
	}
	return TRUE;
}

/*
 * Everything that changed since the last picture, as one message — and only
 * what changed: each rectangle FreeRDP named is walked in squares, and runs of
 * squares that differ from what was sent become the rectangles that go out.
 *
 * `*sent` says whether anything did. When nothing differed there is no
 * message, and whoever asked is still owed one.
 */
static BOOL send_picture(rdpContext* context, BOOL* sent)
{
	*sent = FALSE;
	rdpGdi* gdi = context->gdi;
	if (!gdi || !gdi->primary_buffer || dirty_count == 0)
		return TRUE;
	if (!remember_size(gdi))
		return FALSE;

	/* The list is taken and emptied: anything there is no room for this time is marked again, for the next. */
	Rect todo[MAX_DIRTY];
	const int todo_count = dirty_count;
	memcpy(todo, dirty, sizeof(Rect) * (size_t)todo_count);
	dirty_count = 0;

	static Rect out[MAX_SENT];
	int count = 0;
	uint32_t total = 2;
	BOOL full = FALSE;
	for (int i = 0; i < todo_count; i++)
	{
		Rect r = todo[i];
		if (full)
		{
			mark(r.x, r.y, r.w, r.h);
			continue;
		}
		if (r.x < 0)
		{
			r.w += r.x;
			r.x = 0;
		}
		if (r.y < 0)
		{
			r.h += r.y;
			r.y = 0;
		}
		if (r.x + r.w > gdi->width)
			r.w = gdi->width - r.x;
		if (r.y + r.h > gdi->height)
			r.h = gdi->height - r.y;
		if (r.w <= 0 || r.h <= 0)
			continue;
		/* On the grid of squares, so a square is the same square whichever rectangle it came in. */
		const int left = (r.x / TILE) * TILE;
		const int top = (r.y / TILE) * TILE;
		for (int y = top; y < r.y + r.h && !full; y += TILE)
		{
			const int th = (y + TILE > gdi->height) ? gdi->height - y : TILE;
			int run = -1;
			for (int x = left;; x += TILE)
			{
				const BOOL past = x >= r.x + r.w || x >= gdi->width;
				const int tw = (x + TILE > gdi->width) ? gdi->width - x : TILE;
				const BOOL changed = !past && !same_as_sent(gdi, x, y, tw, th);
				if (changed && run < 0)
					run = x;
				if (!changed && run >= 0)
				{
					if (count == MAX_SENT)
					{
						/* No room for more pieces: this row and what is below it wait for the next message. */
						mark(r.x, y, r.w, r.y + r.h - y);
						full = TRUE;
						break;
					}
					const int right = x > gdi->width ? gdi->width : x;
					out[count++] = (Rect){ run, y, right - run, th };
					total += 8 + (uint32_t)(right - run) * (uint32_t)th * 4;
					run = -1;
				}
				if (past)
					break;
			}
		}
	}
	if (count == 0)
		return TRUE;

	uint8_t head[5 + 2];
	head[0] = 'F';
	put32(head + 1, total);
	put16(head + 5, (unsigned)count);
	if (!write_all(head, sizeof(head)))
		return FALSE;
	for (int i = 0; i < count; i++)
	{
		if (!send_rect(gdi, out[i]))
			return FALSE;
	}
	*sent = TRUE;
	return TRUE;
}

static BOOL on_begin_paint(rdpContext* context)
{
	rdpGdi* gdi = context->gdi;
	if (gdi && gdi->primary && gdi->primary->hdc && gdi->primary->hdc->hwnd && gdi->primary->hdc->hwnd->invalid)
		gdi->primary->hdc->hwnd->invalid->null = TRUE;
	return TRUE;
}

static BOOL on_end_paint(rdpContext* context)
{
	rdpGdi* gdi = context->gdi;
	if (!gdi || !gdi->primary || !gdi->primary->hdc || !gdi->primary->hdc->hwnd)
		return TRUE;
	HGDI_WND hwnd = gdi->primary->hdc->hwnd;
	if (hwnd->invalid && !hwnd->invalid->null)
	{
		if (hwnd->ninvalid > 0 && hwnd->cinvalid)
		{
			for (int i = 0; i < hwnd->ninvalid; i++)
				mark(hwnd->cinvalid[i].x, hwnd->cinvalid[i].y, hwnd->cinvalid[i].w, hwnd->cinvalid[i].h);
		}
		else
			mark(hwnd->invalid->x, hwnd->invalid->y, hwnd->invalid->w, hwnd->invalid->h);
	}
	if (hwnd->invalid)
		hwnd->invalid->null = TRUE;
	hwnd->ninvalid = 0;

	if (owed && dirty_count > 0)
	{
		BOOL sent = FALSE;
		if (!send_picture(context, &sent))
			return FALSE;
		if (sent)
			owed = FALSE;
	}
	return TRUE;
}

static BOOL on_desktop_resize(rdpContext* context)
{
	rdpSettings* settings = context->settings;
	const UINT32 width = freerdp_settings_get_uint32(settings, FreeRDP_DesktopWidth);
	const UINT32 height = freerdp_settings_get_uint32(settings, FreeRDP_DesktopHeight);
	if (!gdi_resize(context->gdi, width, height))
		return FALSE;
	uint8_t size[4];
	put16(size, width);
	put16(size + 2, height);
	dirty_count = 0;
	mark(0, 0, (int)width, (int)height);
	return send_message('S', size, sizeof(size));
}

/* ── the clipboard ────────────────────────────────────────────────────────── */

/*
 * Text only, both ways. Remote Desktop's clipboard is a conversation: each
 * side says what kinds of thing it has, and the other asks for one when
 * somebody pastes. This side has text or nothing — what the app last said was
 * copied here — and asks for text whenever the other side says it has some.
 */
static CliprdrClientContext* clipboard = NULL;
static char* local_text = NULL;

static UINT clip_announce(CliprdrClientContext* clip)
{
	CLIPRDR_FORMAT formats[1] = { { CF_UNICODETEXT, NULL } };
	CLIPRDR_FORMAT_LIST list;
	memset(&list, 0, sizeof(list));
	list.common.msgType = CB_FORMAT_LIST;
	list.numFormats = local_text ? 1 : 0;
	list.formats = formats;
	return clip->ClientFormatList(clip, &list);
}

static UINT clip_monitor_ready(CliprdrClientContext* clip, const CLIPRDR_MONITOR_READY* ready)
{
	(void)ready;
	CLIPRDR_GENERAL_CAPABILITY_SET general;
	memset(&general, 0, sizeof(general));
	general.capabilitySetType = CB_CAPSTYPE_GENERAL;
	general.capabilitySetLength = CB_CAPSTYPE_GENERAL_LEN;
	general.version = CB_CAPS_VERSION_2;
	general.generalFlags = CB_USE_LONG_FORMAT_NAMES;
	CLIPRDR_CAPABILITIES capabilities;
	memset(&capabilities, 0, sizeof(capabilities));
	capabilities.cCapabilitiesSets = 1;
	capabilities.capabilitySets = (CLIPRDR_CAPABILITY_SET*)&general;
	const UINT rc = clip->ClientCapabilities(clip, &capabilities);
	if (rc != CHANNEL_RC_OK)
		return rc;
	return clip_announce(clip);
}

static UINT clip_server_capabilities(CliprdrClientContext* clip, const CLIPRDR_CAPABILITIES* capabilities)
{
	(void)clip;
	(void)capabilities;
	return CHANNEL_RC_OK;
}

/* The other computer says what it has on its clipboard. If there is text, it is asked for. */
static UINT clip_server_format_list(CliprdrClientContext* clip, const CLIPRDR_FORMAT_LIST* list)
{
	CLIPRDR_FORMAT_LIST_RESPONSE response;
	memset(&response, 0, sizeof(response));
	response.common.msgType = CB_FORMAT_LIST_RESPONSE;
	response.common.msgFlags = CB_RESPONSE_OK;
	const UINT rc = clip->ClientFormatListResponse(clip, &response);
	if (rc != CHANNEL_RC_OK)
		return rc;
	for (UINT32 i = 0; i < list->numFormats; i++)
	{
		if (list->formats[i].formatId == CF_UNICODETEXT)
		{
			CLIPRDR_FORMAT_DATA_REQUEST request;
			memset(&request, 0, sizeof(request));
			request.common.msgType = CB_FORMAT_DATA_REQUEST;
			request.requestedFormatId = CF_UNICODETEXT;
			return clip->ClientFormatDataRequest(clip, &request);
		}
	}
	return CHANNEL_RC_OK;
}

static UINT clip_server_format_list_response(CliprdrClientContext* clip, const CLIPRDR_FORMAT_LIST_RESPONSE* response)
{
	(void)clip;
	(void)response;
	return CHANNEL_RC_OK;
}

/* Somebody pasted on the other computer: it asks for the text this one announced. */
static UINT clip_server_data_request(CliprdrClientContext* clip, const CLIPRDR_FORMAT_DATA_REQUEST* request)
{
	CLIPRDR_FORMAT_DATA_RESPONSE response;
	memset(&response, 0, sizeof(response));
	response.common.msgType = CB_FORMAT_DATA_RESPONSE;
	response.common.msgFlags = CB_RESPONSE_FAIL;
	WCHAR* wide = NULL;
	if (request->requestedFormatId == CF_UNICODETEXT && local_text)
	{
		size_t units = 0;
		wide = ConvertUtf8ToWCharAlloc(local_text, &units);
		if (wide)
		{
			response.common.msgFlags = CB_RESPONSE_OK;
			response.common.dataLen = (UINT32)((units + 1) * sizeof(WCHAR));
			response.requestedFormatData = (const BYTE*)wide;
		}
	}
	const UINT rc = clip->ClientFormatDataResponse(clip, &response);
	free(wide);
	return rc;
}

/* The text that was asked for, on its way to the app. */
static UINT clip_server_data_response(CliprdrClientContext* clip, const CLIPRDR_FORMAT_DATA_RESPONSE* response)
{
	(void)clip;
	if (!(response->common.msgFlags & CB_RESPONSE_OK) || !response->requestedFormatData)
		return CHANNEL_RC_OK;
	const WCHAR* wide = (const WCHAR*)response->requestedFormatData;
	size_t units = response->common.dataLen / sizeof(WCHAR);
	while (units > 0 && wide[units - 1] == 0)
		units--;
	if (units == 0 || units > MAX_MESSAGE / 4)
		return CHANNEL_RC_OK;
	size_t length = 0;
	char* text = ConvertWCharNToUtf8Alloc(wide, units, &length);
	if (text)
	{
		(void)send_message('C', text, (uint32_t)length);
		free(text);
	}
	return CHANNEL_RC_OK;
}

/* ── signing in, and who is on the other end ──────────────────────────────── */

/*
 * A Remote Desktop server almost always shows a certificate it made itself, so
 * no authority vouches for it. What can be known is whether it is the same one
 * as last time: the app remembers the first it sees for a computer and says so
 * here, and a different one ends the connection instead of being talked to.
 */
static DWORD on_verify_certificate(freerdp* instance, const char* host, UINT16 port, const char* common_name,
                                   const char* subject, const char* issuer, const char* fingerprint, DWORD flags)
{
	(void)instance;
	(void)host;
	(void)port;
	(void)common_name;
	(void)subject;
	(void)issuer;
	(void)flags;
	snprintf(seen_fingerprint, sizeof(seen_fingerprint), "%s", fingerprint ? fingerprint : "");
	if (expected_fingerprint[0] && strcmp(expected_fingerprint, seen_fingerprint) != 0)
	{
		certificate_changed = TRUE;
		return 0;
	}
	/* For this connection only: what is remembered is the app's to remember, not a file of FreeRDP's. */
	return 2;
}

static DWORD on_verify_changed_certificate(freerdp* instance, const char* host, UINT16 port, const char* common_name,
                                           const char* subject, const char* issuer, const char* new_fingerprint,
                                           const char* old_subject, const char* old_issuer,
                                           const char* old_fingerprint, DWORD flags)
{
	(void)old_subject;
	(void)old_issuer;
	(void)old_fingerprint;
	return on_verify_certificate(instance, host, port, common_name, subject, issuer, new_fingerprint, flags);
}

/* Asked when the name and password were not enough. There is nobody here to ask: the app does that. */
static BOOL on_authenticate(freerdp* instance, char** username, char** password, char** domain, rdp_auth_reason reason)
{
	(void)instance;
	(void)username;
	(void)password;
	(void)domain;
	(void)reason;
	credentials_refused = TRUE;
	return FALSE;
}

static void on_channel_connected(void* context, const ChannelConnectedEventArgs* e)
{
	if (strcmp(e->name, CLIPRDR_SVC_CHANNEL_NAME) == 0)
	{
		clipboard = (CliprdrClientContext*)e->pInterface;
		clipboard->custom = context;
		clipboard->MonitorReady = clip_monitor_ready;
		clipboard->ServerCapabilities = clip_server_capabilities;
		clipboard->ServerFormatList = clip_server_format_list;
		clipboard->ServerFormatListResponse = clip_server_format_list_response;
		clipboard->ServerFormatDataRequest = clip_server_data_request;
		clipboard->ServerFormatDataResponse = clip_server_data_response;
		return;
	}
	freerdp_client_OnChannelConnectedEventHandler(context, e);
}

static void on_channel_disconnected(void* context, const ChannelDisconnectedEventArgs* e)
{
	if (strcmp(e->name, CLIPRDR_SVC_CHANNEL_NAME) == 0)
	{
		clipboard = NULL;
		return;
	}
	freerdp_client_OnChannelDisconnectedEventHandler(context, e);
}

static BOOL on_pre_connect(freerdp* instance)
{
	rdpContext* context = instance->context;
	if (PubSub_SubscribeChannelConnected(context->pubSub, on_channel_connected) < 0)
		return FALSE;
	if (PubSub_SubscribeChannelDisconnected(context->pubSub, on_channel_disconnected) < 0)
		return FALSE;
	return TRUE;
}

static BOOL on_post_connect(freerdp* instance)
{
	/* Red, green, blue and a spare byte, in that order in memory: what a canvas takes as it comes. */
	if (!gdi_init(instance, PIXEL_FORMAT_RGBX32))
		return FALSE;
	rdpUpdate* update = instance->context->update;
	update->BeginPaint = on_begin_paint;
	update->EndPaint = on_end_paint;
	update->DesktopResize = on_desktop_resize;
	return TRUE;
}

static void on_post_disconnect(freerdp* instance)
{
	if (!instance || !instance->context)
		return;
	PubSub_UnsubscribeChannelConnected(instance->context->pubSub, on_channel_connected);
	PubSub_UnsubscribeChannelDisconnected(instance->context->pubSub, on_channel_disconnected);
	gdi_free(instance);
}

static BOOL client_new(freerdp* instance, rdpContext* context)
{
	(void)context;
	instance->PreConnect = on_pre_connect;
	instance->PostConnect = on_post_connect;
	instance->PostDisconnect = on_post_disconnect;
	instance->VerifyCertificateEx = on_verify_certificate;
	instance->VerifyChangedCertificateEx = on_verify_changed_certificate;
	instance->AuthenticateEx = on_authenticate;
	return TRUE;
}

static void client_free(freerdp* instance, rdpContext* context)
{
	(void)instance;
	(void)context;
}

static int client_start(rdpContext* context)
{
	(void)context;
	return 0;
}

static int client_stop(rdpContext* context)
{
	(void)context;
	return 0;
}

static BOOL global_init(void)
{
	return TRUE;
}

static void global_uninit(void)
{
}

/* ── what the app says ────────────────────────────────────────────────────── */

static uint8_t inbox[MAX_MESSAGE + 5];
static size_t inbox_length = 0;

/* One message is handled. FALSE ends the connection. */
static BOOL handle(rdpContext* context, char type, const uint8_t* payload, uint32_t length)
{
	rdpInput* input = context->input;
	switch (type)
	{
		case 'r':
			if (length >= 1 && payload[0] == 0 && context->gdi)
			{
				/* The whole screen, whatever was sent before: nothing is remembered as sent. */
				dirty_count = 0;
				mark(0, 0, context->gdi->width, context->gdi->height);
				if (sent_pixels)
					memset(sent_pixels, 0, (size_t)sent_stride * (size_t)sent_height);
			}
			{
				BOOL sent = FALSE;
				if (!send_picture(context, &sent))
					return FALSE;
				/* Nothing was different: whoever asked is told as soon as something is. */
				owed = !sent;
			}
			return TRUE;
		case 'm':
			if (length >= 6)
				(void)freerdp_input_send_mouse_event(input, (UINT16)get16(payload), (UINT16)get16(payload + 2),
				                                     (UINT16)get16(payload + 4));
			return TRUE;
		case 's':
			if (length >= 3)
				(void)freerdp_input_send_keyboard_event(input, (UINT16)get16(payload), payload[2]);
			return TRUE;
		case 'u':
			if (length >= 4)
				(void)freerdp_input_send_unicode_keyboard_event(input, (UINT16)get16(payload),
				                                                (UINT16)get16(payload + 2));
			return TRUE;
		case 'x':
		{
			/* What was copied on this computer: kept, and the other is told there is text to be had. */
			char* text = (char*)malloc((size_t)length + 1);
			if (!text)
				return TRUE;
			memcpy(text, payload, length);
			text[length] = '\0';
			free(local_text);
			local_text = text;
			if (clipboard)
				(void)clip_announce(clipboard);
			return TRUE;
		}
		case 'q':
			return FALSE;
		default:
			return TRUE;
	}
}

/* Whatever has arrived is read and handled. FALSE when the app has gone, or said to stop. */
static BOOL read_inbox(rdpContext* context)
{
	for (;;)
	{
		const ssize_t got = read(STDIN_FILENO, inbox + inbox_length, sizeof(inbox) - inbox_length);
		if (got == 0)
			return FALSE;
		if (got < 0)
		{
			if (errno == EINTR)
				continue;
			if (errno == EAGAIN || errno == EWOULDBLOCK)
				break;
			return FALSE;
		}
		inbox_length += (size_t)got;
		size_t at = 0;
		while (inbox_length - at >= 5)
		{
			const uint32_t length = (uint32_t)inbox[at + 1] | ((uint32_t)inbox[at + 2] << 8) |
			                        ((uint32_t)inbox[at + 3] << 16) | ((uint32_t)inbox[at + 4] << 24);
			if (length > MAX_MESSAGE)
				return FALSE;
			if (inbox_length - at < 5 + (size_t)length)
				break;
			if (!handle(context, (char)inbox[at], inbox + at + 5, length))
				return FALSE;
			at += 5 + (size_t)length;
		}
		memmove(inbox, inbox + at, inbox_length - at);
		inbox_length -= at;
	}
	return TRUE;
}

static BOOL read_exactly(void* into, size_t length)
{
	uint8_t* at = (uint8_t*)into;
	while (length > 0)
	{
		const ssize_t got = read(STDIN_FILENO, at, length);
		if (got == 0)
			return FALSE;
		if (got < 0)
		{
			if (errno == EINTR)
				continue;
			return FALSE;
		}
		at += got;
		length -= (size_t)got;
	}
	return TRUE;
}

/* A string out of the connect message: a 16-bit length and that many bytes. */
static BOOL take_string(const uint8_t** at, const uint8_t* end, char* into, size_t room)
{
	if (end - *at < 2)
		return FALSE;
	const unsigned length = get16(*at);
	*at += 2;
	if ((size_t)(end - *at) < length || length >= room)
		return FALSE;
	memcpy(into, *at, length);
	into[length] = '\0';
	*at += length;
	return TRUE;
}

static BOOL set(rdpSettings* settings, FreeRDP_Settings_Keys_Bool key, BOOL value)
{
	return freerdp_settings_set_bool(settings, key, value);
}

int main(void)
{
	/*
	 * FreeRDP writes what it has to say to standard output. The pipe to the app
	 * is moved out of its way first, and everything it prints goes to standard
	 * error instead, where it is a log and not a corrupted picture.
	 */
	out_fd = dup(STDOUT_FILENO);
	if (out_fd < 0 || dup2(STDERR_FILENO, STDOUT_FILENO) < 0)
		return 2;
	WLog_SetLogLevel(WLog_GetRoot(), WLOG_WARN);

	uint8_t head[5];
	if (!read_exactly(head, sizeof(head)) || head[0] != 'c')
		return 2;
	const uint32_t length = (uint32_t)head[1] | ((uint32_t)head[2] << 8) | ((uint32_t)head[3] << 16) |
	                        ((uint32_t)head[4] << 24);
	if (length > 8192)
		return 2;
	uint8_t message[8192];
	if (!read_exactly(message, length))
		return 2;

	char host[512];
	char username[512];
	char domain[512];
	char password[1024];
	const uint8_t* at = message;
	const uint8_t* end = message + length;
	if (!take_string(&at, end, host, sizeof(host)) || !take_string(&at, end, username, sizeof(username)) ||
	    !take_string(&at, end, domain, sizeof(domain)) || !take_string(&at, end, password, sizeof(password)) ||
	    !take_string(&at, end, expected_fingerprint, sizeof(expected_fingerprint)) || end - at < 6)
	{
		send_error("BAD_REQUEST", "The app asked for a connection in words this helper does not understand.");
		return 2;
	}
	const unsigned port = get16(at);
	const unsigned width = get16(at + 2);
	const unsigned height = get16(at + 4);
	memset(message, 0, sizeof(message));

	RDP_CLIENT_ENTRY_POINTS entry;
	memset(&entry, 0, sizeof(entry));
	entry.Version = RDP_CLIENT_INTERFACE_VERSION;
	entry.Size = sizeof(RDP_CLIENT_ENTRY_POINTS_V1);
	entry.GlobalInit = global_init;
	entry.GlobalUninit = global_uninit;
	entry.ContextSize = sizeof(HelperContext);
	entry.ClientNew = client_new;
	entry.ClientFree = client_free;
	entry.ClientStart = client_start;
	entry.ClientStop = client_stop;

	rdpContext* context = freerdp_client_context_new(&entry);
	if (!context)
	{
		send_error("NO_CONTEXT", "Remote Desktop could not be started on this computer.");
		return 2;
	}
	rdpSettings* settings = context->settings;
	/*
	 * A Mac decodes H.264 itself, so FreeRDP is built with it there and nowhere else.
	 * RC_RDP_NO_H264 is for finding out whether a wrong picture is the decoder's doing.
	 */
#ifdef __APPLE__
	const BOOL h264 = getenv("RC_RDP_NO_H264") == NULL;
#else
	const BOOL h264 = FALSE;
#endif
	BOOL fine = freerdp_settings_set_string(settings, FreeRDP_ServerHostname, host) &&
	            freerdp_settings_set_uint32(settings, FreeRDP_ServerPort, port) &&
	            freerdp_settings_set_string(settings, FreeRDP_Username, username) &&
	            freerdp_settings_set_string(settings, FreeRDP_Password, password) &&
	            (domain[0] == '\0' || freerdp_settings_set_string(settings, FreeRDP_Domain, domain)) &&
	            freerdp_settings_set_uint32(settings, FreeRDP_DesktopWidth, width) &&
	            freerdp_settings_set_uint32(settings, FreeRDP_DesktopHeight, height) &&
	            freerdp_settings_set_uint32(settings, FreeRDP_ColorDepth, 32) &&
	            freerdp_settings_set_uint32(settings, FreeRDP_TcpConnectTimeout, 8000) &&
	            freerdp_settings_set_uint32(settings, FreeRDP_ConnectionType, CONNECTION_TYPE_LAN) &&
	            /*
	             * The graphics pipeline, which GNOME's server will not talk without — in the codecs
	             * built in here. H.264 is one of them where the system decodes it itself: a screen
	             * that scrolls is a third of the bytes and more than twice the pictures a second.
	             */
	            set(settings, FreeRDP_SupportGraphicsPipeline, TRUE) && set(settings, FreeRDP_GfxProgressive, TRUE) &&
	            set(settings, FreeRDP_GfxProgressiveV2, TRUE) && set(settings, FreeRDP_GfxH264, h264) &&
	            set(settings, FreeRDP_GfxAVC444, h264) && set(settings, FreeRDP_GfxAVC444v2, h264) &&
	            set(settings, FreeRDP_RemoteFxCodec, TRUE) && set(settings, FreeRDP_NSCodec, TRUE) &&
	            set(settings, FreeRDP_FastPathOutput, TRUE) && set(settings, FreeRDP_SupportDynamicChannels, TRUE) &&
	            /*
	             * A screen, its keyboard and text on the clipboard — and nothing else of this
	             * computer: no sound, no drives, no printers. Whether the clipboard is really
	             * shared is the app's decision; this only carries what it is given.
	             */
	            set(settings, FreeRDP_AudioPlayback, FALSE) && set(settings, FreeRDP_AudioCapture, FALSE) &&
	            set(settings, FreeRDP_RedirectClipboard, TRUE) && set(settings, FreeRDP_DeviceRedirection, FALSE) &&
	            set(settings, FreeRDP_RedirectDrives, FALSE) && set(settings, FreeRDP_RedirectPrinters, FALSE) &&
	            set(settings, FreeRDP_RedirectSmartCards, FALSE) && set(settings, FreeRDP_AutoReconnectionEnabled, FALSE) &&
	            /* The fingerprint, not the whole certificate: that is what the app remembers. */
	            set(settings, FreeRDP_CertificateCallbackPreferPEM, FALSE);
	memset(password, 0, sizeof(password));
	if (!fine)
	{
		send_error("BAD_SETTINGS", "Remote Desktop could not be set up for that computer.");
		freerdp_client_context_free(context);
		return 2;
	}

	int rc = 1;
	freerdp* instance = context->instance;
	if (freerdp_client_start(context) != 0 || !freerdp_connect(instance))
	{
		const UINT32 code = freerdp_get_last_error(context);
		if (certificate_changed)
			send_error("CERTIFICATE_CHANGED", seen_fingerprint);
		else if (credentials_refused)
			send_error("AUTHENTICATION_FAILED", "The user name or password was not accepted.");
		else
			send_error(freerdp_get_last_error_name(code), freerdp_get_last_error_string(code));
		goto done;
	}
	connected = TRUE;

	{
		const size_t print = strlen(seen_fingerprint);
		uint8_t ready[6 + sizeof(seen_fingerprint)];
		put16(ready, (unsigned)context->gdi->width);
		put16(ready + 2, (unsigned)context->gdi->height);
		put16(ready + 4, freerdp_settings_get_bool(settings, FreeRDP_UnicodeInput) ? 1u : 0u);
		memcpy(ready + 6, seen_fingerprint, print);
		if (!send_message('R', ready, (uint32_t)(6 + print)))
			goto done;
	}

	if (fcntl(STDIN_FILENO, F_SETFL, fcntl(STDIN_FILENO, F_GETFL) | O_NONBLOCK) < 0)
		goto done;
	{
		HANDLE inbox_event = CreateFileDescriptorEventA(NULL, FALSE, FALSE, STDIN_FILENO, WINPR_FD_READ);
		if (!inbox_event)
			goto done;
		BOOL asked_to_stop = FALSE;
		while (!freerdp_shall_disconnect_context(context))
		{
			HANDLE handles[MAXIMUM_WAIT_OBJECTS];
			handles[0] = inbox_event;
			const DWORD count = freerdp_get_event_handles(context, &handles[1], MAXIMUM_WAIT_OBJECTS - 1);
			if (count == 0)
				break;
			if (WaitForMultipleObjects(count + 1, handles, FALSE, INFINITE) == WAIT_FAILED)
				break;
			if (!read_inbox(context))
			{
				asked_to_stop = TRUE;
				break;
			}
			if (!freerdp_check_event_handles(context))
				break;
		}
		(void)CloseHandle(inbox_event);
		if (asked_to_stop)
			rc = 0;
		else
		{
			const UINT32 code = freerdp_get_last_error(context);
			send_error(code == FREERDP_ERROR_SUCCESS ? "DISCONNECTED" : freerdp_get_last_error_name(code),
			           code == FREERDP_ERROR_SUCCESS ? "The other computer closed the connection."
			                                         : freerdp_get_last_error_string(code));
		}
	}

done:
	if (connected)
		(void)freerdp_disconnect(instance);
	(void)freerdp_client_stop(context);
	freerdp_client_context_free(context);
	return rc;
}
