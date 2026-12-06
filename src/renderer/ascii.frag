#version 100
// Mabel ASCII effect (GStreamer glshader, GLSL 100).
// Input: the video reduced to one texel per character cell. Output: the on-screen size (width x height).
// Uniforms: cell = character cell in output pixels, glow = 0..4 (0 = off), dark = 1 to draw faint
// characters in dark areas, 0 to leave them black.
#ifdef GL_ES
precision highp float;
#endif
varying vec2 v_texcoord;
uniform sampler2D tex;
uniform float width;
uniform float height;
uniform float cell;
uniform float glow;
uniform float dark;

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

// 5x5 glyphs packed into 25 bits (bit = col + 5 * row), chosen by brightness.
float glyphCode(float g) {
    float n = dark > 0.5 ? 4096.0 : 0.0;   // . (or nothing)
    if (g > 0.08) n = 65600.0;        // :
    if (g > 0.18) n = 332772.0;       // *
    if (g > 0.30) n = 15255086.0;     // o
    if (g > 0.42) n = 23385164.0;     // &
    if (g > 0.55) n = 15252014.0;     // 8
    if (g > 0.68) n = 13199452.0;     // @
    if (g > 0.80) n = 11512810.0;     // #
    return n;
}

float bit(float n, float i) { return mod(floor(n / exp2(i)), 2.0); }
vec3 tintOf(vec3 col) { return col / max(max(col.r, max(col.g, col.b)), 0.05); }

void main() {
    vec2 res = vec2(width, height);
    vec2 grid = floor(res / cell);
    // Snap to the pixel centre: v_texcoord * res is n + 0.5 plus a rounding error that differs between the two
    // triangles of the quad, which would break the character grid along the diagonal.
    vec2 px = floor(v_texcoord * res) + 0.5;
    vec2 ci = floor(px / cell);        // this pixel's cell
    float u = cell / 8.0;              // one glyph dot, in pixels

    vec3 col = texture2D(tex, (ci + 0.5) / grid).rgb;
    float g = luma(col);
    vec2 k = floor((px - ci * cell) / u);
    float c0 = k.x - 1.0, r0 = 6.0 - k.y;
    float on = 0.0;
    if (c0 >= 0.0 && c0 <= 4.0 && r0 >= 0.0 && r0 <= 4.0)
        on = bit(glyphCode(g), c0 + 5.0 * r0);
    vec3 ch = tintOf(col) * (0.18 * dark + (1.13 - 0.18 * dark) * pow(g, 0.8 + 0.6 * (1.0 - dark))) * on;

    // Glow emitted by the dots of bright characters in this and the 8 neighbouring cells; the video itself is
    // never blurred, so the characters stay sharp.
    vec3 light = vec3(0.0);
    float thr = 0.9 - 0.06 * glow;
    float sigma = u * (0.9 + 0.35 * glow);
    float reach = 2.5 * sigma;
    if (glow > 0.0) for (int dy = -1; dy <= 1; dy++) {
        for (int dx = -1; dx <= 1; dx++) {
            vec2 nc = ci + vec2(float(dx), float(dy));
            // Skip a neighbour whose dots (cols 1..5, rows 2..6 of the cell, in dot units) are out of reach.
            vec2 lo = nc * cell + vec2(1.0, 2.0) * u, hi = nc * cell + vec2(6.0, 7.0) * u;
            vec2 gap = max(max(lo - px, px - hi), 0.0);
            if (dot(gap, gap) > reach * reach) continue;
            vec3 ncol = texture2D(tex, (nc + 0.5) / grid).rgb;
            float ng = luma(ncol);
            if (ng < thr) continue;
            float n = glyphCode(ng);
            vec2 d0 = px - nc * cell;
            float acc = 0.0;
            // Only the 3x3 dots nearest this pixel: farther dots add < 3% each.
            vec2 nearest = clamp(floor(vec2(d0.x / u - 1.5, 6.5 - d0.y / u) + 0.5), 1.0, 3.0);
            for (int j = -1; j <= 1; j++) {
                for (int i = -1; i <= 1; i++) {
                    float c = nearest.x + float(i), r = nearest.y + float(j);
                    if (bit(n, c + 5.0 * r) < 0.5) continue;
                    vec2 d = d0 - vec2((c + 1.5) * u, (6.5 - r) * u);
                    acc += exp(-dot(d, d) / (sigma * sigma));
                }
            }
            light += tintOf(ncol) * acc * smoothstep(thr, 1.0, ng);
        }
    }

    vec3 outc = ch + light * 0.045 * glow + col * 0.03 * dark;
    // Soft shoulder (1.0 stays 1.0): the glow never clips a glyph into a white blob.
    outc = (1.0 - exp(-outc * 1.4)) / (1.0 - exp(-1.4));
    gl_FragColor = vec4(outc, 1.0);
}
