#!/usr/bin/env python3
"""Procedural generator for the canonical ColorChecker color-test environment.

Emits a set of OpenUSD ``.usda`` text files that compose (via conceptual
sublayers) into a Macbeth/ColorChecker 24-patch test chart standing on a
matte-black table, lit by two umbrella instances (left & right) each carrying
an analytic UsdLux DiskLight aimed at the chart.

Layer structure (ASWF / VFX-intent):
    colorchecker_env.usda   TOP assembly, subLayers the four conceptual layers
      layers/lighting.usda    umbrella instances + DiskLights
      layers/chart.usda       24 chips (cube refs) + backing board
      layers/grayscale.usda   19-patch linear grayscale strip (5%..95%)
      layers/studio.usda      matte-black table + dark walls (cube refs)
      layers/annotations.usda placeholder Scope

Units: centimeters, Y-up (metersPerUnit = 0.01) to match geo/umbrella.usdz so
it references in with no scaling.

Chip colors are the classic 24-patch (BabelColor/X-Rite) 8-bit sRGB reference
values, converted sRGB->linear at author time and tagged with the CIF color
space nomenclature ``lin_rec709_scene``.

Requires the pip-installable OpenUSD bindings (``pip install usd-core``).
See requirements.txt and README.md for the conda environment used to build and
validate the scene.

Run:  python3 build_colorchecker.py
"""

import math
import os

from pxr import Usd, UsdGeom, UsdShade, UsdLux, Sdf, Gf


# --------------------------------------------------------------------------- #
# Paths / stage metadata
# --------------------------------------------------------------------------- #
BASE = os.path.dirname(os.path.abspath(__file__))
LAYERS_DIR = os.path.join(BASE, "layers")
GEO_DIR = os.path.join(BASE, "geo")
MTL_DIR = os.path.join(BASE, "mtl")

METERS_PER_UNIT = 0.01          # centimeters
UP_AXIS = "Y"

ROOT = "/World"


# --------------------------------------------------------------------------- #
# ColorChecker reference data
# --------------------------------------------------------------------------- #
def srgb_to_linear(c):
    """Per-channel sRGB (0..1) -> linear (Rec.709 primaries, scene-linear)."""
    if c <= 0.04045:
        return c / 12.92
    return ((c + 0.055) / 1.055) ** 2.4


# Classic 24-patch ColorChecker, row-major (6 cols x 4 rows), 8-bit sRGB.
# (BabelColor / X-Rite reference averages.)
CHART = [
    ("dark_skin",     (115,  82,  68)),
    ("light_skin",    (194, 150, 130)),
    ("blue_sky",      ( 98, 122, 157)),
    ("foliage",       ( 87, 108,  67)),
    ("blue_flower",   (133, 128, 177)),
    ("bluish_green",  (103, 189, 170)),
    ("orange",        (214, 126,  44)),
    ("purplish_blue", ( 80,  91, 166)),
    ("moderate_red",  (193,  90,  99)),
    ("purple",        ( 94,  60, 108)),
    ("yellow_green",  (157, 188,  64)),
    ("orange_yellow", (224, 163,  46)),
    ("blue",          ( 56,  61, 150)),
    ("green",         ( 70, 148,  73)),
    ("red",           (175,  54,  60)),
    ("yellow",        (231, 199,  31)),
    ("magenta",       (187,  86, 149)),
    ("cyan",          (  8, 133, 161)),
    ("white",         (243, 243, 242)),
    ("neutral_8",     (200, 200, 200)),
    ("neutral_65",    (160, 160, 160)),
    ("neutral_5",     (122, 122, 121)),
    ("neutral_35",    ( 85,  85,  85)),
    ("black",         ( 52,  52,  52)),
]

COLS, ROWS = 6, 4

COLOR_SPACE = "lin_rec709_scene"

# The plate the chips sit on: 10% perceptual gray (matches the reference asset).
PLATE_PERCEPTUAL = 0.10


def linear_color(rgb8):
    """8-bit sRGB triple -> linear Gf.Vec3f."""
    return Gf.Vec3f(*[srgb_to_linear(v / 255.0) for v in rgb8])


def mat_name(patch_name):
    """USD-safe material prim name for a patch."""
    return "chip_" + patch_name


# Linear grayscale strip: 5%..95% reflectance in 5% steps. These are already
# scene-linear values (NOT sRGB), authored directly as diffuseColor.
GRAY_STEPS = list(range(5, 100, 5))     # 5, 10, ..., 95  -> 19 patches


def gray_mat_name(pct):
    """USD-safe material prim name for a grayscale patch."""
    return "gray_%02d" % pct


# --------------------------------------------------------------------------- #
# Geometry constants
# --------------------------------------------------------------------------- #
CHIP_SIZE = 4.4      # cm, square chip
CHIP_PITCH = 5       # cm, center-to-center
CHIP_DEPTH = 0.125   # cm, thin tile

BOARD_MARGIN = 2.0   # cm border around chips
BOARD_DEPTH = 1.0    # cm

# Chart orientation / placement.
CHART_ORIENT_XZ = "xz"              # lies flat on the table, face up (default)
CHART_ORIENT_ON_EDGE = "on_edge"    # stands upright on its bottom edge
CHART_DEFAULT_ORIENTATION = CHART_ORIENT_XZ
CHART_PUSHBACK = 3 * CHIP_PITCH + CHIP_SIZE   # ~3 chips back, +1 chip scoot

# Grayscale strip: a horizontal row of len(GRAY_STEPS) patches spanning the same
# total width as the 6-chip Macbeth row, so each patch is tall and narrow.
GRAY_TOTAL_W = (COLS - 1) * CHIP_PITCH + CHIP_SIZE       # == Macbeth 6-chip span
GRAY_GAP_FRAC = 1.5 * (CHIP_PITCH - CHIP_SIZE) / CHIP_PITCH    # roughly match Macbeth gap ratio
GRAY_PITCH = GRAY_TOTAL_W / (len(GRAY_STEPS) - GRAY_GAP_FRAC)
GRAY_CHIP_W = GRAY_PITCH * (1.0 - GRAY_GAP_FRAC)         # narrow
GRAY_CHIP_H = CHIP_SIZE * 0.6                            # taller than wide
GRAY_CHIP_DEPTH = CHIP_DEPTH
GRAY_PUSHBACK = 4.0 + CHIP_SIZE    # in front of the color chart, +1 chip scoot

# Dot-matrix labels (5x7 cube glyphs) under each grayscale patch.
LABEL_MAX_DIGITS = 2
LABEL_GLYPH_SCALE = 0.5                    # x0.5 to match reference glyph size
LABEL_CELL = (LABEL_GLYPH_SCALE * 0.85 * GRAY_PITCH
              / (6 * LABEL_MAX_DIGITS - 1))
LABEL_DEPTH = GRAY_CHIP_DEPTH             # same relief as the patches
LABEL_GAP_CELLS = 3                       # gap from patch edge, in font cells
LABEL_INK_PERCEPTUAL = 0.75              # 75% perceptual (matches reference)

# Reference spheres, replicated with our implicit UsdGeom.Sphere.
# Matte glossy neutral solids (perceptual gray codes) -> materials sph_<name>.
SPHERE_TRIO = [("white", 241), ("gray", 119), ("black", 17)]
SPHERE_TRIO_R = 0.5
SPHERE_TRIO_ROUGHNESS = 0.2
SPHERE_SUBDIVISIONS = 3                   # icosphere detail (0 = naive 20-tri)
_CODE_MAT = {code: "sph_%s" % name for name, code in SPHERE_TRIO}
# Neutral solids on the grayscale strip, above specific patches (perceptual code
# over patch percent). Trio = spheres; the cube set repeats the same greys.
GRAY_SPHERES = [(241, 60), (119, 65), (17, 70)]
GRAY_CUBES = [(17, 30), (119, 35), (241, 40)]
CUBE_SIZE = 2 * SPHERE_TRIO_R             # ~1 cm edge (matches reference)
GOLDEN_RATIO = (1.0 + 5.0 ** 0.5) / 2.0
# Chrome reference balls (metallic mirror): the L* ball and the big ball.
SPHERE_CHROME_DIFFUSE = (0.55, 0.556, 0.553)
SPHERE_LSTAR_R = 0.66                     # left of the 5% patch, labeled L*

# The Met logo on the grayscale plate, right of the final (95%) patch.
LOGO_ASSET = "TheMet.usdc"

# 5x7 dot-matrix font, digits 0-9. Rows top->bottom, '1' = a lit cell.
FONT_5X7 = {
    "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
    "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
    "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
    "3": ["11111", "00010", "00100", "00010", "00001", "10001", "01110"],
    "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
    "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
    "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
    "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
    "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
    "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
    "L": ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
    "*": ["00100", "10101", "01110", "00100", "01110", "10101", "00100"],
    "s": ["00000", "00000", "01110", "10000", "01110", "00001", "11110"],
    "R": ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
    "G": ["01111", "10000", "10000", "10011", "10001", "10001", "01111"],
    "B": ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
}


def glyph_suffix(ch):
    """USD-safe prim-name suffix for a glyph char (alnum passes through)."""
    return "star" if ch == "*" else ch

TABLE_W, TABLE_D, TABLE_H = 120.0, 80.0, 4.0   # tabletop (x, z, thickness)

WALL_THK = 2.0
WALL_H = 200.0           # taller, so walls read as an enclosing studio backdrop
WALL_BACK_Z = -90.0      # back wall behind chart (2x farther than before)
WALL_SIDE_X = 130.0      # side walls (2x farther; beyond umbrellas at x=+/-70)
WALL_WIDTH = 300.0       # back-wall X span (reaches past both side walls)
WALL_DEPTH = 260.0       # side-wall Z span (back wall -> past umbrellas at z=55)

# Umbrella / light placement
UMBRELLA_POS_L = Gf.Vec3d(-70.0, 55.0, 55.0)
UMBRELLA_POS_R = Gf.Vec3d(70.0, 55.0, 55.0)
CANOPY_RADIUS = 42.0     # cm (~0.84 m canopy diameter)
LIGHT_INTENSITY = 15000.0
LIGHT_COLOR = Gf.Vec3f(1.0, 0.96, 0.90)   # warm-neutral

# Variant set switching the umbrella light source between the asset's own
# emissive "glow" geometry and an analytic UsdLux DiskLight.
LIGHTING_VARIANT_SET = "lightingMode"
LIGHTING_VARIANTS = ("emissive_geo", "lux")
DEFAULT_LIGHTING_VARIANT = "emissive_geo"
UMBRELLA_SIDES = ("Umbrella_L", "Umbrella_R")


def chart_center():
    """World-space approx center of the chip grid (chart faces +Z, y-up)."""
    total_h = (ROWS - 1) * CHIP_PITCH + CHIP_SIZE
    return Gf.Vec3d(0.0, BOARD_MARGIN + total_h / 2.0, 0.0)


# --------------------------------------------------------------------------- #
# Stage helpers
# --------------------------------------------------------------------------- #
def new_layer_stage(path, default_prim=None):
    """Create a fresh stage bound to *path* (overwriting), with our metadata."""
    if os.path.exists(path):
        os.remove(path)
    stage = Usd.Stage.CreateNew(path)
    stage.SetMetadata("metersPerUnit", METERS_PER_UNIT)
    UsdGeom.SetStageUpAxis(stage, UsdGeom.Tokens.y)
    if default_prim:
        stage.SetMetadata("defaultPrim", default_prim)
    return stage


def define_world(stage):
    """Define /World Xform and return it."""
    world = UsdGeom.Xform.Define(stage, ROOT)
    return world.GetPrim()


def aim_quat(from_axis, to_dir):
    """Quatf rotating unit *from_axis* onto *to_dir*.

    Single-axis alignment; leaves roll about *to_dir* unconstrained. Fine for
    symmetric emitters (disks), but NOT for keeping a model upright -- use
    aim_upright_quat for that.
    """
    rot = Gf.Rotation(Gf.Vec3d(from_axis).GetNormalized(),
                      Gf.Vec3d(to_dir).GetNormalized())
    return Gf.Quatf(rot.GetQuat())


def aim_upright_quat(aim_dir, up=(0.0, 1.0, 0.0)):
    """Quatf aiming the umbrella's canopy opening (local -X) along *aim_dir*
    while keeping local +Y aligned with world *up* (no roll/flip).

    Builds a full orthonormal basis so a 180-degree yaw stays a yaw instead of
    tumbling the model, which a bare from->to rotation is free to do.
    """
    d = Gf.Vec3d(*aim_dir).GetNormalized()
    xw = -d                                   # canopy is local -X, so +X -> -aim
    upv = Gf.Vec3d(*up)
    zw = Gf.Cross(xw, upv)
    if zw.GetLength() < 1e-6:                  # aim parallel to up: pick a fallback
        zw = Gf.Cross(xw, Gf.Vec3d(0.0, 0.0, 1.0))
    zw = zw.GetNormalized()
    yw = Gf.Cross(zw, xw).GetNormalized()      # right-handed: xw X yw = zw
    basis = Gf.Matrix3d(xw[0], xw[1], xw[2],
                        yw[0], yw[1], yw[2],
                        zw[0], zw[1], zw[2])
    return Gf.Quatf(basis.ExtractRotation().GetQuat())


def add_box(stage, prim_path, scale, translate, orient=None):
    """Reference geo/cube.usda and apply TRS. Returns prim.

    The referencing prim is authored *typeless* so the referenced Cube's type
    composes through (a Cube is Xformable, so the xformOps still apply). Typing
    it as Xform locally would override the Cube and drop the geometry.
    """
    prim = stage.DefinePrim(prim_path)
    prim.GetReferences().AddReference("../geo/cube.usda", "/Cube")
    xf = UsdGeom.Xformable(prim)
    xf.AddTranslateOp().Set(Gf.Vec3d(*translate))
    if orient is not None:
        xf.AddOrientOp().Set(orient)
    xf.AddScaleOp().Set(Gf.Vec3f(*scale))
    return prim


def bind_material(stage, prim, mat_path):
    """Bind material at *mat_path* to *prim* via MaterialBindingAPI."""
    mat = UsdShade.Material(stage.GetPrimAtPath(mat_path))
    UsdShade.MaterialBindingAPI.Apply(prim)
    UsdShade.MaterialBindingAPI(prim).Bind(mat)


# --------------------------------------------------------------------------- #
# geo/cube.usda , geo/sphere.usda
# --------------------------------------------------------------------------- #
def write_cube():
    path = os.path.join(GEO_DIR, "cube.usda")
    stage = new_layer_stage(path, default_prim="Cube")
    cube = UsdGeom.Cube.Define(stage, "/Cube")
    cube.CreateSizeAttr(1.0)   # unit cube, centered at origin
    cube.CreateExtentAttr([(-0.5, -0.5, -0.5), (0.5, 0.5, 0.5)])
    stage.GetRootLayer().Save()
    return path


def _icosphere(radius=0.5, subdivisions=0):
    """Icosphere by golden-ratio permutations: returns (points, faces, normals).

    12 verts / 20 tris at subdivisions=0; each level splits every triangle into
    4 (edge midpoints projected to the sphere). Normals are the unit vertex
    directions (spherical), so vertex-interpolated shading looks smooth."""
    t = (1.0 + 5.0 ** 0.5) / 2.0
    verts = [(-1, t, 0), (1, t, 0), (-1, -t, 0), (1, -t, 0),
             (0, -1, t), (0, 1, t), (0, -1, -t), (0, 1, -t),
             (t, 0, -1), (t, 0, 1), (-t, 0, -1), (-t, 0, 1)]
    faces = [(0, 11, 5), (0, 5, 1), (0, 1, 7), (0, 7, 10), (0, 10, 11),
             (1, 5, 9), (5, 11, 4), (11, 10, 2), (10, 7, 6), (7, 1, 8),
             (3, 9, 4), (3, 4, 2), (3, 2, 6), (3, 6, 8), (3, 8, 9),
             (4, 9, 5), (2, 4, 11), (6, 2, 10), (8, 6, 7), (9, 8, 1)]

    def unit(v):
        length = math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])
        return (v[0] / length, v[1] / length, v[2] / length)

    verts = [list(unit(v)) for v in verts]
    for _ in range(subdivisions):
        cache, new_faces = {}, []

        def midpoint(i, j):
            key = (min(i, j), max(i, j))
            if key not in cache:
                a, b = verts[i], verts[j]
                verts.append(list(unit(((a[0] + b[0]) / 2,
                                        (a[1] + b[1]) / 2,
                                        (a[2] + b[2]) / 2))))
                cache[key] = len(verts) - 1
            return cache[key]

        for a, b, c in faces:
            ab, bc, ca = midpoint(a, b), midpoint(b, c), midpoint(c, a)
            new_faces += [(a, ab, ca), (b, bc, ab), (c, ca, bc), (ab, bc, ca)]
        faces = new_faces

    points = [(v[0] * radius, v[1] * radius, v[2] * radius) for v in verts]
    return points, faces, verts  # verts are already unit-length normals


def write_sphere():
    """Referenceable unit sphere (r=0.5) as an icosphere mesh -- avoids Storm's
    polar tessellation of the implicit UsdGeom.Sphere."""
    path = os.path.join(GEO_DIR, "sphere.usda")
    stage = new_layer_stage(path, default_prim="Sphere")
    points, faces, normals = _icosphere(radius=0.5,
                                        subdivisions=SPHERE_SUBDIVISIONS)
    mesh = UsdGeom.Mesh.Define(stage, "/Sphere")
    mesh.CreatePointsAttr([Gf.Vec3f(*p) for p in points])
    mesh.CreateFaceVertexCountsAttr([3] * len(faces))
    indices = []
    for f in faces:
        indices.extend(f)
    mesh.CreateFaceVertexIndicesAttr(indices)
    mesh.CreateSubdivisionSchemeAttr(UsdGeom.Tokens.none)  # use authored normals
    mesh.CreateNormalsAttr([Gf.Vec3f(*n) for n in normals])
    mesh.SetNormalsInterpolation(UsdGeom.Tokens.vertex)
    mesh.CreateExtentAttr([(-0.5, -0.5, -0.5), (0.5, 0.5, 0.5)])
    stage.GetRootLayer().Save()
    return path


# --------------------------------------------------------------------------- #
# geo/numbers.usda -- 5x7 dot-matrix digit prototypes (0-9)
# --------------------------------------------------------------------------- #
def write_numbers():
    """Author digit prototypes /Numbers/digit_0..9 as grids of unit-cube cells.

    Each digit occupies cell space x in [0,5], y in [0,7], z in [-0.5,0.5].
    Consumers reference /Numbers/digit_<d> and apply a scale/translate. This
    prototype interface is fidelity-agnostic: the cube cells could later be
    swapped for extruded-outline meshes without changing consumers."""
    path = os.path.join(GEO_DIR, "numbers.usda")
    stage = new_layer_stage(path, default_prim="Numbers")
    UsdGeom.Scope.Define(stage, "/Numbers")
    for ch, rows in FONT_5X7.items():
        suf = glyph_suffix(ch)
        UsdGeom.Xform.Define(stage, "/Numbers/digit_%s" % suf)
        for r, row in enumerate(rows):
            for c, bit in enumerate(row):
                if bit != "1":
                    continue
                cube = UsdGeom.Cube.Define(
                    stage, "/Numbers/digit_%s/p%d_%d" % (suf, r, c))
                cube.CreateSizeAttr(1.0)
                cube.CreateExtentAttr([(-0.5, -0.5, -0.5), (0.5, 0.5, 0.5)])
                # row 0 is the top row, so flip r into +Y-up cell coordinates.
                UsdGeom.Xformable(cube).AddTranslateOp().Set(
                    Gf.Vec3d(c + 0.5, (6 - r) + 0.5, 0.0))
    stage.GetRootLayer().Save()
    return path


# --------------------------------------------------------------------------- #
# mtl/chip_materials.usda
# --------------------------------------------------------------------------- #
def _matte_preview_surface(stage, mat, shader_path, diffuse, color_space=None,
                           roughness=0.9, metallic=0.0):
    """Author a UsdPreviewSurface under *mat* and connect it.

    metallic=0 gives a matte dielectric (specular workflow); metallic=1 with a
    low roughness gives a chrome/mirror look (metallic workflow)."""
    shader = UsdShade.Shader.Define(stage, shader_path)
    shader.CreateIdAttr("UsdPreviewSurface")
    diff = shader.CreateInput("diffuseColor", Sdf.ValueTypeNames.Color3f)
    diff.Set(diffuse)
    if color_space:
        diff.GetAttr().SetColorSpace(color_space)
    shader.CreateInput("roughness", Sdf.ValueTypeNames.Float).Set(roughness)
    shader.CreateInput("metallic", Sdf.ValueTypeNames.Float).Set(metallic)
    if metallic > 0.0:
        shader.CreateInput("useSpecularWorkflow", Sdf.ValueTypeNames.Int).Set(0)
    else:
        shader.CreateInput("specularColor", Sdf.ValueTypeNames.Color3f).Set(
            Gf.Vec3f(0.02, 0.02, 0.02))
        shader.CreateInput("useSpecularWorkflow", Sdf.ValueTypeNames.Int).Set(1)
    mat.CreateSurfaceOutput().ConnectToSource(
        shader.CreateOutput("surface", Sdf.ValueTypeNames.Token))


def write_chip_materials():
    path = os.path.join(MTL_DIR, "chip_materials.usda")
    stage = new_layer_stage(path, default_prim="Materials")
    UsdGeom.Scope.Define(stage, "/Materials")
    for name, rgb8 in CHART:
        mname = mat_name(name)
        mat = UsdShade.Material.Define(stage, "/Materials/%s" % mname)
        _matte_preview_surface(
            stage, mat,
            "/Materials/%s/Surface" % mname,
            linear_color(rgb8),
            color_space=COLOR_SPACE,
            roughness=0.9)

    # Linear grayscale patches (5%..95%): value is authored directly as a
    # scene-linear reflectance, same matte surface as the color chips.
    for pct in GRAY_STEPS:
        gname = gray_mat_name(pct)
        v = srgb_to_linear(pct / 100.0)
        mat = UsdShade.Material.Define(stage, "/Materials/%s" % gname)
        _matte_preview_surface(
            stage, mat,
            "/Materials/%s/Surface" % gname,
            Gf.Vec3f(v, v, v),
            color_space=COLOR_SPACE,
            roughness=0.9)

    # Plate material: 10% perceptual gray (chips/patches sit on this).
    plate = UsdShade.Material.Define(stage, "/Materials/plate")
    pv = srgb_to_linear(PLATE_PERCEPTUAL)
    _matte_preview_surface(
        stage, plate, "/Materials/plate/Surface",
        Gf.Vec3f(pv, pv, pv),
        color_space=COLOR_SPACE,
        roughness=0.9)

    # Label ink: 75% perceptual gray for the dot-matrix number glyphs.
    ink = UsdShade.Material.Define(stage, "/Materials/label_ink")
    iv = srgb_to_linear(LABEL_INK_PERCEPTUAL)
    _matte_preview_surface(
        stage, ink, "/Materials/label_ink/Surface",
        Gf.Vec3f(iv, iv, iv),
        color_space=COLOR_SPACE,
        roughness=0.9)

    # Sphere materials: matte neutral trio (perceptual gray codes) + chrome.
    for name, code in SPHERE_TRIO:
        sv = srgb_to_linear(code / 255.0)
        m = UsdShade.Material.Define(stage, "/Materials/sph_%s" % name)
        _matte_preview_surface(
            stage, m, "/Materials/sph_%s/Surface" % name,
            Gf.Vec3f(sv, sv, sv),
            color_space=COLOR_SPACE,
            roughness=SPHERE_TRIO_ROUGHNESS)
    chrome = UsdShade.Material.Define(stage, "/Materials/sph_chrome")
    _matte_preview_surface(
        stage, chrome, "/Materials/sph_chrome/Surface",
        Gf.Vec3f(*SPHERE_CHROME_DIFFUSE),
        color_space=COLOR_SPACE,
        roughness=0.0, metallic=1.0)
    stage.GetRootLayer().Save()
    return path


# --------------------------------------------------------------------------- #
# mtl/studio_materials.usda
# --------------------------------------------------------------------------- #
def write_studio_materials():
    path = os.path.join(MTL_DIR, "studio_materials.usda")
    stage = new_layer_stage(path, default_prim="Materials")
    UsdGeom.Scope.Define(stage, "/Materials")

    black = UsdShade.Material.Define(stage, "/Materials/matte_black")
    _matte_preview_surface(stage, black, "/Materials/matte_black/Surface",
                           Gf.Vec3f(0.02, 0.02, 0.02),
                           color_space=COLOR_SPACE, roughness=1.0)

    grey = UsdShade.Material.Define(stage, "/Materials/dark_grey")
    _matte_preview_surface(stage, grey, "/Materials/dark_grey/Surface",
                           Gf.Vec3f(0.05, 0.05, 0.05),
                           color_space=COLOR_SPACE, roughness=1.0)
    stage.GetRootLayer().Save()
    return path


# --------------------------------------------------------------------------- #
# layers/chart.usda
# --------------------------------------------------------------------------- #
def write_chart(orientation=CHART_DEFAULT_ORIENTATION):
    """Author the chart. *orientation* is CHART_ORIENT_XZ (flat on the table,
    default) or CHART_ORIENT_ON_EDGE (upright). In both cases the chart is pushed
    away from the camera (-Z) by CHART_PUSHBACK."""
    path = os.path.join(LAYERS_DIR, "chart.usda")
    stage = new_layer_stage(path, default_prim="World")
    define_world(stage)

    # Pull in the chip material library under /World/Materials.
    materials = stage.DefinePrim("/World/Materials", "Scope")
    materials.GetReferences().AddReference("../mtl/chip_materials.usda",
                                           "/Materials")

    chart = UsdGeom.Xform.Define(stage, "/World/Chart")

    total_w = (COLS - 1) * CHIP_PITCH + CHIP_SIZE
    total_h = (ROWS - 1) * CHIP_PITCH + CHIP_SIZE

    # Backing board: matte black, slightly behind the chips (lower Z).
    board_w = total_w + 2 * BOARD_MARGIN
    board_h = total_h + 2 * BOARD_MARGIN
    board = add_box(
        stage, "/World/Chart/Board",
        scale=(board_w, board_h, BOARD_DEPTH),
        translate=(0.0, BOARD_MARGIN + total_h / 2.0, -CHIP_DEPTH / 2.0 - BOARD_DEPTH / 2.0))
    # Plate is linear 10% gray (matches the reference asset).
    bind_material(stage, board, "/World/Materials/plate")

    # Chips: row 0 of CHART is the TOP row of the physical chart.
    x0 = -(COLS - 1) * CHIP_PITCH / 2.0
    y_top = BOARD_MARGIN + total_h - CHIP_SIZE / 2.0
    for i, (name, _rgb) in enumerate(CHART):
        row, col = divmod(i, COLS)
        x = x0 + col * CHIP_PITCH
        y = y_top - row * CHIP_PITCH
        chip = add_box(
            stage, "/World/Chart/chip_%02d_%s" % (i + 1, name),
            scale=(CHIP_SIZE, CHIP_SIZE, CHIP_DEPTH),
            translate=(x, y, 0.0))
        bind_material(stage, chip, "/World/Materials/%s" % mat_name(name))

    # Orient/position the whole chart. Local layout is upright in XY with its
    # bottom edge at y=0 and face toward +Z. Ops compose as rotate-in-place then
    # translate, so the rotation pivots about the chart's near-bottom origin.
    xf = UsdGeom.Xformable(chart)
    if orientation == CHART_ORIENT_XZ:
        # Tip face-up into the XZ plane (+Z face -> +Y), then rest on the table:
        # the backing board sits on the tabletop with the chips on top of it.
        lift = CHIP_DEPTH / 2.0 + BOARD_DEPTH
        xf.AddTranslateOp().Set(Gf.Vec3d(0.0, lift, -CHART_PUSHBACK))
        xf.AddOrientOp().Set(
            Gf.Quatf(Gf.Rotation(Gf.Vec3d(1, 0, 0), -90.0).GetQuat()))
        print("tipping chart to XZ")
    else:  # CHART_ORIENT_ON_EDGE -- upright, as originally authored.
        xf.AddTranslateOp().Set(Gf.Vec3d(0.0, 0.0, -CHART_PUSHBACK))

    stage.GetRootLayer().Save()
    return path


def _orient_and_place(xformable, orientation, pushback, chip_depth):
    """Tip an upright (local XY, bottom at y=0, face +Z) layout into place.

    CHART_ORIENT_XZ tips the face up into the XZ plane and rests it on the table;
    otherwise it stays upright. Both are pushed away from the camera by pushback.
    """
    if orientation == CHART_ORIENT_XZ:
        lift = chip_depth / 2.0 + BOARD_DEPTH
        xformable.AddTranslateOp().Set(Gf.Vec3d(0.0, lift, -pushback))
        xformable.AddOrientOp().Set(
            Gf.Quatf(Gf.Rotation(Gf.Vec3d(1, 0, 0), -90.0).GetQuat()))
    else:  # CHART_ORIENT_ON_EDGE
        xformable.AddTranslateOp().Set(Gf.Vec3d(0.0, 0.0, -pushback))


def _place_glyph_string(stage, parent_path, tag, text, x_center, base_y, cell,
                        depth=LABEL_DEPTH):
    """Place *text* as dot-matrix glyphs centered at x_center, base at base_y.

    Glyphs reference the numbers.usda prototypes; 5 cells/digit, 1 cell gap."""
    num_w = (6 * len(text) - 1) * cell
    x_start = x_center - num_w / 2.0
    for k, ch in enumerate(text):
        prim = stage.DefinePrim("%s/%s_%d" % (parent_path, tag, k))
        prim.GetReferences().AddReference(
            "../geo/numbers.usda", "/Numbers/digit_%s" % glyph_suffix(ch))
        xf = UsdGeom.Xformable(prim)
        xf.AddTranslateOp().Set(Gf.Vec3d(x_start + k * 6 * cell, base_y, 0.0))
        xf.AddScaleOp().Set(Gf.Vec3f(cell, cell, depth))


def _asset_local_bounds(filename):
    """(min, size) of an asset's default prim in its own local units."""
    stage = Usd.Stage.Open(os.path.join(GEO_DIR, filename))
    bc = UsdGeom.BBoxCache(Usd.TimeCode.Default(),
                           ["default", "render", "proxy"], useExtentsHint=False)
    r = bc.ComputeWorldBound(stage.GetDefaultPrim()).ComputeAlignedRange()
    return r.GetMin(), r.GetSize()


# --------------------------------------------------------------------------- #
# layers/grayscale.usda
# --------------------------------------------------------------------------- #
def write_grayscale(orientation=CHART_DEFAULT_ORIENTATION):
    """Author the linear grayscale strip: a horizontal row of tall, narrow
    patches (5%..95%) spanning the Macbeth 6-chip width. Same orientation flag
    and construction as the color chart."""
    path = os.path.join(LAYERS_DIR, "grayscale.usda")
    stage = new_layer_stage(path, default_prim="World")
    define_world(stage)

    # Same material library as the color chips.
    materials = stage.DefinePrim("/World/Materials", "Scope")
    materials.GetReferences().AddReference("../mtl/chip_materials.usda",
                                           "/Materials")

    grid = UsdGeom.Xform.Define(stage, "/World/Grayscale")

    n = len(GRAY_STEPS)
    strip_w = (n - 1) * GRAY_PITCH + GRAY_CHIP_W        # == GRAY_TOTAL_W
    x0 = -(n - 1) * GRAY_PITCH / 2.0
    cell = LABEL_CELL

    def px(pct):
        return x0 + (pct // 5 - 1) * GRAY_PITCH         # patch center x

    # Local +Y runs away from the camera after the XZ tip. Layout, front->far:
    #   [percent labels] [patch row] [cube number labels] [solids row] [margin]
    row_y = BOARD_MARGIN + GRAY_CHIP_H / 2.0            # patch centers (unchanged)
    patch_top = row_y + GRAY_CHIP_H / 2.0
    cube_label_y = patch_top + LABEL_GAP_CELLS * cell   # label base above patches
    solids_bottom = cube_label_y + 7 * cell + LABEL_GAP_CELLS * cell
    solids_y = solids_bottom + CUBE_SIZE / 2.0          # cube/sphere centers
    board_h = solids_y + CUBE_SIZE / 2.0 + BOARD_MARGIN

    # Logo: scaled to the gray-chip height, its left edge one pitch right of 95.
    logo_min, logo_size = _asset_local_bounds(LOGO_ASSET)
    logo_scale = GRAY_CHIP_H / logo_size[1]
    logo_left_x = px(95) + GRAY_PITCH
    logo_right_x = logo_left_x + logo_size[0] * logo_scale

    # Backing board (linear 10% gray): grown on the far side for the solids and
    # extended to the right so the logo sits on the plate.
    x_left = -strip_w / 2.0 - BOARD_MARGIN
    x_right = logo_right_x + BOARD_MARGIN
    board_w = x_right - x_left
    board = add_box(
        stage, "/World/Grayscale/Board",
        scale=(board_w, board_h, BOARD_DEPTH),
        translate=((x_left + x_right) / 2.0, board_h / 2.0,
                   -GRAY_CHIP_DEPTH / 2.0 - BOARD_DEPTH / 2.0))
    bind_material(stage, board, "/World/Materials/plate")

    # Patches run left->right, darkest (5%) to lightest (95%).
    for pct in GRAY_STEPS:
        patch = add_box(
            stage, "/World/Grayscale/gray_%02d" % pct,
            scale=(GRAY_CHIP_W, GRAY_CHIP_H, GRAY_CHIP_DEPTH),
            translate=(px(pct), row_y, 0.0))
        bind_material(stage, patch, "/World/Materials/%s" % gray_mat_name(pct))

    # Labels (matte ink). Percent labels sit just in front of the patch row.
    UsdGeom.Xform.Define(stage, "/World/Grayscale/Labels")
    bind_material(stage, stage.GetPrimAtPath("/World/Grayscale/Labels"),
                  "/World/Materials/label_ink")
    pct_label_y = (row_y - GRAY_CHIP_H / 2.0) - (LABEL_GAP_CELLS + 7) * cell
    for pct in GRAY_STEPS:
        _place_glyph_string(stage, "/World/Grayscale/Labels", "lbl_%02d" % pct,
                            str(pct), px(pct), pct_label_y, cell)
    # L* label at the same front row, in the plate's (unchanged) left margin.
    lstar_x = x_left + BOARD_MARGIN / 2.0
    _place_glyph_string(stage, "/World/Grayscale/Labels", "lbl_Lstar",
                        "L*", lstar_x, pct_label_y, cell)

    # Solids row on the plate above the patches: neutral spheres and cubes,
    # resting on the plate face (bulge toward the camera after the tip).
    UsdGeom.Xform.Define(stage, "/World/Grayscale/Solids")
    sph_z = -GRAY_CHIP_DEPTH / 2.0 + SPHERE_TRIO_R
    cube_z = -GRAY_CHIP_DEPTH / 2.0 + CUBE_SIZE / 2.0
    for code, pct in GRAY_SPHERES:
        sph = stage.DefinePrim("/World/Grayscale/Solids/sph_%02d" % pct)
        sph.GetReferences().AddReference("../geo/sphere.usda", "/Sphere")
        xf = UsdGeom.Xformable(sph)
        xf.AddTranslateOp().Set(Gf.Vec3d(px(pct), solids_y, sph_z))
        xf.AddScaleOp().Set(Gf.Vec3f(2 * SPHERE_TRIO_R,
                                     2 * SPHERE_TRIO_R, 2 * SPHERE_TRIO_R))
        bind_material(stage, sph, "/World/Materials/%s" % _CODE_MAT[code])
    for code, pct in GRAY_CUBES:
        cube = stage.DefinePrim("/World/Grayscale/Solids/cube_%02d" % pct)
        cube.GetReferences().AddReference("../geo/cube.usda", "/Cube")
        xf = UsdGeom.Xformable(cube)
        xf.AddTranslateOp().Set(Gf.Vec3d(px(pct), solids_y, cube_z))
        xf.AddScaleOp().Set(Gf.Vec3f(CUBE_SIZE, CUBE_SIZE, CUBE_SIZE))
        bind_material(stage, cube, "/World/Materials/%s" % _CODE_MAT[code])
        # Number label (perceptual code) beneath each cube.
        _place_glyph_string(stage, "/World/Grayscale/Labels",
                            "lbl_cube_%02d" % pct, str(code), px(pct),
                            cube_label_y, cell)
    # "sRGB" heading to the left of the cube number labels.
    _place_glyph_string(stage, "/World/Grayscale/Labels", "lbl_srgb", "sRGB",
                        px(GRAY_CUBES[0][1]) - GRAY_PITCH, cube_label_y, cell)

    # Large chrome ball in the gap between the cube and sphere trios, above the
    # 50 chip. Vertically centered in the band between the chip tops and the
    # plate top; diameter = that band's extent / golden ratio.
    band_extent = board_h - patch_top
    big_r = band_extent / (2.0 * GOLDEN_RATIO)          # diameter = extent / phi
    big = stage.DefinePrim("/World/Grayscale/Solids/big")
    big.GetReferences().AddReference("../geo/sphere.usda", "/Sphere")
    xf = UsdGeom.Xformable(big)
    xf.AddTranslateOp().Set(Gf.Vec3d(px(50), (patch_top + board_h) / 2.0,
                                     -GRAY_CHIP_DEPTH / 2.0 + big_r))
    xf.AddScaleOp().Set(Gf.Vec3f(2 * big_r, 2 * big_r, 2 * big_r))
    bind_material(stage, big, "/World/Materials/sph_chrome")

    # The Met logo (Z-up asset -> its art lies in the same local XY plane as the
    # chips, so the strip's tip lays it flat, face up). Uniform scale to chip
    # height; left edge at logo_left_x, vertically centered on the patch row,
    # z-centered like the patches. Uses the asset's own materials.
    logo = stage.DefinePrim("/World/Grayscale/Logo")
    logo.GetReferences().AddReference("../geo/%s" % LOGO_ASSET)
    xf = UsdGeom.Xformable(logo)
    xf.AddTranslateOp().Set(Gf.Vec3d(
        logo_left_x - logo_min[0] * logo_scale,
        row_y - (logo_min[1] + logo_size[1] / 2.0) * logo_scale,
        -(logo_min[2] + logo_size[2] / 2.0) * logo_scale))
    xf.AddScaleOp().Set(Gf.Vec3f(logo_scale, logo_scale, logo_scale))

    _orient_and_place(UsdGeom.Xformable(grid), orientation,
                      GRAY_PUSHBACK, GRAY_CHIP_DEPTH)

    stage.GetRootLayer().Save()
    return path


# --------------------------------------------------------------------------- #
# layers/spheres.usda -- reference spheres, our implicit UsdGeom.Sphere
# --------------------------------------------------------------------------- #
def _place_sphere(stage, name, center, radius, material):
    """Reference geo/sphere.usda (r=0.5), scale to *radius*, bind *material*."""
    prim = stage.DefinePrim("/World/Spheres/%s" % name)
    prim.GetReferences().AddReference("../geo/sphere.usda", "/Sphere")
    xf = UsdGeom.Xformable(prim)
    xf.AddTranslateOp().Set(Gf.Vec3d(*center))
    xf.AddScaleOp().Set(Gf.Vec3f(2 * radius, 2 * radius, 2 * radius))
    bind_material(stage, prim, "/World/Materials/%s" % material)


def write_spheres():
    """The L* chrome reference ball, in the grayscale plate's left margin,
    centered on the patch row. (The neutral trio + cubes and the large chrome
    ball live with the strip in grayscale.usda.)"""
    path = os.path.join(LAYERS_DIR, "spheres.usda")
    stage = new_layer_stage(path, default_prim="World")
    define_world(stage)
    materials = stage.DefinePrim("/World/Materials", "Scope")
    materials.GetReferences().AddReference("../mtl/chip_materials.usda",
                                           "/Materials")
    UsdGeom.Xform.Define(stage, "/World/Spheres")

    board_w_gray = GRAY_TOTAL_W + 2 * BOARD_MARGIN
    plate_top_y = GRAY_CHIP_DEPTH / 2.0 + BOARD_DEPTH
    # Patch-row center in world Z (matches the grayscale patch centers).
    strip_center_z = -GRAY_PUSHBACK - (BOARD_MARGIN + GRAY_CHIP_H / 2.0)

    # L* ball: in the plate's left margin, centered on the strip, resting on plate.
    lstar_x = -board_w_gray / 2.0 + BOARD_MARGIN / 2.0
    _place_sphere(stage, "lstar",
                  (lstar_x, plate_top_y + SPHERE_LSTAR_R, strip_center_z),
                  SPHERE_LSTAR_R, "sph_chrome")

    stage.GetRootLayer().Save()
    return path


#----------------------
# Reference
#----------------------

def _asset_target_prim(rel_path):
    """Prim path to reference from *rel_path* (relative to LAYERS_DIR).

    Prefers the asset's declared defaultPrim; falls back to its first root prim.
    Without this, AddReference() with no prim path resolves to <defaultPrim>,
    which this asset does not declare -> unresolved reference -> nothing drawn.
    """
    abs_path = os.path.normpath(os.path.join(LAYERS_DIR, rel_path))
    asset = Usd.Stage.Open(abs_path)
    dp = asset.GetDefaultPrim()
    if dp and dp.IsValid():
        return dp.GetPath()
    roots = asset.GetPseudoRoot().GetChildren()
    return roots[0].GetPath() if roots else None


def _placeReferenceAsset(stage, name, path):
    """The reference asset being matched procedurally
    """

    # Add a prim to hold the reference. No transform ops because it should live
    # canonically at the natural origin. The asset has no defaultPrim, so we
    # must name the target prim explicitly or the reference stays unresolved.
    grp = UsdGeom.Xform.Define(stage, "/World/Reference/%s" % name)
    target = _asset_target_prim(path)
    if target:
        grp.GetPrim().GetReferences().AddReference(path, target)
    else:
        grp.GetPrim().GetReferences().AddReference(path)

    # The asset ships its own baked lights (e.g. a DomeLight). This is a
    # measurement reference, not a light source, so deactivate them and let our
    # umbrella lighting stay authoritative.
    lights = [p.GetPath() for p in Usd.PrimRange(grp.GetPrim())
              if p.HasAPI(UsdLux.LightAPI)]
    for light_path in lights:
        stage.OverridePrim(light_path).SetActive(False)



# --------------------------------------------------------------------------- #
# layers/lighting.usda
# --------------------------------------------------------------------------- #
def _umbrella_with_light(stage, name, pos, target):
    """Umbrella instance whose canopy opening (local -X) faces *target*, with a
    parented DiskLight that emits in the same direction.

    *aim_dir* is the direction FROM the umbrella TO the target; using the raw
    target point instead would aim relative to the world origin (askew).
    """
    aim_dir = (Gf.Vec3d(pos) - Gf.Vec3d(target)).GetNormalized()

    grp = UsdGeom.Xform.Define(stage, "/World/Lighting/%s" % name)
    grp.AddTranslateOp().Set(pos)
    # Aim the canopy opening (local -X) toward the target, staying upright.
    grp.AddOrientOp().Set(aim_upright_quat(aim_dir))

    # Umbrella geometry instance (references usdz defaultPrim).
    umb = UsdGeom.Xform.Define(stage, "/World/Lighting/%s/Umbrella" % name)
    umb.GetPrim().GetReferences().AddReference("../geo/umbrella.usdz")

    # DiskLight parented under the (already-aimed) umbrella group. Map the disk's
    # emit axis (-Z) onto the canopy opening (group local -X), then add a pi spin
    # about Y (final step) so it emits toward the facing umbrella instead of out
    # toward the walls.
    light = UsdLux.DiskLight.Define(stage, "/World/Lighting/%s/Key" % name)
    lx = light.GetPrim()
    xf = UsdGeom.Xformable(lx)
    xf.AddTranslateOp().Set(Gf.Vec3d(-5.0, 0.0, 0.0))     # nudge toward opening
    aim = aim_quat(Gf.Vec3d(0, 0, -1), Gf.Vec3d(-1, 0, 0))
    spin_y = Gf.Quatf(Gf.Rotation(Gf.Vec3d(0, 1, 0), 180.0).GetQuat())
    xf.AddOrientOp().Set(spin_y * aim)
    light.CreateRadiusAttr(CANOPY_RADIUS)
    light.CreateIntensityAttr(LIGHT_INTENSITY)
    light.CreateColorAttr(LIGHT_COLOR)
    light.CreateNormalizeAttr(True)


def _glow_emissive_targets(side):
    """(attr_path, value) overrides that silence the umbrella's glow emission.

    The umbrella is a referenced asset, so its attribute types come from the
    reference arc.  ``repair_materialx_colors.py`` normalizes those to
    ``color3f``; if an unrepaired ``float3`` asset is referenced anyway,
    ``write_materialx_colors()`` promotes the override to color3f in a layer
    stronger than the lighting reference arc.
    """
    base = "/World/Lighting/%s/Umbrella/material/glow" % side
    return [
        ("%s/UsdPreviewSurface/UsdPreviewSurfaceShader.inputs:emissiveColor" % base,
         Gf.Vec3f(0, 0, 0)),
        ("%s/AdobeStandardMaterial_4_0/AdobeStandardMaterial_4_0Shader"
         ".inputs:emissiveIntensity" % base, 0.0),
    ]


def author_lighting_variants(stage):
    """Add the lightingMode variant set on /World/Lighting.

    emissive_geo: DiskLights off; the umbrella's own glow geometry emits.
    lux:          DiskLights on; the umbrella glow emission is zeroed so the
                  umbrella stays a visible prop without double-lighting.
    """
    lighting = stage.GetPrimAtPath("/World/Lighting")
    vset = lighting.GetVariantSets().AddVariantSet(LIGHTING_VARIANT_SET)
    for v in LIGHTING_VARIANTS:
        vset.AddVariant(v)

    vset.SetVariantSelection("emissive_geo")
    with vset.GetVariantEditContext():
        for side in UMBRELLA_SIDES:
            stage.OverridePrim("/World/Lighting/%s/Key" % side).SetActive(False)

    vset.SetVariantSelection("lux")
    with vset.GetVariantEditContext():
        for side in UMBRELLA_SIDES:
            stage.OverridePrim("/World/Lighting/%s/Key" % side).SetActive(True)
            for attr_path, value in _glow_emissive_targets(side):
                attr = stage.GetAttributeAtPath(attr_path)
                if attr:
                    attr.Set(value)

    # Self-consistent default for standalone opening; the top assembly asserts
    # the authoritative selection.
    vset.SetVariantSelection(DEFAULT_LIGHTING_VARIANT)


def write_lighting():
    path = os.path.join(LAYERS_DIR, "lighting.usda")
    stage = new_layer_stage(path, default_prim="World")
    define_world(stage)
    UsdGeom.Xform.Define(stage, "/World/Lighting")

    # The two umbrellas face each other across the chart (photographic ref).
    _umbrella_with_light(stage, "Umbrella_L", UMBRELLA_POS_L, UMBRELLA_POS_R)
    _umbrella_with_light(stage, "Umbrella_R", UMBRELLA_POS_R, UMBRELLA_POS_L)
    author_lighting_variants(stage)
    stage.GetRootLayer().Save()
    return path

def write_reference():
    path = os.path.join(LAYERS_DIR, "reference.usda")
    stage = new_layer_stage(path, default_prim="World")
    define_world(stage)
    UsdGeom.Xform.Define(stage, "/World/Reference")
    _placeReferenceAsset(stage, "RefGrayStrip", "../geo/MMA_Grayscale_sRGB_Copylight_Beta1.1.usdz")
    stage.GetRootLayer().Save()
    return path


# --------------------------------------------------------------------------- #
# layers/studio.usda
# --------------------------------------------------------------------------- #
def write_studio():
    path = os.path.join(LAYERS_DIR, "studio.usda")
    stage = new_layer_stage(path, default_prim="World")
    define_world(stage)

    # Studio material library under /World/Materials (composes with chart's).
    materials = stage.DefinePrim("/World/Materials", "Scope")
    materials.GetReferences().AddReference("../mtl/studio_materials.usda",
                                           "/Materials")

    UsdGeom.Xform.Define(stage, "/World/Studio")

    # Tabletop: top surface at y=0, no legs.
    table = add_box(stage, "/World/Studio/Table",
                    scale=(TABLE_W, TABLE_H, TABLE_D),
                    translate=(0.0, -TABLE_H / 2.0, 0.0))
    bind_material(stage, table, "/World/Materials/matte_black")

    # Side walls run from the back wall forward, past the umbrellas.
    side_center_z = WALL_BACK_Z + WALL_DEPTH / 2.0

    # Back wall (behind chart, -Z).
    back = add_box(stage, "/World/Studio/WallBack",
                   scale=(WALL_WIDTH, WALL_H, WALL_THK),
                   translate=(0.0, WALL_H / 2.0, WALL_BACK_Z))
    bind_material(stage, back, "/World/Materials/dark_grey")

    # Side walls (+/- X), beyond the umbrellas.
    left = add_box(stage, "/World/Studio/WallLeft",
                   scale=(WALL_THK, WALL_H, WALL_DEPTH),
                   translate=(-WALL_SIDE_X, WALL_H / 2.0, side_center_z))
    bind_material(stage, left, "/World/Materials/dark_grey")

    right = add_box(stage, "/World/Studio/WallRight",
                    scale=(WALL_THK, WALL_H, WALL_DEPTH),
                    translate=(WALL_SIDE_X, WALL_H / 2.0, side_center_z))
    bind_material(stage, right, "/World/Materials/dark_grey")

    stage.GetRootLayer().Save()
    return path


# --------------------------------------------------------------------------- #
# layers/annotations.usda
# --------------------------------------------------------------------------- #
def write_annotations():
    path = os.path.join(LAYERS_DIR, "annotations.usda")
    stage = new_layer_stage(path, default_prim="World")
    define_world(stage)
    ann = UsdGeom.Scope.Define(stage, "/World/Annotations")
    ann.GetPrim().SetDocumentation(
        "Placeholder for chart annotations (patch labels, reference values, "
        "measurement overlays). Empty for now.")
    stage.GetRootLayer().Save()
    return path


# --------------------------------------------------------------------------- #
# colorchecker_env.usda (top assembly)
# --------------------------------------------------------------------------- #
def write_assembly():
    path = os.path.join(BASE, "colorchecker_env.usda")
    if os.path.exists(path):
        os.remove(path)
    stage = Usd.Stage.CreateNew(path)
    stage.SetMetadata("metersPerUnit", METERS_PER_UNIT)
    UsdGeom.SetStageUpAxis(stage, UsdGeom.Tokens.y)
    stage.SetMetadata("defaultPrim", "World")

    root = stage.GetRootLayer()
    # Strongest first: lighting can override chart/studio if needed.
    root.subLayerPaths = [
        "layers/lighting.usda",
        "layers/chart.usda",
        "layers/grayscale.usda",
        "layers/spheres.usda",
        "layers/studio.usda",
        "layers/annotations.usda",
        "layers/reference.usda"
    ]
    root.documentation = (
        "Canonical ColorChecker color-test environment. Composed from four "
        "conceptual sublayers (lighting, chart, studio, annotations). Units: cm, "
        "Y-up.")

    # Authoritative lighting-mode selection lives here at the top level: default
    # to the umbrella's emissive geometry.
    lighting = stage.OverridePrim("/World/Lighting")
    lighting.GetVariantSets().SetSelection(
        LIGHTING_VARIANT_SET, DEFAULT_LIGHTING_VARIANT)

    # Author a whole-scene extentsHint on the root so viewers frame the full
    # environment. Without it, framing latches onto a child's computed extent
    # (the reference asset) and opens too zoomed in.
    world = stage.GetPrimAtPath("/World")
    bbox_cache = UsdGeom.BBoxCache(
        Usd.TimeCode.Default(),
        [UsdGeom.Tokens.default_, UsdGeom.Tokens.render, UsdGeom.Tokens.proxy],
        useExtentsHint=False)
    model = UsdGeom.ModelAPI(world)
    # Compute both bounds up front, while the cache is fresh: authoring the
    # extentsHint below invalidates the cache, so a later ComputeWorldBound would
    # return the empty/infinite sentinel.
    scene_range = bbox_cache.ComputeWorldBound(world).ComputeAlignedRange()
    hint = model.ComputeExtentsHint(bbox_cache)
    if hint:
        model.SetExtentsHint(hint)

    # A wide review camera framed on the whole environment. The reference asset's
    # own (100mm telephoto) cameras are kept for ground-truth alignment; this one
    # gives a sensible overview to open through.
    _author_review_camera(stage, scene_range)

    root.Save()
    return path


# --------------------------------------------------------------------------- #
# layers/materialx_colors.usda (MaterialX type repair)
# --------------------------------------------------------------------------- #
MATERIALX_COLOR_INPUTS = ("diffuseColor", "emissiveColor", "specularColor")


def _materialx_color_values(stage):
    """Collect constant color inputs that MaterialX would read as vector3.

    Returns a mapping of prim path -> {input name: color value}.  Connected
    inputs are skipped: ``UsdUVTexture.rgb`` is already declared as color3 in
    the MaterialX UsdPreviewSurface node library.
    """
    found = {}
    for prim in stage.Traverse():
        if not prim.IsA(UsdShade.Shader):
            continue
        shader = UsdShade.Shader(prim)
        if shader.GetIdAttr().Get() != "UsdPreviewSurface":
            continue
        for inp in shader.GetInputs():
            name = inp.GetBaseName()
            if name not in MATERIALX_COLOR_INPUTS:
                continue
            attr = inp.GetAttr()
            if attr.GetTypeName() == Sdf.ValueTypeNames.Color3f:
                continue
            if inp.HasConnectedSource():
                continue
            value = attr.Get()
            if value is None:
                continue
            found.setdefault(prim.GetPath(), {})[name] = Gf.Vec3f(*value)
    return found


def _ensure_over_prim_spec(base_spec, rel_path):
    """Return the over prim spec at *rel_path*, creating name children."""
    spec = base_spec
    for comp in rel_path.split("/"):
        if not comp:
            continue
        child = spec.nameChildren.get(comp)
        if child is None:
            child = Sdf.PrimSpec(spec, comp, Sdf.SpecifierOver)
        spec = child
    return spec


def _author_color3_spec(base_spec, rel_path, name, value):
    """Author an ``inputs:<name>`` attribute as color3f under *base_spec*."""
    spec = _ensure_over_prim_spec(base_spec, rel_path)
    prop_name = "inputs:" + name
    existing = spec.properties.get(prop_name)
    if existing is not None:
        spec.RemoveProperty(existing)
    attr = Sdf.AttributeSpec(
        spec, prop_name, Sdf.ValueTypeNames.Color3f)
    attr.default = value


def write_materialx_colors():
    """Promote UsdPreviewSurface color inputs from float3 to color3.

    The chart/studio materials authored here already use ``color3f``.  The
    referenced umbrella and grayscale USDZ assets, however, were exported with
    ``float3`` diffuse/emissive/specular inputs.  MaterialX 1.39 reads those as
    vector3 and reports e.g.::

        node 'Surface' input 'emissiveColor' does not match MaterialX
        (declared color3, authored vector3)

    Reference-arc opinions are stronger than opinions in the layer that
    introduces the reference, so the authored ``color3f`` must live in a layer
    that is stronger than both ``lighting.usda`` and ``reference.usda``.  This
    function writes that layer and puts it first in the assembly's subLayers.
    """
    assembly = os.path.join(BASE, "colorchecker_env.usda")
    layer_path = os.path.join(LAYERS_DIR, "materialx_colors.usda")
    if os.path.exists(layer_path):
        os.remove(layer_path)

    stage = Usd.Stage.Open(assembly, Usd.Stage.LoadAll)
    lighting = stage.GetPrimAtPath("/World/Lighting")
    vset = lighting.GetVariantSets().GetVariantSet(LIGHTING_VARIANT_SET)
    default_selection = vset.GetVariantSelection()

    # The umbrella's glow differs between lighting variants, so author those
    # values inside matching variant specs (emissive_geo on, lux off).
    variant_colors = {}
    for variant in LIGHTING_VARIANTS:
        vset.SetVariantSelection(variant)
        variant_colors[variant] = {
            path: inputs for path, inputs in _materialx_color_values(stage).items()
            if str(path).startswith("/World/Lighting/")
        }
    vset.SetVariantSelection(default_selection)

    constant_colors = {
        path: inputs for path, inputs in _materialx_color_values(stage).items()
        if not str(path).startswith("/World/Lighting/")
    }

    count = sum(len(inputs) for inputs in constant_colors.values())
    count += sum(len(inputs)
                 for path_values in variant_colors.values()
                 for inputs in path_values.values())
    if count == 0:
        print("MaterialX color inputs already use color3f")
        return None

    repair = Sdf.Layer.CreateNew(layer_path)
    world_spec = Sdf.CreatePrimInLayer(repair, "/World")
    world_spec.specifier = Sdf.SpecifierOver
    for path, inputs in constant_colors.items():
        rel = str(path)[len("/World/"):]
        for name, value in inputs.items():
            _author_color3_spec(world_spec, rel, name, value)

    lighting_spec = Sdf.CreatePrimInLayer(repair, "/World/Lighting")
    lighting_spec.specifier = Sdf.SpecifierOver
    for variant in LIGHTING_VARIANTS:
        Sdf.CreateVariantInLayer(
            repair, "/World/Lighting", LIGHTING_VARIANT_SET, variant)
    for variant, path_values in variant_colors.items():
        variant_spec = lighting_spec.variantSets[
            LIGHTING_VARIANT_SET].variants[variant]
        for path, inputs in path_values.items():
            rel = str(path)[len("/World/Lighting/"):]
            for name, value in inputs.items():
                _author_color3_spec(variant_spec.primSpec, rel, name, value)

    repair.Save()

    # Strongest first: this layer must outrank the reference arcs in
    # lighting.usda and reference.usda.
    root = stage.GetRootLayer()
    layer_rel = "layers/materialx_colors.usda"
    root.subLayerPaths = [layer_rel] + [
        p for p in root.subLayerPaths if p != layer_rel]
    root.Save()

    print("Promoted %d MaterialX color inputs to color3f" % count)
    return layer_path


def _author_review_camera(stage, scene_range, fov_v_deg=50.0):
    """Define /World/ReviewCam looking down -Z, framing *scene_range*."""
    mn, mx = scene_range.GetMin(), scene_range.GetMax()
    center = (mn + mx) * 0.5
    radius = 0.5 * (mx - mn).GetLength()

    half_fov = math.radians(fov_v_deg / 2.0)
    distance = radius / math.sin(half_fov) * 1.15          # 15% margin
    # USD cameras look down local -Z with +Y up, so a pure +Z translate frames
    # the scene head-on with no rotation needed.
    eye = Gf.Vec3d(center[0], center[1], center[2] + distance)

    cam = UsdGeom.Camera.Define(stage, "/World/ReviewCam")
    UsdGeom.Xformable(cam).AddTranslateOp().Set(eye)
    cam.CreateProjectionAttr(UsdGeom.Tokens.perspective)

    v_aperture, h_aperture = 24.0, 36.0                    # 3:2, unit-agnostic
    focal = (v_aperture / 2.0) / math.tan(half_fov)
    cam.CreateFocalLengthAttr(focal)
    cam.CreateHorizontalApertureAttr(h_aperture)
    cam.CreateVerticalApertureAttr(v_aperture)
    cam.CreateClippingRangeAttr(
        Gf.Vec2f(max(1.0, distance - radius * 1.2), distance + radius * 1.2))
    return cam


# --------------------------------------------------------------------------- #
# main
# --------------------------------------------------------------------------- #
def main():
    os.makedirs(LAYERS_DIR, exist_ok=True)
    os.makedirs(GEO_DIR, exist_ok=True)
    os.makedirs(MTL_DIR, exist_ok=True)

    written = []
    written.append(write_cube())
    written.append(write_sphere())
    written.append(write_numbers())
    written.append(write_chip_materials())
    written.append(write_studio_materials())
    written.append(write_chart())
    written.append(write_grayscale())
    written.append(write_spheres())
    written.append(write_lighting())
    written.append(write_studio())
    written.append(write_annotations())
    written.append(write_reference())
    written.append(write_assembly())
    materialx_layer = write_materialx_colors()
    if materialx_layer:
        written.append(materialx_layer)

    print("Wrote %d files:" % len(written))
    for p in written:
        print("  %s" % os.path.relpath(p, BASE))


if __name__ == "__main__":
    main()
