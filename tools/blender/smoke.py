"""Check modeling, Cycles CPU rendering, and .blend round-trip without a display."""
from pathlib import Path
import tempfile
import bpy

output = Path(tempfile.mkdtemp(prefix='verify-', dir=Path.cwd() / '.tmp/blender'))
scene = bpy.context.scene
bpy.ops.object.select_all(action='SELECT')
bpy.ops.object.delete()
bpy.ops.mesh.primitive_monkey_add()
model = bpy.context.object
model.name = 'DojoSmoke'
bpy.ops.object.shade_smooth()
model.modifiers.new('Smooth', 'SUBSURF').render_levels = 2
bpy.ops.object.camera_add(location=(2, -6, 2))
scene.camera = bpy.context.object
scene.camera.rotation_euler = (-scene.camera.location).to_track_quat('-Z', 'Y').to_euler()
bpy.ops.object.light_add(type='AREA', location=(-2, -3, 4))
light = bpy.context.object
light.rotation_euler = (-light.location).to_track_quat('-Z', 'Y').to_euler()
light.data.energy = 500
light.data.size = 4
scene.render.engine = 'CYCLES'
scene.cycles.device = 'CPU'
scene.cycles.samples = 4
scene.render.resolution_x = scene.render.resolution_y = 256
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = 'PNG'
scene.render.filepath = '//preview.png'
blend = output / 'smoke.blend'
image = output / 'preview.png'
bpy.ops.wm.save_as_mainfile(filepath=str(blend))
bpy.ops.wm.open_mainfile(filepath=str(blend))
assert bpy.context.scene.objects['DojoSmoke'].type == 'MESH'
bpy.ops.render.render(write_still=True)
assert image.read_bytes().startswith(b'\x89PNG\r\n\x1a\n')
print('BLENDER_SMOKE_OK', bpy.app.version_string, image)
