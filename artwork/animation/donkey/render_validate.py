"""Render an editable Donkey scene and record independent acting/loop closure."""
import bpy
import hashlib
import json
import os
import sys

out = os.path.abspath(sys.argv[sys.argv.index('--') + 1])
scene = bpy.context.scene
slug = os.path.basename(out)
frame_count = scene.frame_end
fps = scene.render.fps
hero = scene['Hero frame']
prefs = bpy.context.preferences.addons['cycles'].preferences
prefs.compute_device_type = 'METAL'
prefs.get_devices()
metal = [device.name for device in prefs.devices if device.type == 'METAL']
if not metal:
    raise RuntimeError('No Cycles Metal GPU is available')
print('Cycles Metal GPU:', ', '.join(metal), flush=True)
for device in prefs.devices:
    device.use = device.type == 'METAL'
scene.cycles.device = 'GPU'
objects = [o for o in scene.objects if o.animation_data]


def pose(frame):
    scene.frame_set(frame)
    bpy.context.view_layer.update()
    return {o.name: {'local': list(o.location) + list(o.rotation_euler) + list(o.scale),
                     'world': [v for row in o.matrix_world for v in row]} for o in objects}


first, closure = pose(1), pose(frame_count + 1)
error = max(abs(a - b) for name in first for field in ('local', 'world')
            for a, b in zip(first[name][field], closure[name][field]))
assert error < 1e-6, (error, 'Loop does not close')
motion = {name: 0. for name in first}
poses = {}
sample_frames = {1, hero, frame_count, *(frame_count * i // 6 for i in range(1, 6))}
for frame in range(1, frame_count + 1):
    current = pose(frame)
    for name in motion:
        motion[name] = max(motion[name], max(abs(a - b) for a, b in zip(first[name]['local'], current[name]['local'])))
    if frame in sample_frames:
        poses[str(frame)] = current
changing = {name: value for name, value in motion.items() if value > 1e-5}
if slug == 'donkey-sideeye':
    assert all(motion[f'ACTOR • gaze {side}'] > .4 for side in (-1, 1)), 'Both eyes should look sideways'
    assert motion['ACTOR • ear -1'] > .6 and motion['ACTOR • ear 1'] < .1, 'The ears should move asymmetrically'
else:
    assert len(changing) >= 12, ('Too few independently changing controls', changing)
assert all(not image.filepath for image in bpy.data.images if image.type != 'RENDER_RESULT'), 'External bitmap texture'
proof = {
    'character': 'Donkey', 'slug': slug, 'renderer': f'Blender {bpy.app.version_string} Cycles Metal',
    'gpu': metal, 'resolution': [512, 512], 'rgbaMaster': True, 'frames': frame_count,
    'fps': fps, 'seconds': frame_count / fps, 'pngPreviewFrame': hero,
    'loopClosureFrame': frame_count + 1, 'loopMaximumTransformError': error,
    'keyedObjects': len(objects), 'independentlyChangingLocalControls': changing,
    'meshes': sum(o.type == 'MESH' for o in scene.objects),
    'curvesAndEditableText': sum(o.type in ('CURVE', 'FONT') for o in scene.objects),
    'acting': scene['Acting'], 'representativeControlPoses': poses,
    'source': 'Original procedurally modelled editable 3D quadruped. No downloaded models, image planes, provider graphics or external requests.',
}
os.makedirs(os.path.join(out, 'frames'), exist_ok=True)
scene.frame_start = 1
scene.render.filepath = os.path.join(out, 'frames', slug + '-')
bpy.ops.render.render(animation=True)
paths = [os.path.join(out, 'frames', slug + '-%04d.png' % f) for f in range(1, frame_count + 1)]
hashes = [hashlib.sha256(open(p, 'rb').read()).hexdigest() for p in paths]
proof['renderedMasterFrames'] = len(hashes)
proof['distinctMasterFrameHashes'] = len(set(hashes))
assert 12 * len(set(hashes)) >= 11 * frame_count, 'Unexpectedly static master sequence'
with open(os.path.join(out, 'animation-proof.json'), 'w') as f:
    json.dump(proof, f, indent=2)
print(json.dumps({k: v for k, v in proof.items() if k != 'representativeControlPoses'}, indent=2))
