/* Test-only observer: reconstruct the client's actual VT output, not a raw
 * substring match that mistakes a partially redrawn screen for a full frame. */
#include <ghostty/vt.h>
#include <stdlib.h>

typedef struct {
    GhosttyTerminal terminal;
    GhosttyFormatter formatter;
} Observer;

void observer_free(Observer *observer) {
    if (!observer) return;
    if (observer->formatter) ghostty_formatter_free(observer->formatter);
    if (observer->terminal) ghostty_terminal_free(observer->terminal);
    free(observer);
}

Observer *observer_new(unsigned short cols, unsigned short rows) {
    Observer *observer = calloc(1, sizeof(*observer));
    if (!observer) return NULL;
    GhosttyFormatterTerminalOptions options = {
        .size = sizeof(options),
        .emit = GHOSTTY_FORMATTER_FORMAT_PLAIN,
        .trim = true,
        .extra = {
            .size = sizeof(GhosttyFormatterTerminalExtra),
            .screen = {.size = sizeof(GhosttyFormatterScreenExtra)},
        },
    };
    if (ghostty_terminal_new(NULL, &observer->terminal, cols, rows) != GHOSTTY_SUCCESS ||
        ghostty_formatter_terminal_new(NULL, &observer->formatter, observer->terminal,
                                       options) != GHOSTTY_SUCCESS) {
        observer_free(observer);
        return NULL;
    }
    return observer;
}

void observer_feed(Observer *observer, const unsigned char *bytes, size_t len) {
    ghostty_terminal_vt_write(observer->terminal, bytes, len);
}

int observer_text(Observer *observer, unsigned char *bytes, size_t capacity, size_t *len) {
    return ghostty_formatter_format_buf(observer->formatter, bytes, capacity, len);
}
