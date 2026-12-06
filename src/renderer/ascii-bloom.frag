#version 100
// Mabel ASCII effect, bloom pass (GStreamer glshader, GLSL 100).
// Input: the video reduced to one texel per character cell (W x H). Output: 2W x H; the left half is the grid
// unchanged and the right half is the halo of each cell: a soft glow grown from the bright cells around it.
// Computing the halo once per cell instead of once per screen pixel makes it almost free; the main pass reads it
// back with one bilinear sample. Uniform: aspect = cell width / cell height, so the weights use screen distances.
#ifdef GL_ES
precision highp float;
#endif
varying vec2 v_texcoord;
uniform sampler2D tex;
uniform float width;
uniform float height;
uniform float aspect;

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

void main() {
    vec2 grid = vec2(width * 0.5, height);
    if (v_texcoord.x < 0.5) {
        gl_FragColor = vec4(texture2D(tex, vec2(v_texcoord.x * 2.0, v_texcoord.y)).rgb, 1.0);
        return;
    }
    vec2 u = vec2((v_texcoord.x - 0.5) * 2.0, v_texcoord.y);
    // 7x7 taps 1.5 cells apart with bilinear filtering reach about 5 cells; the weight uses distance in cell heights,
    // so the halo keeps its look at any cell size.
    vec3 halo = vec3(0.0);
    float wsum = 0.0;
    for (int j = -3; j <= 3; j++) {
        for (int i = -3; i <= 3; i++) {
            vec2 o = vec2(float(i), float(j)) * 1.5;
            vec2 od = o * vec2(aspect, 1.0);
            float w = exp(-dot(od, od) / 5.12);
            vec3 s = texture2D(tex, u + o / grid).rgb;
            halo += s * smoothstep(0.55, 1.0, luma(s)) * w;
            wsum += w;
        }
    }
    gl_FragColor = vec4(halo / wsum, 1.0);
}
