/*
 * Draws the Mac disk image's background (build/dmg-background.png and @2x): Gui on a low block,
 * three steps in the logo's blues, Applications on a taller one. A small path tracer, so the
 * light and shadows are real. Finder draws the two icons on top, at dmg.contents in
 * electron-builder.yml: move one and its block here has to move with it.
 *
 *   clang -O3 -ffast-math -o /tmp/dmg-background scripts/dmg-background.c
 *   /tmp/dmg-background /tmp 1000        # samples a pixel; seconds on an M-series Mac
 *   for n in dmg-background dmg-background@2x; do sips -s format png \
 *     -E "/System/Library/ColorSync/Profiles/sRGB Profile.icc" /tmp/$n.bmp --out build/$n.png; done
 *
 * Units are the picture's points (600 x 400), y down, z towards the viewer. Whatever is at z 0,
 * the blocks' fronts, lands exactly on its own x and y.
 */
#include <dispatch/dispatch.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#define W 1200
#define H 800
typedef struct { float x, y, z; } V;
typedef struct { V min, max; float round; uint32_t color; int shadowOnly; } Box;

static const Box boxes[] = {
  {{-4000, -4000, -1020}, {4600, 4000, -1000}, 1, 0xCFE1FF}, // the wall
  {{70, 258, -130}, {230, 900, 0}, 1.5, 0xF3F7FF},           // under Gui
  {{230, 236.5, -130}, {278, 900, 0}, 1.5, 0x7CB0FF},
  {{278, 215, -130}, {326, 900, 0}, 1.5, 0x4590FF},
  {{326, 193.5, -130}, {374, 900, 0}, 1.5, 0x0066FF},
  {{374, 172, -130}, {534, 900, 0}, 1.5, 0xF3F7FF},          // under Applications
  // Where Finder's icons stand: they shade the blocks and aren't drawn.
  {{98.5, 144.5, -60}, {201.5, 247.5, -48}, 5, 0xFFFFFF, 1},
  {{401, 66, -60}, {507, 157, -48}, 5, 0x66C0F0, 1},
};
enum { COUNT = sizeof boxes / sizeof *boxes };
static const V EYE = {300, -140, 1500}, SKY = {.2852f, .3772f, .46f};
static const float SUN = .8f, SUN_COS = .98769f; // how strong, and how wide (9 degrees): soft edges

static V v(float x, float y, float z) { return (V){x, y, z}; }
static V add(V a, V b) { return v(a.x + b.x, a.y + b.y, a.z + b.z); }
static V sub(V a, V b) { return v(a.x - b.x, a.y - b.y, a.z - b.z); }
static V scale(V a, float s) { return v(a.x * s, a.y * s, a.z * s); }
static V times(V a, V b) { return v(a.x * b.x, a.y * b.y, a.z * b.z); }
static float dot(V a, V b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
static V cross(V a, V b) { return v(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x); }
static V norm(V a) { return scale(a, 1 / sqrtf(dot(a, a))); }

static float linear(uint32_t color, int shift) {
  float c = (color >> shift & 255) / 255.f;
  return c <= .04045f ? c / 12.92f : powf((c + .055f) / 1.055f, 2.4f);
}

/** From the nearest point of the box less its rounding: its length less `round` is the distance. */
static V outward(const Box *b, V p) {
  V c = scale(add(b->min, b->max), .5f), h = scale(sub(b->max, b->min), .5f), l = sub(p, c);
  return v(copysignf(fmaxf(fabsf(l.x) - h.x + b->round, 0), l.x), copysignf(fmaxf(fabsf(l.y) - h.y + b->round, 0), l.y),
           copysignf(fmaxf(fabsf(l.z) - h.z + b->round, 0), l.z));
}

/** How far along the ray the box is, or -1: the plain box first, then steps to its rounded edge. */
static float hit(const Box *b, V from, V dir) {
  float x0 = (b->min.x - from.x) / dir.x, x1 = (b->max.x - from.x) / dir.x;
  float y0 = (b->min.y - from.y) / dir.y, y1 = (b->max.y - from.y) / dir.y;
  float z0 = (b->min.z - from.z) / dir.z, z1 = (b->max.z - from.z) / dir.z;
  float near = fmaxf(fmaxf(fminf(x0, x1), fminf(y0, y1)), fminf(z0, z1));
  float far = fminf(fminf(fmaxf(x0, x1), fmaxf(y0, y1)), fmaxf(z0, z1));
  if (near > far || far < 0) return -1;
  float t = fmaxf(near, 0);
  for (int i = 0; i < 400 && t <= far; i++) {
    V o = outward(b, add(from, scale(dir, t)));
    float d = sqrtf(dot(o, o)) - b->round;
    if (d < .002f) return t;
    t += d;
  }
  return -1;
}

static float next(uint64_t *s) {
  *s ^= *s << 13; *s ^= *s >> 7; *s ^= *s << 17;
  return (float)((*s >> 40) * (1.0 / 16777216.0));
}

/** A direction about `n`, `c` the cosine of its angle to it. */
static V about(V n, float c, float turn) {
  V u = norm(cross(fabsf(n.x) > .9f ? v(0, 1, 0) : v(1, 0, 0), n)), w = cross(n, u);
  float s = sqrtf(fmaxf(0, 1 - c * c)), a = 6.2831853f * turn;
  return norm(add(add(scale(u, cosf(a) * s), scale(w, sinf(a) * s)), scale(n, c)));
}

static V light(V from, V dir, V sun, uint64_t *s) {
  V sum = {0}, through = {1, 1, 1};
  for (int bounce = 0; bounce < 6; bounce++) {
    const Box *b = NULL;
    float t = 1e20f;
    for (int i = 0; i < COUNT; i++) {
      if (boxes[i].shadowOnly && !bounce) continue;
      float d = hit(&boxes[i], from, dir);
      if (d >= 0 && d < t) t = d, b = &boxes[i];
    }
    if (!b) return add(sum, times(through, SKY));
    V p = add(from, scale(dir, t)), n = norm(outward(b, p));
    V color = {linear(b->color, 16), linear(b->color, 8), linear(b->color, 0)};
    // Bounced light is mostly one soft blue: the logo's own would turn the pale blocks violet.
    if (bounce) color = add(scale(color, .3f), v(.294f, .392f, .56f));
    through = times(through, color);
    from = add(p, scale(n, .02f));
    V toSun = about(sun, 1 - next(s) * (1 - SUN_COS), next(s));
    int lit = dot(n, toSun) > 0;
    for (int i = 0; lit && i < COUNT; i++) lit = hit(&boxes[i], from, toSun) < 0;
    if (lit) sum = add(sum, scale(through, dot(n, toSun) * SUN));
    dir = about(n, sqrtf(1 - next(s)), next(s));
  }
  return sum;
}

/** `by` 2 halves the picture. A bottom-up 24-bit BMP, which sips turns into the PNG. */
static void save(const char *dir, const char *name, const V *px, int by) {
  char path[1024];
  snprintf(path, sizeof path, "%s/%s.bmp", dir, name);
  FILE *f = fopen(path, "wb");
  if (!f) { perror(path); exit(1); }
  int w = W / by, h = H / by, size = w * h * 3; // w is a multiple of 4: rows need no padding
  int dots = by == 2 ? 2835 : 5669;             // 72 and 144 dpi
  uint32_t head[13] = {54 + size, 0, 54, 40, w, h, 1 | 24 << 16, 0, size, dots, dots};
  fwrite("BM", 1, 2, f);
  fwrite(head, 4, 13, f);
  uint64_t s = 88172645463325252ull;
  for (int y = h - 1; y >= 0; y--) for (int x = 0; x < w; x++) {
    V c = {0};
    for (int i = 0; i < by * by; i++) c = add(c, scale(px[(y * by + i / by) * W + x * by + i % by], 1.f / (by * by)));
    float rgb[3] = {c.z, c.y, c.x}, dither = next(&s) - .5f; // dithered, so soft light has no bands
    for (int k = 0; k < 3; k++) {
      float e = rgb[k] <= .0031308f ? rgb[k] * 12.92f : 1.055f * powf(rgb[k], 1 / 2.4f) - .055f;
      fputc((int)fminf(255, fmaxf(0, roundf(e * 255 + dither))), f);
    }
  }
  fclose(f);
}

int main(int argc, char **argv) {
  if (argc < 2) return fprintf(stderr, "usage: dmg-background FOLDER [SAMPLES]\n"), 1;
  int samples = argc > 2 ? atoi(argv[2]) : 1000;
  V *px = calloc(W * H, sizeof(V)), sun = norm(v(-.55f, -.9f, .95f));
  dispatch_apply(H, DISPATCH_APPLY_AUTO, ^(size_t y) {
    uint64_t s = 0x9E3779B97F4A7C15ull * (y + 1);
    for (int x = 0; x < W; x++) {
      V sum = {0};
      for (int i = 0; i < samples; i++) {
        V dir = norm(sub(v((x + next(&s)) / 2, (y + next(&s)) / 2, 0), EYE));
        // From just in front of the blocks, where floats are fine enough for their edges.
        sum = add(sum, light(add(EYE, scale(dir, (EYE.z - 200) / -dir.z)), dir, sun, &s));
      }
      sum = scale(sum, 1.f / samples);
      float most = fmaxf(sum.x, fmaxf(sum.y, sum.z)); // too bright keeps its hue
      px[y * W + x] = most > 1 ? scale(sum, 1 / most) : sum;
    }
  });
  save(argv[1], "dmg-background", px, 2);
  save(argv[1], "dmg-background@2x", px, 1);
  return 0;
}
