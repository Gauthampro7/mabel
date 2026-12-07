/*
 * FormulaWall — Ultra-optimized native GTK4 + OpenGL ES 3.0 / GL 3.3 live educational wallpaper renderer
 *
 * Optimization architecture:
 *  - Zero GJS/WebKit/GStreamer runtime overhead; compiled C11 (-O3 -flto).
 *  - Formula typography card is rasterized ONCE on CPU per formula/resize via PangoCairo,
 *    uploaded once as GL_TEXTURE_2D (shader swizzles BGRA->RGBA: zero CPU byte-swap).
 *  - All 6 mathematical/scientific live visualizers execute 100% on the GPU in a single
 *    fullscreen-triangle fragment shader pass (1 draw call, 0 VBOs, 0 CPU geometry loops).
 *  - Pausing removes the GTK frame-clock tick callback entirely -> 0.00% CPU, 0 wakeups/sec.
 *  - Stdin line protocol over private pipe; EOF terminates cleanly with zero orphan risk.
 */

#define _GNU_SOURCE
#include <gtk/gtk.h>
#include <epoxy/gl.h>
#include <cairo.h>
#include <pango/pangocairo.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <malloc.h>

#define MAX_FORMULAS 2048
#define MAX_MONITORS 8

typedef struct {
    char *topic;
    int   mode;
    float accent[3];
    char *title;
    char *formula;
    char *variables;
    char *intuition;
} Formula;

typedef struct AppState AppState;

typedef struct {
    AppState   *app;
    int         index;
    GtkWidget  *window;
    GtkWidget  *gl_area;
    GdkMonitor *monitor;
    gulong      monitor_sig;

    GLuint      program;
    GLuint      vao;
    GLuint      card_tex;
    GLint       u_time;
    GLint       u_res;
    GLint       u_mode;
    GLint       u_accent;
    GLint       u_fade;
    GLint       u_has_card;
    GLint       u_card_tex;
    GLint       u_card_rect;

    int         tex_w;
    int         tex_h;
    int         fbo_w;
    int         fbo_h;
    int         last_phys_w;
    int         last_phys_h;
    float       card_rect[4]; /* normalized (x0, y0, w, h) in top-down UV */
    int         rendered_formula_idx;
    gboolean    rendered_pinned;
    gboolean    card_dirty;
    gboolean    gl_ready;

    gboolean    playing;
    guint       tick_id;
    gint64      last_render_us;
    gint64      last_tick_us;
    double      anim_time;
    double      fade_alpha;
} MonitorView;

struct AppState {
    GtkApplication *gtk_app;
    gboolean        preview_mode;
    int             target_fps;       /* 0 = static, 20, 30, 60 */
    int             rotate_seconds;   /* 0 = manual */
    gboolean        pinned;
    char            topic_filter[32]; /* "all", "math", "physics", or any custom topic */
    char            deck_path[1024];

    Formula         formulas[MAX_FORMULAS];
    int             formula_count;
    int             filtered[MAX_FORMULAS];
    int             filtered_count;
    int             current_pos;      /* index into filtered[] */

    MonitorView    *views[MAX_MONITORS];
    int             view_count;

    guint           rotate_timer_id;
    GIOChannel     *stdin_chan;
    guint           stdin_watch_id;
};

/* ============================================================================
 * GLSL Shaders (compatible with both OpenGL 3.3 Core & OpenGL ES 3.0)
 * ============================================================================ */

static const char *VERT_BODY =
    "out vec2 v_uv;\n"
    "void main() {\n"
    "    vec2 p = vec2((gl_VertexID == 1) ? 3.0 : -1.0,\n"
    "                  (gl_VertexID == 2) ? 3.0 : -1.0);\n"
    "    v_uv = p * 0.5 + 0.5;\n"
    "    gl_Position = vec4(p, 0.0, 1.0);\n"
    "}\n";

static const char *FRAG_BODY =
    "in vec2 v_uv;\n"
    "out vec4 fragColor;\n"
    "uniform float u_time;\n"
    "uniform vec2  u_res;\n"
    "uniform int   u_mode;\n"
    "uniform vec3  u_accent;\n"
    "uniform float u_fade;\n"
    "uniform int   u_has_card;\n"
    "uniform sampler2D u_card_tex;\n"
    "uniform vec4  u_card_rect;\n"
    "\n"
    "const float PI = 3.14159265359;\n"
    "const float TAU = 6.28318530718;\n"
    "\n"
    "float glow(float d, float w, float intensity) {\n"
    "    return intensity * exp(-(d * d) / (w * w));\n"
    "}\n"
    "\n"
    "/* Mode 0: Euler unit circle + harmonic sine projection */\n"
    "vec3 viz_euler(vec2 p, float t, vec3 acc) {\n"
    "    vec3 c = vec3(0.0);\n"
    "    vec2 center = vec2(-0.78, 0.0);\n"
    "    float R = 0.34;\n"
    "    float theta = t * 0.85;\n"
    "    vec2 tip = center + R * vec2(cos(theta), sin(theta));\n"
    "\n"
    "    /* Unit circle */\n"
    "    float d_circ = abs(length(p - center) - R);\n"
    "    c += acc * glow(d_circ, 0.008, 0.45);\n"
    "\n"
    "    /* Radius vector segment */\n"
    "    vec2 pa = p - center, ba = tip - center;\n"
    "    float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);\n"
    "    float d_rad = length(pa - ba * h);\n"
    "    c += acc * glow(d_rad, 0.009, 0.65);\n"
    "\n"
    "    /* Projection line from tip to wave origin */\n"
    "    float wave_x0 = -0.32;\n"
    "    vec2 proj_end = vec2(wave_x0, tip.y);\n"
    "    vec2 pb = p - tip, bc = proj_end - tip;\n"
    "    float hp = clamp(dot(pb, bc) / max(dot(bc, bc), 1e-5), 0.0, 1.0);\n"
    "    float d_proj = length(pb - bc * hp);\n"
    "    c += vec3(0.65, 0.78, 1.0) * glow(d_proj, 0.005, 0.35);\n"
    "\n"
    "    /* Glowing phase dot */\n"
    "    c += mix(acc, vec3(1.0), 0.5) * glow(length(p - tip), 0.024, 1.1);\n"
    "\n"
    "    /* Traveling sine + 3rd harmonic wave to the right */\n"
    "    if (p.x >= wave_x0) {\n"
    "        float x = (p.x - wave_x0) * 3.8;\n"
    "        float y1 = R * sin(theta - x);\n"
    "        float y2 = R * (0.78 * sin(theta - x) + 0.22 * sin(3.0 * (theta - x)));\n"
    "        float fade_x = smoothstep(1.6, 0.2, p.x - wave_x0);\n"
    "        c += acc * glow(abs(p.y - y1), 0.011, 0.62) * fade_x;\n"
    "        c += mix(acc, vec3(0.95, 0.65, 1.0), 0.45) * glow(abs(p.y - y2), 0.016, 0.26) * fade_x;\n"
    "    }\n"
    "    return c;\n"
    "}\n"
    "\n"
    "/* Mode 1: Dual-source 2D wave interference */\n"
    "vec3 viz_waves(vec2 p, float t, vec3 acc) {\n"
    "    vec2 s1 = vec2(-0.58, 0.26 * sin(t * 0.35));\n"
    "    vec2 s2 = vec2( 0.58, -0.26 * sin(t * 0.35));\n"
    "    float r1 = length(p - s1);\n"
    "    float r2 = length(p - s2);\n"
    "    float w1 = sin(16.0 * r1 - t * 2.2) / (1.0 + 1.4 * r1);\n"
    "    float w2 = sin(16.0 * r2 - t * 2.2) / (1.0 + 1.4 * r2);\n"
    "    float sum = (w1 + w2) * 0.5;\n"
    "    float crest = smoothstep(0.15, 0.85, abs(sum));\n"
    "    vec3 col = mix(acc * 0.35, mix(acc, vec3(0.85, 0.92, 1.0), 0.35), crest) * (0.38 * crest);\n"
    "    col += acc * glow(r1, 0.035, 0.55) + acc * glow(r2, 0.035, 0.55);\n"
    "    return col;\n"
    "}\n"
    "\n"
    "/* Mode 2: Eigen / vector field streamlines & dipole contours */\n"
    "vec3 viz_field(vec2 p, float t, vec3 acc) {\n"
    "    vec2 q1 = vec2(-0.62, 0.08 * sin(t * 0.4));\n"
    "    vec2 q2 = vec2( 0.62, -0.08 * sin(t * 0.4));\n"
    "    vec2 d1 = p - q1, d2 = p - q2;\n"
    "    float a1 = atan(d1.y, d1.x);\n"
    "    float a2 = atan(d2.y, d2.x);\n"
    "    float psi = a1 - a2;\n"
    "    float phi = log(max(length(d1), 0.02)) - log(max(length(d2), 0.02));\n"
    "    float lines = abs(sin(psi * 6.0));\n"
    "    float equipot = abs(sin(phi * 5.0 - t * 0.9));\n"
    "    float s_line = smoothstep(0.12, 0.0, lines);\n"
    "    float s_flow = smoothstep(0.22, 0.0, equipot) * (0.45 + 0.55 * s_line);\n"
    "    float mask = smoothstep(1.9, 0.25, length(p));\n"
    "    vec3 col = acc * (0.28 * s_line + 0.32 * s_flow) * mask;\n"
    "    col += acc * glow(length(d1), 0.04, 0.6) + mix(acc, vec3(0.5, 0.85, 1.0), 0.5) * glow(length(d2), 0.04, 0.6);\n"
    "    return col;\n"
    "}\n"
    "\n"
    "/* Mode 3: Big-O complexity curves + sweeping n(t) cursor */\n"
    "vec3 viz_bigo(vec2 p, float t, vec3 acc) {\n"
    "    vec3 c = vec3(0.0);\n"
    "    /* Map screen into x in [0, 1], y in [0, 1] with padding */\n"
    "    vec2 g = vec2((p.x + 1.35) / 2.7, (p.y + 0.72) / 1.44);\n"
    "    if (g.x < 0.0 || g.x > 1.0 || g.y < -0.1 || g.y > 1.1) return c;\n"
    "    float x = g.x;\n"
    "    float y_o1    = 0.08;\n"
    "    float y_olog  = 0.08 + 0.16 * log(1.0 + x * 12.0) / log(13.0);\n"
    "    float y_on    = 0.08 + 0.44 * x;\n"
    "    float y_onlog = 0.08 + 0.68 * x * log(1.0 + x * 8.0) / log(9.0);\n"
    "    float y_on2   = 0.08 + 0.90 * x * x;\n"
    "\n"
    "    c += vec3(0.45, 0.88, 0.65) * glow(abs(g.y - y_o1),    0.008, 0.38);\n"
    "    c += acc                    * glow(abs(g.y - y_olog),  0.009, 0.48);\n"
    "    c += vec3(0.48, 0.76, 0.98) * glow(abs(g.y - y_on),    0.009, 0.45);\n"
    "    c += vec3(0.92, 0.74, 0.42) * glow(abs(g.y - y_onlog), 0.010, 0.42);\n"
    "    c += vec3(0.96, 0.45, 0.52) * glow(abs(g.y - y_on2),   0.010, 0.44);\n"
    "\n"
    "    /* Sweeping cursor n(t) */\n"
    "    float nx = fract(t * 0.085);\n"
    "    float cursor_x = glow(abs(g.x - nx), 0.006, 0.22);\n"
    "    c += acc * cursor_x;\n"
    "    float ny = 0.08 + 0.68 * nx * log(1.0 + nx * 8.0) / log(9.0);\n"
    "    c += mix(acc, vec3(1.0), 0.5) * glow(length(g - vec2(nx, ny)), 0.022, 0.9);\n"
    "    return c;\n"
    "}\n"
    "\n"
    "/* Mode 4: Gaussian / Bayesian distribution evolution */\n"
    "vec3 viz_gaussian(vec2 p, float t, vec3 acc) {\n"
    "    vec3 c = vec3(0.0);\n"
    "    float base_y = -0.58;\n"
    "    float y = p.y - base_y;\n"
    "    /* Prior curve */\n"
    "    float mu1 = -0.35 + 0.12 * sin(t * 0.45);\n"
    "    float s1  = 0.44 + 0.06 * cos(t * 0.35);\n"
    "    float g1  = 0.72 * exp(-0.5 * pow((p.x - mu1) / s1, 2.0));\n"
    "    /* Posterior curve */\n"
    "    float mu2 = 0.25 + 0.20 * sin(t * 0.55 + 1.2);\n"
    "    float s2  = 0.26 + 0.05 * sin(t * 0.40);\n"
    "    float g2  = 0.95 * exp(-0.5 * pow((p.x - mu2) / s2, 2.0));\n"
    "\n"
    "    if (y > 0.0 && y < g1) c += vec3(0.45, 0.68, 0.98) * (0.09 * (y / max(g1, 0.01)));\n"
    "    if (y > 0.0 && y < g2) c += acc * (0.14 * (y / max(g2, 0.01)));\n"
    "\n"
    "    c += vec3(0.48, 0.72, 0.98) * glow(abs(y - g1), 0.012, 0.45);\n"
    "    c += acc                    * glow(abs(y - g2), 0.012, 0.72);\n"
    "    c += acc * glow(abs(p.x - mu2), 0.005, 0.18) * smoothstep(g2 + 0.05, g2 - 0.02, y) * step(0.0, y);\n"
    "    return c;\n"
    "}\n"
    "\n"
    "/* Mode 5: Lissajous / orbital harmonic phase portrait */\n"
    "vec3 viz_orbit(vec2 p, float t, vec3 acc) {\n"
    "    vec3 c = vec3(0.0);\n"
    "    float min_d = 10.0;\n"
    "    float phase = t * 0.32;\n"
    "    const int N = 48;\n"
    "    for (int i = 0; i < N; i++) {\n"
    "        float a = float(i) * (TAU / float(N));\n"
    "        vec2 q = vec2(1.05 * sin(3.0 * a + phase), 0.62 * sin(2.0 * a));\n"
    "        min_d = min(min_d, length(p - q));\n"
    "    }\n"
    "    c += acc * glow(min_d, 0.024, 0.55);\n"
    "    /* Moving phase particle */\n"
    "    float a0 = t * 0.65;\n"
    "    vec2 head = vec2(1.05 * sin(3.0 * a0 + phase), 0.62 * sin(2.0 * a0));\n"
    "    c += mix(acc, vec3(1.0), 0.55) * glow(length(p - head), 0.032, 1.15);\n"
    "    /* Faint concentric energy rings */\n"
    "    float r = length(p * vec2(0.82, 1.0));\n"
    "    float rings = abs(sin(r * 14.0 - t * 0.3));\n"
    "    c += acc * smoothstep(0.04, 0.0, rings) * 0.06 * smoothstep(1.4, 0.2, r);\n"
    "    return c;\n"
    "}\n"
    "\n"
    "void main() {\n"
    "    /* Aspect-corrected coordinates: y in [-1, 1], x in [-aspect, aspect] */\n"
    "    float aspect = u_res.x / max(u_res.y, 1.0);\n"
    "    vec2 p = (v_uv * 2.0 - 1.0) * vec2(aspect, 1.0);\n"
    "\n"
    "    /* Deep obsidian/Tokyo-Night ambient gradient */\n"
    "    vec3 bg_top = vec3(0.043, 0.055, 0.082);\n"
    "    vec3 bg_bot = vec3(0.067, 0.082, 0.125);\n"
    "    vec3 col = mix(bg_bot, bg_top, v_uv.y);\n"
    "    col += u_accent * (0.055 * exp(-0.55 * dot(p, p)));\n"
    "\n"
    "    /* Subtle mathematical coordinate grid */\n"
    "    vec2 grid_uv = p * 5.0;\n"
    "    vec2 gdist = abs(fract(grid_uv - 0.5) - 0.5);\n"
    "    float minor_line = smoothstep(0.025, 0.0, min(gdist.x, gdist.y));\n"
    "    float axis_line  = smoothstep(0.0045, 0.0, min(abs(p.x), abs(p.y)));\n"
    "    col += vec3(0.14, 0.18, 0.28) * (0.20 * minor_line + 0.35 * axis_line);\n"
    "\n"
    "    /* Domain-matched GPU visualization */\n"
    "    vec3 viz = vec3(0.0);\n"
    "    if      (u_mode == 0) viz = viz_euler(p, u_time, u_accent);\n"
    "    else if (u_mode == 1) viz = viz_waves(p, u_time, u_accent);\n"
    "    else if (u_mode == 2) viz = viz_field(p, u_time, u_accent);\n"
    "    else if (u_mode == 3) viz = viz_bigo(p, u_time, u_accent);\n"
    "    else if (u_mode == 4) viz = viz_gaussian(p, u_time, u_accent);\n"
    "    else                  viz = viz_orbit(p, u_time, u_accent);\n"
    "    col += viz * u_fade;\n"
    "\n"
    "    /* Subtle vignette */\n"
    "    float vig = 1.0 - 0.26 * dot(v_uv - 0.5, v_uv - 0.5) * 2.2;\n"
    "    col *= clamp(vig, 0.65, 1.0);\n"
    "\n"
    "    /* Composite compact pre-rendered HiDPI formula card (zero wasted full-screen texture sampling!) */\n"
    "    if (u_has_card == 1) {\n"
    "        vec2 top_uv = vec2(v_uv.x, 1.0 - v_uv.y);\n"
    "        vec2 local_uv = (top_uv - u_card_rect.xy) / u_card_rect.zw;\n"
    "        if (local_uv.x >= 0.0 && local_uv.x <= 1.0 && local_uv.y >= 0.0 && local_uv.y <= 1.0) {\n"
    "            vec4 card = texture(u_card_tex, local_uv).bgra;\n"
    "            card *= u_fade;\n"
    "            col = col * (1.0 - card.a) + card.rgb;\n"
    "        }\n"
    "    }\n"
    "\n"
    "    fragColor = vec4(col, 1.0);\n"
    "}\n";

/* ============================================================================
 * Formula Deck Loading & Filtering
 * ============================================================================ */

static void parse_hex_color(const char *hex, float out[3]) {
    unsigned int r = 0x7a, g = 0xa2, b = 0xf7;
    if (hex && hex[0] == '#' && strlen(hex) >= 7) {
        sscanf(hex + 1, "%2x%2x%2x", &r, &g, &b);
    }
    out[0] = (float)r / 255.0f;
    out[1] = (float)g / 255.0f;
    out[2] = (float)b / 255.0f;
}

static void free_formulas(AppState *app) {
    for (int i = 0; i < app->formula_count; i++) {
        free(app->formulas[i].topic);
        free(app->formulas[i].title);
        free(app->formulas[i].formula);
        free(app->formulas[i].variables);
        free(app->formulas[i].intuition);
    }
    app->formula_count = 0;
}

static void rebuild_filter(AppState *app) {
    app->filtered_count = 0;
    gboolean all = (strcmp(app->topic_filter, "all") == 0 || app->topic_filter[0] == '\0');
    for (int i = 0; i < app->formula_count; i++) {
        if (all || strcmp(app->formulas[i].topic, app->topic_filter) == 0) {
            app->filtered[app->filtered_count++] = i;
        }
    }
    if (app->filtered_count == 0 && app->formula_count > 0) {
        for (int i = 0; i < app->formula_count; i++)
            app->filtered[app->filtered_count++] = i;
    }
    if (app->current_pos >= app->filtered_count)
        app->current_pos = 0;
}

static void load_deck(AppState *app) {
    free_formulas(app);
    FILE *fp = fopen(app->deck_path, "r");
    if (!fp) {
        /* Built-in fallback if config file is missing */
        Formula *f = &app->formulas[app->formula_count++];
        f->topic = strdup("math");
        f->mode = 0;
        parse_hex_color("#7aa2f7", f->accent);
        f->title = strdup("Euler's Identity");
        f->formula = strdup("e<sup>iπ</sup> + 1 = 0");
        f->variables = strdup("e ≈ 2.71828 · i = √−1 · π ≈ 3.14159");
        f->intuition = strdup("Unifies analysis, algebra, geometry, and arithmetic in one half-turn rotation.");
        rebuild_filter(app);
        return;
    }

    char line[4096];
    while (fgets(line, sizeof(line), fp) && app->formula_count < MAX_FORMULAS) {
        size_t len = strlen(line);
        while (len > 0 && (line[len - 1] == '\n' || line[len - 1] == '\r'))
            line[--len] = '\0';
        if (len == 0 || line[0] == '#')
            continue;

        char *cols[7] = {0};
        int c = 0;
        char *p = line;
        cols[c++] = p;
        while (*p && c < 7) {
            if (*p == '\t') {
                *p = '\0';
                cols[c++] = p + 1;
            }
            p++;
        }
        if (c < 7)
            continue;

        Formula *f = &app->formulas[app->formula_count++];
        f->topic = strdup(cols[0]);
        f->mode = atoi(cols[1]);
        parse_hex_color(cols[2], f->accent);
        f->title = strdup(cols[3]);
        f->formula = strdup(cols[4]);
        f->variables = strdup(cols[5]);
        f->intuition = strdup(cols[6]);
    }
    fclose(fp);
    rebuild_filter(app);
}

static const Formula *current_formula(AppState *app, int *out_idx) {
    if (app->filtered_count == 0)
        return NULL;
    int idx = app->filtered[app->current_pos % app->filtered_count];
    if (out_idx) *out_idx = idx;
    return &app->formulas[idx];
}

static void emit_status(AppState *app) {
    int idx = 0;
    const Formula *f = current_formula(app, &idx);
    if (!f) return;
    fprintf(stdout, "CURRENT\t%d\t%d\t%s\t%s\t%d\n",
            app->current_pos + 1, app->filtered_count,
            f->topic, f->title, app->pinned ? 1 : 0);
    fflush(stdout);
}

static const char *topic_display_name(const char *t, char *buf, size_t buf_sz) {
    if (!t || t[0] == '\0')        return "STUDY FOCUS";
    if (strcmp(t, "math") == 0)    return "MATHEMATICS";
    if (strcmp(t, "physics") == 0) return "PHYSICS";
    if (strcmp(t, "cs") == 0)      return "COMPUTER SCIENCE";
    if (strcmp(t, "stats") == 0)   return "PROBABILITY · STATS · ML";
    size_t i = 0;
    for (; t[i] != '\0' && i + 1 < buf_sz; i++) {
        unsigned char ch = (unsigned char)t[i];
        buf[i] = (ch >= 'a' && ch <= 'z') ? (char)(ch - 'a' + 'A') : (char)ch;
    }
    buf[i] = '\0';
    return buf;
}

/* ============================================================================
 * One-Shot HiDPI PangoCairo Formula Card Renderer (0 CPU cost per frame!)
 * ============================================================================ */

static void draw_rounded_rect(cairo_t *cr, double x, double y, double w, double h, double r) {
    double d = M_PI / 180.0;
    cairo_new_sub_path(cr);
    cairo_arc(cr, x + w - r, y + r,     r, -90 * d,   0 * d);
    cairo_arc(cr, x + w - r, y + h - r, r,   0 * d,  90 * d);
    cairo_arc(cr, x + r,     y + h - r, r,  90 * d, 180 * d);
    cairo_arc(cr, x + r,     y + r,     r, 180 * d, 270 * d);
    cairo_close_path(cr);
}

static size_t measure_visible_chars(const char *markup) {
    if (!markup) return 0;
    char *plain = NULL;
    if (pango_parse_markup(markup, -1, 0, NULL, &plain, NULL, NULL) && plain) {
        size_t len = (size_t)g_utf8_strlen(plain, -1);
        g_free(plain);
        return len;
    }
    return (size_t)g_utf8_strlen(markup, -1);
}

static void set_layout_markup_safe(PangoLayout *layout, const char *markup) {
    if (!markup) {
        pango_layout_set_attributes(layout, NULL);
        pango_layout_set_text(layout, "", -1);
        return;
    }
    GError *err = NULL;
    PangoAttrList *attrs = NULL;
    char *plain = NULL;
    if (pango_parse_markup(markup, -1, 0, &attrs, &plain, NULL, &err)) {
        pango_layout_set_text(layout, plain, -1);
        pango_layout_set_attributes(layout, attrs);
        if (attrs) pango_attr_list_unref(attrs);
        g_free(plain);
    } else {
        fprintf(stderr, "[formulawall] Pango markup warning: %s (text: %.80s)\n",
                err ? err->message : "invalid markup", markup);
        if (err) g_error_free(err);
        pango_layout_set_attributes(layout, NULL);
        pango_layout_set_text(layout, markup, -1);
    }
}

typedef struct {
    PangoLayout *l_badge;
    PangoLayout *l_title;
    PangoLayout *l_form;
    PangoLayout *l_vars;
    PangoLayout *l_intui;
    double s;
    double card_w;
    double card_h;
    double pad_x;
    double pad_y;
    double gap1;
    double gap2;
    double gap3;
    double gap4;
    int bh, th, fh, vh, ih;
} CardLayout;

static void apply_layout_font(PangoLayout *layout, const char *family_style, double px) {
    char font_buf[128];
    snprintf(font_buf, sizeof(font_buf), "%s %.1fpx", family_style, px);
    PangoFontDescription *fd = pango_font_description_from_string(font_buf);
    pango_layout_set_font_description(layout, fd);
    pango_font_description_free(fd);
}

static void build_card_layout(cairo_t *cr, const AppState *app, const Formula *f,
                              int phys_w, int phys_h, CardLayout *cl) {
    memset(cl, 0, sizeof(*cl));

    /* Responsive scale relative to 1080p; works identically for 1920x1080 and 3072x1920 FBOs */
    double s = fmin((double)phys_w / 1920.0, (double)phys_h / 1080.0);
    if (s < 0.55) s = 0.55;

    double card_w  = fmin(phys_w * 0.70, 1240.0 * s);
    double pad_x   = 52.0 * s;
    double pad_y   = 38.0 * s;
    double inner_w = card_w - 2.0 * pad_x;
    int inner_w_pango = (int)(inner_w * PANGO_SCALE);

    cl->s      = s;
    cl->card_w = card_w;
    cl->pad_x  = pad_x;
    cl->pad_y  = pad_y;
    cl->gap1   = 14.0 * s;
    cl->gap2   = 32.0 * s;
    cl->gap3   = 24.0 * s;
    cl->gap4   = 18.0 * s;

    cl->l_badge = pango_cairo_create_layout(cr);
    cl->l_title = pango_cairo_create_layout(cr);
    cl->l_form  = pango_cairo_create_layout(cr);
    cl->l_vars  = pango_cairo_create_layout(cr);
    cl->l_intui = pango_cairo_create_layout(cr);

    char topic_buf[64];
    char badge_txt[256];
    int idx_width = (app->filtered_count >= 100) ? 3 : 2;
    snprintf(badge_txt, sizeof(badge_txt), "%s   ·   %0*d / %0*d%s",
             topic_display_name(f->topic, topic_buf, sizeof(topic_buf)),
             idx_width, app->current_pos + 1,
             idx_width, app->filtered_count,
             app->pinned ? "   ·   PINNED" : "");
    apply_layout_font(cl->l_badge, "JetBrains Mono Bold", 15.0 * s);
    pango_layout_set_width(cl->l_badge, inner_w_pango);
    pango_layout_set_wrap(cl->l_badge, PANGO_WRAP_WORD_CHAR);
    pango_layout_set_text(cl->l_badge, badge_txt, -1);

    apply_layout_font(cl->l_title, "Sans Bold", 28.0 * s);
    pango_layout_set_width(cl->l_title, inner_w_pango);
    pango_layout_set_wrap(cl->l_title, PANGO_WRAP_WORD_CHAR);
    pango_layout_set_text(cl->l_title, f->title, -1);

    /* Dynamic formula / formal-definition typography based on visible character count */
    size_t vlen = measure_visible_chars(f->formula);
    double fsize;
    if      (vlen <= 24) fsize = 48.0;
    else if (vlen <= 38) fsize = 42.0;
    else if (vlen <= 56) fsize = 35.0;
    else if (vlen <= 78) fsize = 29.0;
    else if (vlen <= 102) fsize = 25.0;
    else                 fsize = 22.0;

    pango_layout_set_width(cl->l_form, inner_w_pango);
    pango_layout_set_wrap(cl->l_form, PANGO_WRAP_WORD_CHAR);
    pango_layout_set_alignment(cl->l_form, PANGO_ALIGN_CENTER);
    pango_layout_set_spacing(cl->l_form, (int)(5.0 * s * PANGO_SCALE));
    set_layout_markup_safe(cl->l_form, f->formula);

    int fw = 0, fh = 0;
    double max_form_h = phys_h * 0.28;
    for (int iter = 0; iter < 16; iter++) {
        apply_layout_font(cl->l_form, "JetBrains Mono Medium", fsize * s);
        pango_layout_get_pixel_size(cl->l_form, &fw, &fh);
        int lines = pango_layout_get_line_count(cl->l_form);
        gboolean too_wide   = (fw > (int)ceil(inner_w) + 1);
        gboolean too_tall   = ((double)fh > max_form_h);
        gboolean wrap_short = (vlen <= 34 && lines > 1 && fsize > 30.0);
        gboolean too_many   = (lines > 3 && fsize > 18.0);
        if (!too_wide && !too_tall && !wrap_short && !too_many)
            break;
        if (fsize <= 16.5)
            break;
        fsize -= 2.0;
    }

    double vars_size  = 17.5;
    double intui_size = 20.5;
    pango_layout_set_width(cl->l_vars, inner_w_pango);
    pango_layout_set_wrap(cl->l_vars, PANGO_WRAP_WORD_CHAR);
    pango_layout_set_alignment(cl->l_vars, PANGO_ALIGN_CENTER);
    pango_layout_set_spacing(cl->l_vars, (int)(3.0 * s * PANGO_SCALE));
    set_layout_markup_safe(cl->l_vars, f->variables);

    pango_layout_set_width(cl->l_intui, inner_w_pango);
    pango_layout_set_wrap(cl->l_intui, PANGO_WRAP_WORD_CHAR);
    pango_layout_set_alignment(cl->l_intui, PANGO_ALIGN_CENTER);
    pango_layout_set_spacing(cl->l_intui, (int)(3.5 * s * PANGO_SCALE));
    set_layout_markup_safe(cl->l_intui, f->intuition);

    int bw = 0, tw = 0, vw = 0, iw = 0;
    double max_card_h = phys_h * 0.80;
    for (int iter = 0; iter < 8; iter++) {
        apply_layout_font(cl->l_vars,  "JetBrains Mono", vars_size * s);
        apply_layout_font(cl->l_intui, "Sans",           intui_size * s);
        pango_layout_get_pixel_size(cl->l_badge, &bw, &cl->bh);
        pango_layout_get_pixel_size(cl->l_title, &tw, &cl->th);
        pango_layout_get_pixel_size(cl->l_form,  &fw, &cl->fh);
        pango_layout_get_pixel_size(cl->l_vars,  &vw, &cl->vh);
        pango_layout_get_pixel_size(cl->l_intui, &iw, &cl->ih);

        cl->card_h = cl->pad_y * 2.0 + cl->bh + cl->gap1 + cl->th + cl->gap2
                   + cl->fh + cl->gap3 + cl->vh + cl->gap4 + cl->ih;
        if (cl->card_h <= max_card_h)
            break;

        /* Gently tighten typography and vertical rhythm to guarantee zero clipping */
        if (fsize > 16.5) {
            fsize = fmax(16.5, fsize - 2.0);
            apply_layout_font(cl->l_form, "JetBrains Mono Medium", fsize * s);
        }
        vars_size  = fmax(14.0, vars_size - 1.0);
        intui_size = fmax(16.0, intui_size - 1.0);
        cl->pad_y *= 0.92;
        cl->gap1  *= 0.90;
        cl->gap2  *= 0.90;
        cl->gap3  *= 0.90;
        cl->gap4  *= 0.90;
    }
    (void)bw; (void)tw; (void)vw; (void)iw;
}

static void draw_card_on_cairo(cairo_t *cr, const Formula *f, const CardLayout *cl,
                               double cx, double cy, double bg_alpha_top, double bg_alpha_bot) {
    double s      = cl->s;
    double card_w = cl->card_w;
    double card_h = cl->card_h;
    double pad_x  = cl->pad_x;

    /* Soft outer shadow */
    draw_rounded_rect(cr, cx - 2.0 * s, cy + 8.0 * s, card_w + 4.0 * s, card_h + 6.0 * s, 24.0 * s);
    cairo_set_source_rgba(cr, 0.0, 0.0, 0.0, 0.34);
    cairo_fill(cr);

    /* Frosted dark slate card background */
    draw_rounded_rect(cr, cx, cy, card_w, card_h, 22.0 * s);
    cairo_pattern_t *grad = cairo_pattern_create_linear(cx, cy, cx, cy + card_h);
    cairo_pattern_add_color_stop_rgba(grad, 0.0, 0.055, 0.070, 0.110, bg_alpha_top);
    cairo_pattern_add_color_stop_rgba(grad, 1.0, 0.038, 0.048, 0.078, bg_alpha_bot);
    cairo_set_source(cr, grad);
    cairo_fill_preserve(cr);
    cairo_pattern_destroy(grad);

    /* Crisp hairline accent border */
    cairo_set_source_rgba(cr, f->accent[0], f->accent[1], f->accent[2], 0.36);
    cairo_set_line_width(cr, 1.6 * s);
    cairo_stroke(cr);

    /* Top accent highlight bar */
    draw_rounded_rect(cr, cx + pad_x, cy, 84.0 * s, 3.5 * s, 2.0 * s);
    cairo_set_source_rgba(cr, f->accent[0], f->accent[1], f->accent[2], 0.92);
    cairo_fill(cr);

    double y = cy + cl->pad_y;

    cairo_set_source_rgba(cr, f->accent[0], f->accent[1], f->accent[2], 0.95);
    cairo_move_to(cr, cx + pad_x, y);
    pango_cairo_show_layout(cr, cl->l_badge);
    y += cl->bh + cl->gap1;

    cairo_set_source_rgba(cr, 0.92, 0.94, 0.98, 0.96);
    cairo_move_to(cr, cx + pad_x, y);
    pango_cairo_show_layout(cr, cl->l_title);
    y += cl->th + cl->gap2 * 0.50;

    cairo_set_source_rgba(cr, f->accent[0], f->accent[1], f->accent[2], 0.18);
    cairo_set_line_width(cr, 1.0 * s);
    cairo_move_to(cr, cx + pad_x, y);
    cairo_line_to(cr, cx + card_w - pad_x, y);
    cairo_stroke(cr);
    y += cl->gap2 * 0.50;

    double fbox_pad = 14.0 * s;
    draw_rounded_rect(cr, cx + pad_x * 0.78, y - fbox_pad * 0.65,
                      card_w - pad_x * 1.56, cl->fh + fbox_pad * 1.30, 14.0 * s);
    cairo_set_source_rgba(cr, f->accent[0], f->accent[1], f->accent[2], 0.085);
    cairo_fill(cr);

    cairo_set_source_rgba(cr, 0.98, 0.99, 1.0, 1.0);
    cairo_move_to(cr, cx + pad_x, y);
    pango_cairo_show_layout(cr, cl->l_form);
    y += cl->fh + cl->gap3;

    cairo_set_source_rgba(cr, 0.66, 0.73, 0.85, 0.92);
    cairo_move_to(cr, cx + pad_x, y);
    pango_cairo_show_layout(cr, cl->l_vars);
    y += cl->vh + cl->gap4;

    cairo_set_source_rgba(cr, 0.82, 0.86, 0.93, 0.90);
    cairo_move_to(cr, cx + pad_x, y);
    pango_cairo_show_layout(cr, cl->l_intui);
}

static void free_card_layout(CardLayout *cl) {
    if (cl->l_badge) g_object_unref(cl->l_badge);
    if (cl->l_title) g_object_unref(cl->l_title);
    if (cl->l_form)  g_object_unref(cl->l_form);
    if (cl->l_vars)  g_object_unref(cl->l_vars);
    if (cl->l_intui) g_object_unref(cl->l_intui);
}

static void upload_card_texture(MonitorView *mv, int phys_w, int phys_h) {
    if (phys_w < 64 || phys_h < 64)
        return;

    int f_idx = -1;
    const Formula *f = current_formula(mv->app, &f_idx);
    if (!f)
        return;

    /* Measure text extents on a tiny 1x1 scratch surface first so we only allocate
     * the exact compact card bounding box instead of a full-screen 4K/1080p surface! */
    cairo_surface_t *meas_surf = cairo_image_surface_create(CAIRO_FORMAT_ARGB32, 1, 1);
    cairo_t *meas_cr = cairo_create(meas_surf);

    CardLayout cl;
    build_card_layout(meas_cr, mv->app, f, phys_w, phys_h, &cl);

    double margin = ceil(16.0 * cl.s);
    int surf_w = (int)ceil(cl.card_w + 2.0 * margin);
    int surf_h = (int)ceil(cl.card_h + 2.0 * margin);
    if (surf_w > phys_w) surf_w = phys_w;
    if (surf_h > phys_h) surf_h = phys_h;

    cairo_surface_t *surf = cairo_image_surface_create(CAIRO_FORMAT_ARGB32, surf_w, surf_h);
    cairo_t *cr = cairo_create(surf);
    cairo_set_operator(cr, CAIRO_OPERATOR_CLEAR);
    cairo_paint(cr);
    cairo_set_operator(cr, CAIRO_OPERATOR_OVER);

    draw_card_on_cairo(cr, f, &cl, margin, margin, 0.78, 0.84);
    cairo_surface_flush(surf);

    /* Upload compact card texture to GPU (reuses texture storage when dimensions match) */
    if (mv->card_tex == 0)
        glGenTextures(1, &mv->card_tex);
    glBindTexture(GL_TEXTURE_2D, mv->card_tex);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    glPixelStorei(GL_UNPACK_ALIGNMENT, 4);
    if (mv->tex_w == surf_w && mv->tex_h == surf_h) {
        glTexSubImage2D(GL_TEXTURE_2D, 0, 0, 0, surf_w, surf_h,
                        GL_RGBA, GL_UNSIGNED_BYTE, cairo_image_surface_get_data(surf));
    } else {
        glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, surf_w, surf_h, 0,
                     GL_RGBA, GL_UNSIGNED_BYTE, cairo_image_surface_get_data(surf));
    }
    glBindTexture(GL_TEXTURE_2D, 0);

    double screen_x = (phys_w - surf_w) * 0.5;
    double screen_y = (phys_h - surf_h) * 0.46;
    mv->card_rect[0] = (float)(screen_x / (double)phys_w);
    mv->card_rect[1] = (float)(screen_y / (double)phys_h);
    mv->card_rect[2] = (float)((double)surf_w / (double)phys_w);
    mv->card_rect[3] = (float)((double)surf_h / (double)phys_h);

    mv->tex_w = surf_w;
    mv->tex_h = surf_h;
    mv->last_phys_w = phys_w;
    mv->last_phys_h = phys_h;
    mv->rendered_formula_idx = f_idx;
    mv->rendered_pinned = mv->app->pinned;
    mv->card_dirty = FALSE;

    free_card_layout(&cl);
    cairo_destroy(cr);
    cairo_surface_destroy(surf);
    cairo_destroy(meas_cr);
    cairo_surface_destroy(meas_surf);
    malloc_trim(0);
}

/* ============================================================================
 * OpenGL Setup & Render Callback
 * ============================================================================ */

static GLuint compile_shader(GLenum type, const char *header, const char *body) {
    GLuint s = glCreateShader(type);
    const char *srcs[2] = { header, body };
    glShaderSource(s, 2, srcs, NULL);
    glCompileShader(s);
    GLint ok = 0;
    glGetShaderiv(s, GL_COMPILE_STATUS, &ok);
    if (!ok) {
        char log[1024];
        glGetShaderInfoLog(s, sizeof(log), NULL, log);
        fprintf(stderr, "[formulawall] shader compile error: %s\n", log);
        glDeleteShader(s);
        return 0;
    }
    return s;
}

static void on_gl_realize(GtkGLArea *area, gpointer user_data) {
    MonitorView *mv = user_data;
    gtk_gl_area_make_current(area);
    if (gtk_gl_area_get_error(area) != NULL)
        return;

    GdkGLContext *ctx = gtk_gl_area_get_context(area);
    gboolean use_es = ctx ? gdk_gl_context_get_use_es(ctx) : FALSE;
    const char *hdr = use_es
        ? "#version 300 es\nprecision highp float;\n"
        : "#version 330 core\n";

    GLuint vs = compile_shader(GL_VERTEX_SHADER, hdr, VERT_BODY);
    GLuint fs = compile_shader(GL_FRAGMENT_SHADER, hdr, FRAG_BODY);
    if (!vs || !fs)
        return;

    mv->program = glCreateProgram();
    glAttachShader(mv->program, vs);
    glAttachShader(mv->program, fs);
    glLinkProgram(mv->program);
    glDeleteShader(vs);
    glDeleteShader(fs);

    GLint ok = 0;
    glGetProgramiv(mv->program, GL_LINK_STATUS, &ok);
    if (!ok) {
        char log[1024];
        glGetProgramInfoLog(mv->program, sizeof(log), NULL, log);
        fprintf(stderr, "[formulawall] program link error: %s\n", log);
        glDeleteProgram(mv->program);
        mv->program = 0;
        return;
    }

    glGenVertexArrays(1, &mv->vao);
    mv->u_time     = glGetUniformLocation(mv->program, "u_time");
    mv->u_res      = glGetUniformLocation(mv->program, "u_res");
    mv->u_mode     = glGetUniformLocation(mv->program, "u_mode");
    mv->u_accent   = glGetUniformLocation(mv->program, "u_accent");
    mv->u_fade     = glGetUniformLocation(mv->program, "u_fade");
    mv->u_has_card  = glGetUniformLocation(mv->program, "u_has_card");
    mv->u_card_tex  = glGetUniformLocation(mv->program, "u_card_tex");
    mv->u_card_rect = glGetUniformLocation(mv->program, "u_card_rect");
    mv->gl_ready   = TRUE;
    mv->card_dirty = TRUE;
    gtk_gl_area_queue_render(area);
}

static void on_gl_unrealize(GtkGLArea *area, gpointer user_data) {
    MonitorView *mv = user_data;
    gtk_gl_area_make_current(area);
    if (gtk_gl_area_get_error(area) != NULL)
        return;
    if (mv->card_tex) { glDeleteTextures(1, &mv->card_tex); mv->card_tex = 0; }
    if (mv->vao)      { glDeleteVertexArrays(1, &mv->vao);  mv->vao = 0; }
    if (mv->program)  { glDeleteProgram(mv->program);       mv->program = 0; }
    mv->gl_ready = FALSE;
}

static void on_gl_resize(GtkGLArea *area, gint width, gint height, gpointer user_data) {
    (void)area;
    MonitorView *mv = user_data;
    if (width > 0 && height > 0) {
        mv->fbo_w = width;
        mv->fbo_h = height;
        mv->card_dirty = TRUE;
        fprintf(stderr, "[formulawall] monitor %d gl resize: fbo=%dx%d widget=%dx%d\n",
                mv->index, width, height,
                gtk_widget_get_width(GTK_WIDGET(area)),
                gtk_widget_get_height(GTK_WIDGET(area)));
    }
}

static gboolean on_gl_render(GtkGLArea *area, GdkGLContext *ctx, gpointer user_data) {
    (void)ctx;
    MonitorView *mv = user_data;
    if (!mv->gl_ready || !mv->program)
        return TRUE;

    /* ALWAYS use the exact FBO backing dimensions reported by GtkGLArea (via resize or
     * current GL_VIEWPORT) — critical on Wayland fractional scaling (e.g., 1.25x uses a 2x FBO). */
    int phys_w = mv->fbo_w;
    int phys_h = mv->fbo_h;
    if (phys_w <= 0 || phys_h <= 0) {
        GLint vp[4] = {0, 0, 0, 0};
        glGetIntegerv(GL_VIEWPORT, vp);
        phys_w = vp[2];
        phys_h = vp[3];
    }
    if (phys_w <= 0 || phys_h <= 0) {
        int scale = gtk_widget_get_scale_factor(GTK_WIDGET(area));
        phys_w = gtk_widget_get_width(GTK_WIDGET(area)) * scale;
        phys_h = gtk_widget_get_height(GTK_WIDGET(area)) * scale;
    }
    if (phys_w <= 0 || phys_h <= 0)
        return TRUE;

    int f_idx = -1;
    const Formula *f = current_formula(mv->app, &f_idx);
    if (f && (mv->card_dirty || mv->last_phys_w != phys_w || mv->last_phys_h != phys_h ||
              mv->rendered_formula_idx != f_idx || mv->rendered_pinned != mv->app->pinned)) {
        upload_card_texture(mv, phys_w, phys_h);
    }

    glViewport(0, 0, phys_w, phys_h);
    glUseProgram(mv->program);
    glUniform1f(mv->u_time, (float)mv->anim_time);
    glUniform2f(mv->u_res, (float)phys_w, (float)phys_h);
    glUniform1i(mv->u_mode, f ? f->mode : 0);
    if (f)
        glUniform3f(mv->u_accent, f->accent[0], f->accent[1], f->accent[2]);
    else
        glUniform3f(mv->u_accent, 0.48f, 0.64f, 0.97f);
    glUniform1f(mv->u_fade, (float)mv->fade_alpha);

    if (mv->card_tex) {
        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, mv->card_tex);
        glUniform1i(mv->u_card_tex, 0);
        glUniform1i(mv->u_has_card, 1);
        glUniform4fv(mv->u_card_rect, 1, mv->card_rect);
    } else {
        glUniform1i(mv->u_has_card, 0);
    }

    glBindVertexArray(mv->vao);
    glDrawArrays(GL_TRIANGLES, 0, 3);
    glBindVertexArray(0);
    glBindTexture(GL_TEXTURE_2D, 0);
    return TRUE;
}

/* ============================================================================
 * Frame-Clock Tick Management (0.00% CPU when paused!)
 * ============================================================================ */

static gboolean on_tick(GtkWidget *widget, GdkFrameClock *clock, gpointer user_data) {
    MonitorView *mv = user_data;
    if (!mv->playing || mv->app->target_fps <= 0) {
        mv->tick_id = 0;
        return G_SOURCE_REMOVE;
    }

    gint64 now_us = gdk_frame_clock_get_frame_time(clock);
    gint64 min_interval = (1000000 / mv->app->target_fps) - 1000;
    if (mv->last_render_us != 0 && (now_us - mv->last_render_us) < min_interval)
        return G_SOURCE_CONTINUE;

    if (mv->last_tick_us != 0) {
        double dt = (double)(now_us - mv->last_tick_us) / 1e6;
        if (dt > 0.0 && dt < 0.25) {
            mv->anim_time += dt;
            if (mv->fade_alpha < 1.0) {
                mv->fade_alpha += dt * 2.4;
                if (mv->fade_alpha > 1.0) mv->fade_alpha = 1.0;
            }
        }
    }
    mv->last_tick_us = now_us;
    mv->last_render_us = now_us;
    gtk_gl_area_queue_render(GTK_GL_AREA(widget));
    return G_SOURCE_CONTINUE;
}

static void update_view_tick(MonitorView *mv) {
    gboolean want = mv->playing && mv->app->target_fps > 0;
    if (want && mv->tick_id == 0) {
        mv->last_tick_us = 0;
        mv->last_render_us = 0;
        mv->tick_id = gtk_widget_add_tick_callback(mv->gl_area, on_tick, mv, NULL);
    } else if (!want && mv->tick_id != 0) {
        gtk_widget_remove_tick_callback(mv->gl_area, mv->tick_id);
        mv->tick_id = 0;
    }
}

static void mark_all_cards_dirty(AppState *app, gboolean fade) {
    for (int i = 0; i < app->view_count; i++) {
        MonitorView *mv = app->views[i];
        mv->card_dirty = TRUE;
        mv->fade_alpha = (fade && app->target_fps > 0 && mv->playing) ? 0.15 : 1.0;
        gtk_gl_area_queue_render(GTK_GL_AREA(mv->gl_area));
    }
    emit_status(app);
}

/* ============================================================================
 * Monitor Geometry Tracking (Mabel work-area pitfall fix)
 * ============================================================================ */

static void fit_monitor(MonitorView *mv) {
    if (!mv->monitor || mv->app->preview_mode)
        return;
    GdkRectangle geo;
    gdk_monitor_get_geometry(mv->monitor, &geo);
    fprintf(stderr, "[formulawall] monitor %d enter/geo: logical=%dx%d scale=%d\n",
            mv->index, geo.width, geo.height, gdk_monitor_get_scale_factor(mv->monitor));
    gtk_widget_set_size_request(mv->gl_area, geo.width, geo.height);
    gtk_window_set_default_size(GTK_WINDOW(mv->window), geo.width, geo.height);
    mv->card_dirty = TRUE;
    gtk_gl_area_queue_render(GTK_GL_AREA(mv->gl_area));
}

static void on_monitor_geometry(GObject *obj, GParamSpec *pspec, gpointer user_data) {
    (void)obj; (void)pspec;
    fit_monitor(user_data);
}

static void follow_monitor(MonitorView *mv, GdkMonitor *mon) {
    if (mv->monitor && mv->monitor_sig) {
        g_signal_handler_disconnect(mv->monitor, mv->monitor_sig);
        mv->monitor_sig = 0;
    }
    mv->monitor = mon;
    if (mon) {
        mv->monitor_sig = g_signal_connect(mon, "notify::geometry",
                                           G_CALLBACK(on_monitor_geometry), mv);
        fit_monitor(mv);
    }
}

static void on_enter_monitor(GdkSurface *surf, GdkMonitor *mon, gpointer user_data) {
    (void)surf;
    follow_monitor(user_data, mon);
}

static void on_window_realize(GtkWidget *win, gpointer user_data) {
    MonitorView *mv = user_data;
    GdkSurface *surf = gtk_native_get_surface(GTK_NATIVE(win));
    if (surf && !mv->app->preview_mode)
        g_signal_connect(surf, "enter-monitor", G_CALLBACK(on_enter_monitor), mv);
}

static void on_window_map(GtkWidget *win, gpointer user_data) {
    MonitorView *mv = user_data;
    if (!mv->app->preview_mode) {
        GdkSurface *surf = gtk_native_get_surface(GTK_NATIVE(win));
        if (surf) {
            cairo_region_t *empty = cairo_region_create();
            gdk_surface_set_input_region(surf, empty);
            cairo_region_destroy(empty);
        }
    }
}

/* Preview mode keyboard shortcuts */
static gboolean on_preview_key(GtkEventControllerKey *ctrl, guint keyval,
                               guint keycode, GdkModifierType state, gpointer user_data) {
    (void)ctrl; (void)keycode; (void)state;
    AppState *app = user_data;
    if (keyval == GDK_KEY_Escape || keyval == GDK_KEY_q || keyval == GDK_KEY_Q) {
        g_application_quit(G_APPLICATION(app->gtk_app));
        return TRUE;
    } else if (keyval == GDK_KEY_Right || keyval == GDK_KEY_space || keyval == GDK_KEY_n) {
        if (app->filtered_count > 0)
            app->current_pos = (app->current_pos + 1) % app->filtered_count;
        mark_all_cards_dirty(app, TRUE);
        return TRUE;
    } else if (keyval == GDK_KEY_Left || keyval == GDK_KEY_b) {
        if (app->filtered_count > 0)
            app->current_pos = (app->current_pos - 1 + app->filtered_count) % app->filtered_count;
        mark_all_cards_dirty(app, TRUE);
        return TRUE;
    } else if (keyval == GDK_KEY_p || keyval == GDK_KEY_P) {
        for (int i = 0; i < app->view_count; i++) {
            app->views[i]->playing = !app->views[i]->playing;
            update_view_tick(app->views[i]);
        }
        return TRUE;
    } else if (keyval == GDK_KEY_f || keyval == GDK_KEY_F) {
        app->target_fps = (app->target_fps == 30) ? 60 : (app->target_fps == 60) ? 0 : 30;
        for (int i = 0; i < app->view_count; i++)
            update_view_tick(app->views[i]);
        return TRUE;
    }
    return FALSE;
}

static MonitorView *create_view(AppState *app, int index) {
    MonitorView *mv = g_new0(MonitorView, 1);
    mv->app = app;
    mv->index = index;
    mv->rendered_formula_idx = -1;
    mv->card_dirty = TRUE;
    mv->fade_alpha = 1.0;
    mv->playing = app->preview_mode ? TRUE : FALSE;

    mv->gl_area = gtk_gl_area_new();
    gtk_gl_area_set_auto_render(GTK_GL_AREA(mv->gl_area), FALSE);
    gtk_gl_area_set_has_depth_buffer(GTK_GL_AREA(mv->gl_area), FALSE);
    gtk_gl_area_set_has_stencil_buffer(GTK_GL_AREA(mv->gl_area), FALSE);
    gtk_widget_set_hexpand(mv->gl_area, TRUE);
    gtk_widget_set_vexpand(mv->gl_area, TRUE);
    gtk_widget_set_can_focus(mv->gl_area, FALSE);
    gtk_widget_set_focusable(mv->gl_area, FALSE);

    g_signal_connect(mv->gl_area, "realize",   G_CALLBACK(on_gl_realize),   mv);
    g_signal_connect(mv->gl_area, "unrealize", G_CALLBACK(on_gl_unrealize), mv);
    g_signal_connect(mv->gl_area, "resize",    G_CALLBACK(on_gl_resize),    mv);
    g_signal_connect(mv->gl_area, "render",    G_CALLBACK(on_gl_render),    mv);

    mv->window = gtk_application_window_new(app->gtk_app);
    char title[64];
    if (app->preview_mode) {
        snprintf(title, sizeof(title), "FormulaWall Preview (←/→ Next · P Pause · F FPS · Q Quit)");
        gtk_window_set_decorated(GTK_WINDOW(mv->window), TRUE);
        gtk_window_set_default_size(GTK_WINDOW(mv->window), 1280, 720);
        GtkEventController *keys = gtk_event_controller_key_new();
        g_signal_connect(keys, "key-pressed", G_CALLBACK(on_preview_key), app);
        gtk_widget_add_controller(mv->window, keys);
    } else {
        snprintf(title, sizeof(title), "formulawall-monitor-%d", index);
        gtk_window_set_decorated(GTK_WINDOW(mv->window), FALSE);
        gtk_window_set_default_size(GTK_WINDOW(mv->window), 1280, 720);
        gtk_widget_set_can_focus(mv->window, FALSE);
        gtk_widget_set_focusable(mv->window, FALSE);
    }
    gtk_window_set_title(GTK_WINDOW(mv->window), title);
    gtk_window_set_child(GTK_WINDOW(mv->window), mv->gl_area);

    g_signal_connect(mv->window, "realize", G_CALLBACK(on_window_realize), mv);
    g_signal_connect(mv->window, "map",     G_CALLBACK(on_window_map),     mv);

    gtk_window_present(GTK_WINDOW(mv->window));
    update_view_tick(mv);
    return mv;
}

static void destroy_view(MonitorView *mv) {
    if (!mv) return;
    if (mv->tick_id) {
        gtk_widget_remove_tick_callback(mv->gl_area, mv->tick_id);
        mv->tick_id = 0;
    }
    follow_monitor(mv, NULL);
    gtk_window_destroy(GTK_WINDOW(mv->window));
    g_free(mv);
}

static void set_monitor_count(AppState *app, int count) {
    if (count < 1) count = 1;
    if (count > MAX_MONITORS) count = MAX_MONITORS;
    while (app->view_count > count) {
        app->view_count--;
        destroy_view(app->views[app->view_count]);
        app->views[app->view_count] = NULL;
    }
    while (app->view_count < count) {
        app->views[app->view_count] = create_view(app, app->view_count);
        app->view_count++;
    }
}

/* ============================================================================
 * Auto-Rotation Timer & Stdin Control Protocol
 * ============================================================================ */

static gboolean on_rotate_timer(gpointer user_data) {
    AppState *app = user_data;
    if (!app->pinned && app->filtered_count > 1) {
        app->current_pos = (app->current_pos + 1) % app->filtered_count;
        mark_all_cards_dirty(app, TRUE);
    }
    return G_SOURCE_CONTINUE;
}

static void reset_rotate_timer(AppState *app) {
    if (app->rotate_timer_id) {
        g_source_remove(app->rotate_timer_id);
        app->rotate_timer_id = 0;
    }
    if (app->rotate_seconds > 0) {
        app->rotate_timer_id = g_timeout_add_seconds((guint)app->rotate_seconds,
                                                     on_rotate_timer, app);
    }
}

static void handle_command(AppState *app, const char *line) {
    char cmd[64] = {0};
    char arg[128] = {0};
    int n = sscanf(line, "%63s %127s", cmd, arg);
    if (n < 1) return;

    if (strcmp(cmd, "QUIT") == 0) {
        g_application_quit(G_APPLICATION(app->gtk_app));
    } else if (strcmp(cmd, "MONITORS") == 0 && n >= 2) {
        set_monitor_count(app, atoi(arg));
    } else if (strcmp(cmd, "PLAY") == 0 && n >= 2) {
        int m = atoi(arg);
        if (m >= 0 && m < app->view_count) {
            app->views[m]->playing = TRUE;
            update_view_tick(app->views[m]);
            gtk_gl_area_queue_render(GTK_GL_AREA(app->views[m]->gl_area));
        }
    } else if (strcmp(cmd, "PAUSE") == 0 && n >= 2) {
        int m = atoi(arg);
        if (m >= 0 && m < app->view_count) {
            app->views[m]->playing = FALSE;
            update_view_tick(app->views[m]);
        }
    } else if (strcmp(cmd, "NEXT") == 0) {
        if (app->filtered_count > 0)
            app->current_pos = (app->current_pos + 1) % app->filtered_count;
        mark_all_cards_dirty(app, TRUE);
    } else if (strcmp(cmd, "PREV") == 0) {
        if (app->filtered_count > 0)
            app->current_pos = (app->current_pos - 1 + app->filtered_count) % app->filtered_count;
        mark_all_cards_dirty(app, TRUE);
    } else if (strcmp(cmd, "SELECT") == 0 && n >= 2) {
        int idx = atoi(arg);
        if (app->filtered_count > 0) {
            app->current_pos = ((idx % app->filtered_count) + app->filtered_count) % app->filtered_count;
            mark_all_cards_dirty(app, TRUE);
        }
    } else if (strcmp(cmd, "TOPIC") == 0 && n >= 2) {
        snprintf(app->topic_filter, sizeof(app->topic_filter), "%s", arg);
        app->current_pos = 0;
        rebuild_filter(app);
        mark_all_cards_dirty(app, TRUE);
    } else if (strcmp(cmd, "FPS") == 0 && n >= 2) {
        int fps = atoi(arg);
        if (fps < 0) fps = 0;
        if (fps > 120) fps = 120;
        app->target_fps = fps;
        for (int i = 0; i < app->view_count; i++) {
            update_view_tick(app->views[i]);
            gtk_gl_area_queue_render(GTK_GL_AREA(app->views[i]->gl_area));
        }
    } else if (strcmp(cmd, "ROTATE") == 0 && n >= 2) {
        app->rotate_seconds = atoi(arg);
        reset_rotate_timer(app);
    } else if (strcmp(cmd, "PIN") == 0 && n >= 2) {
        app->pinned = (atoi(arg) != 0);
        mark_all_cards_dirty(app, FALSE);
    } else if (strcmp(cmd, "RELOAD") == 0) {
        load_deck(app);
        mark_all_cards_dirty(app, TRUE);
    }
}

static gboolean on_stdin_ready(GIOChannel *chan, GIOCondition cond, gpointer user_data) {
    AppState *app = user_data;
    if (cond & (G_IO_HUP | G_IO_ERR | G_IO_NVAL)) {
        g_application_quit(G_APPLICATION(app->gtk_app));
        return G_SOURCE_REMOVE;
    }
    gchar *line = NULL;
    gsize len = 0;
    GError *err = NULL;
    while (TRUE) {
        GIOStatus st = g_io_channel_read_line(chan, &line, &len, NULL, &err);
        if (err) { g_error_free(err); err = NULL; }
        if (st == G_IO_STATUS_NORMAL && line) {
            handle_command(app, line);
            g_free(line);
            line = NULL;
        } else if (st == G_IO_STATUS_EOF) {
            g_free(line);
            g_application_quit(G_APPLICATION(app->gtk_app));
            return G_SOURCE_REMOVE;
        } else {
            g_free(line);
            break;
        }
    }
    return G_SOURCE_CONTINUE;
}

static void on_activate(GtkApplication *gtk_app, gpointer user_data) {
    AppState *app = user_data;
    (void)gtk_app;

    if (app->preview_mode) {
        set_monitor_count(app, 1);
        emit_status(app);
        reset_rotate_timer(app);
        return;
    }

    /* Non-blocking stdin control channel */
    int flags = fcntl(STDIN_FILENO, F_GETFL, 0);
    if (flags >= 0) fcntl(STDIN_FILENO, F_SETFL, flags | O_NONBLOCK);
    app->stdin_chan = g_io_channel_unix_new(STDIN_FILENO);
    g_io_channel_set_encoding(app->stdin_chan, NULL, NULL);
    g_io_channel_set_buffered(app->stdin_chan, TRUE);
    app->stdin_watch_id = g_io_add_watch(app->stdin_chan,
                                         G_IO_IN | G_IO_HUP | G_IO_ERR | G_IO_NVAL,
                                         on_stdin_ready, app);
    reset_rotate_timer(app);
    fprintf(stdout, "READY\n");
    fflush(stdout);
    emit_status(app);
}

static void render_snapshot_png(AppState *app, const char *out_path, int phys_w, int phys_h) {
    int f_idx = -1;
    const Formula *f = current_formula(app, &f_idx);
    if (!f) return;

    cairo_surface_t *surf = cairo_image_surface_create(CAIRO_FORMAT_ARGB32, phys_w, phys_h);
    cairo_t *cr = cairo_create(surf);

    /* Deep obsidian/Tokyo-Night gradient background */
    cairo_pattern_t *bg = cairo_pattern_create_linear(0, 0, 0, phys_h);
    cairo_pattern_add_color_stop_rgb(bg, 0.0, 0.043, 0.055, 0.082);
    cairo_pattern_add_color_stop_rgb(bg, 1.0, 0.067, 0.082, 0.125);
    cairo_set_source(cr, bg);
    cairo_paint(cr);
    cairo_pattern_destroy(bg);

    /* Subtle radial accent glow */
    cairo_pattern_t *rad = cairo_pattern_create_radial(
        phys_w * 0.5, phys_h * 0.46, 20.0,
        phys_w * 0.5, phys_h * 0.46, phys_w * 0.55);
    cairo_pattern_add_color_stop_rgba(rad, 0.0, f->accent[0], f->accent[1], f->accent[2], 0.16);
    cairo_pattern_add_color_stop_rgba(rad, 1.0, f->accent[0], f->accent[1], f->accent[2], 0.0);
    cairo_set_source(cr, rad);
    cairo_paint(cr);
    cairo_pattern_destroy(rad);

    /* Subtle mathematical coordinate grid */
    double step = phys_h / 10.0;
    cairo_set_source_rgba(cr, 0.18, 0.24, 0.38, 0.22);
    cairo_set_line_width(cr, 1.0);
    for (double x = fmod(phys_w * 0.5, step); x < phys_w; x += step) {
        cairo_move_to(cr, x, 0); cairo_line_to(cr, x, phys_h);
    }
    for (double y = fmod(phys_h * 0.5, step); y < phys_h; y += step) {
        cairo_move_to(cr, 0, y); cairo_line_to(cr, phys_w, y);
    }
    cairo_stroke(cr);

    /* Major axes */
    cairo_set_source_rgba(cr, f->accent[0], f->accent[1], f->accent[2], 0.18);
    cairo_set_line_width(cr, 1.4);
    cairo_move_to(cr, 0, phys_h * 0.5); cairo_line_to(cr, phys_w, phys_h * 0.5);
    cairo_move_to(cr, phys_w * 0.5, 0); cairo_line_to(cr, phys_w * 0.5, phys_h);
    cairo_stroke(cr);

    /* Subtle static Euler unit-circle & sine curve motif behind the card */
    double R = phys_h * 0.17;
    double ucx = phys_w * 0.24, ucy = phys_h * 0.5;
    cairo_set_source_rgba(cr, f->accent[0], f->accent[1], f->accent[2], 0.28);
    cairo_set_line_width(cr, 2.2);
    cairo_arc(cr, ucx, ucy, R, 0, 2.0 * M_PI);
    cairo_stroke(cr);
    cairo_move_to(cr, ucx + R * 1.35, ucy);
    for (int i = 0; i <= 240; i++) {
        double t = (double)i / 240.0;
        double wx = ucx + R * 1.35 + t * (phys_w * 0.58);
        double wy = ucy - R * sin(t * 4.0 * M_PI) * (1.0 - 0.55 * t);
        if (i == 0) cairo_move_to(cr, wx, wy);
        else cairo_line_to(cr, wx, wy);
    }
    cairo_stroke(cr);

    /* Draw the exact same HiDPI formula card centered at 0.46 height */
    CardLayout cl;
    build_card_layout(cr, app, f, phys_w, phys_h, &cl);
    double cx = (phys_w - cl.card_w) * 0.5;
    double cy = (phys_h - cl.card_h) * 0.46;
    draw_card_on_cairo(cr, f, &cl, cx, cy, 0.80, 0.86);

    cairo_surface_write_to_png(surf, out_path);

    free_card_layout(&cl);
    cairo_destroy(cr);
    cairo_surface_destroy(surf);
}

int main(int argc, char **argv) {
    AppState app;
    memset(&app, 0, sizeof(app));
    app.target_fps = 30;
    app.rotate_seconds = 900; /* 15 minutes default */
    snprintf(app.topic_filter, sizeof(app.topic_filter), "all");

    const char *home = getenv("HOME");
    snprintf(app.deck_path, sizeof(app.deck_path), "%s/.config/formulawall/formulas.tsv",
             home ? home : ".");

    const char *snapshot_path = NULL;
    int snap_w = 1920, snap_h = 1080;

    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--preview") == 0) {
            app.preview_mode = TRUE;
        } else if (strcmp(argv[i], "--fps") == 0 && i + 1 < argc) {
            app.target_fps = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--topic") == 0 && i + 1 < argc) {
            snprintf(app.topic_filter, sizeof(app.topic_filter), "%s", argv[++i]);
        } else if (strcmp(argv[i], "--deck") == 0 && i + 1 < argc) {
            snprintf(app.deck_path, sizeof(app.deck_path), "%s", argv[++i]);
        } else if (strcmp(argv[i], "--index") == 0 && i + 1 < argc) {
            app.current_pos = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--snapshot") == 0 && i + 1 < argc) {
            snapshot_path = argv[++i];
        } else if (strcmp(argv[i], "--width") == 0 && i + 1 < argc) {
            snap_w = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--height") == 0 && i + 1 < argc) {
            snap_h = atoi(argv[++i]);
        }
    }

    if (snapshot_path) {
        load_deck(&app);
        render_snapshot_png(&app, snapshot_path, snap_w, snap_h);
        free_formulas(&app);
        return 0;
    }

    /* Share a single Mesa GL driver context with GtkGLArea instead of loading both
     * Vulkan (GSK default) and OpenGL in the same process — halves RSS memory! */
    setenv("GSK_RENDERER", "gl", 0);

    /* Connect to Wayland (consuming WAYLAND_SOCKET=3 if launched via Meta.WaylandClient)
     * BEFORE anything else — identical to Mabel's Wayland safety invariant. */
    gtk_init();

    load_deck(&app);

    app.gtk_app = gtk_application_new(NULL, G_APPLICATION_NON_UNIQUE);
    g_signal_connect(app.gtk_app, "activate", G_CALLBACK(on_activate), &app);

    /* Hold app in daemon mode so it stays alive before MONITORS creates windows */
    if (!app.preview_mode)
        g_application_hold(G_APPLICATION(app.gtk_app));
    int status = g_application_run(G_APPLICATION(app.gtk_app), 0, NULL);

    if (app.rotate_timer_id) g_source_remove(app.rotate_timer_id);
    if (app.stdin_watch_id)  g_source_remove(app.stdin_watch_id);
    if (app.stdin_chan)      g_io_channel_unref(app.stdin_chan);
    for (int i = 0; i < app.view_count; i++)
        destroy_view(app.views[i]);
    free_formulas(&app);
    g_object_unref(app.gtk_app);
    return status;
}
