import * as T from '../lib/three.module.js';
import { GLTFLoader } from '../lib/GLTFLoader.js';
import { MeshoptDecoder } from '../lib/meshopt_decoder.module.js';
import { clamp } from './data.js?v=4';

export const balloonCenter = 4.9512;
const shell = new T.Sphere(new T.Vector3(0, balloonCenter, 0), 0.405);
const wireEnd = new T.Vector3(0, -4.578, 0);

async function loadRig() {
  const response = await fetch('./flight.glb.gz');
  if (!response.ok) throw new Error('Flight model request failed (' + response.status + ')');
  // Python's static server sends the gzip file as-is. If a server sets
  // Content-Encoding instead, fetch has already unpacked the body.
  const glb = response.headers.get('Content-Encoding') === 'gzip'
    ? response : new Response(response.body.pipeThrough(new DecompressionStream('gzip')));
  return new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).parseAsync(await glb.arrayBuffer(), './');
}

// Fit only the rig pass. A fixed submillimetre near plane loses the depth
// difference between a cell's silicon and aluminium faces as we zoom out.
export function fitRigCamera(camera, pivot) {
  const eye = pivot.worldToLocal(camera.position.clone());
  const radius = Math.hypot(eye.x, eye.z);
  // A 10 cm radius around the moving lines also encloses the probe. The
  // balloon bound includes the external valve. Keep room for close flybys.
  const lines = Math.hypot(radius, eye.y - clamp(eye.y, -4.6, 4.55)) - 0.10;
  const balloon = Math.hypot(radius, eye.y - balloonCenter) - 0.43;
  camera.near = Math.max(0.0006, 0.25 * Math.min(lines, balloon));
  camera.far = Math.hypot(radius, eye.y) + 5.5;
  camera.updateProjectionMatrix();
}

// The GLB has real-scale conductors. Deflect only the free spans, pinning the
// endpoints in the adhesive and inside the orange tape.
function flex(mesh, clock, lower) {
  const m = (mesh.material = mesh.material.clone());
  const y = mesh.position.y;
  m.onBeforeCompile = (shader) => {
    shader.uniforms.breeze = clock;
    shader.vertexShader =
      'uniform float breeze;\n' +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        `
      #include <begin_vertex>
      float height=position.y+${y.toFixed(9)};
      float f=clamp(${lower ? '(-height-.055)/4.523' : '(height-.003)/4.524'},0.,1.);
      float w=breeze;
      float amp=${lower ? 'smoothstep(0.,.28,f)' : 'sin(3.14159265*f)'};
      transformed.x+=amp*(.0028*sin(16.*f+w*1.05)+.0015*sin(43.*f-w*1.41)${lower ? '+f*.024*sin(4.*f+w*.71)' : ''});
      transformed.z+=amp*(.0031*sin(21.*f-w*.87)${lower ? '+f*.016*sin(7.*f+w*.55)' : ''});
    `,
      );
  };
  m.customProgramCacheKey = () => mesh.name;
}

export class Rig {
  constructor(renderer, onReady) {
    this.scene = new T.Scene();
    this.clock = { value: 0 };
    this.sun = new T.DirectionalLight(0xfffbef, 3);
    this.sky = new T.HemisphereLight(0xe1f4ff, 0x94bddc, 1);
    this.scene.add(this.sky, this.sun);
    this.pivot = new T.Group();
    this.scene.add(this.pivot);
    this.photoTargets = { probe: [], balloon: [shell] };
    this.pointerRay = new T.Raycaster();
    this.inversePivot = new T.Matrix4();
    // Directional environment for specular daylight on foil, resin and film.
    const canvas = document.createElement('canvas');
    canvas.width = 1024;
    canvas.height = 512;
    const ctx = canvas.getContext('2d');
    const ramp = ctx.createLinearGradient(0, 0, 0, 512);
    for (const [x, color] of [
      [0, '#3865ad'],
      [0.32, '#7bbbf8'],
      [0.485, '#f2faff'],
      [0.51, '#b6d8e8'],
      [0.63, '#4c7e9d'],
      [1, '#0b294a'],
    ])
      ramp.addColorStop(x, color);
    ctx.fillStyle = ramp;
    ctx.fillRect(0, 0, 1024, 512);
    for (let i = 0; i < 300; i++) {
      ctx.fillStyle = 'rgba(255,255,255,.25)';
      ctx.beginPath();
      ctx.ellipse(
        (Math.sin(i * 14.7) * 0.5 + 0.5) * 1024,
        335 + 65 * Math.sin(i * 4),
        12 + (i % 44),
        2 + (i % 6),
        0,
        0,
        Math.PI * 2,
      );
      ctx.fill();
    }
    const texture = new T.CanvasTexture(canvas);
    texture.mapping = T.EquirectangularReflectionMapping;
    texture.colorSpace = T.SRGBColorSpace;
    const pmrem = new T.PMREMGenerator(renderer);
    this.scene.environment = pmrem.fromEquirectangular(texture).texture;
    pmrem.dispose();
    texture.dispose();
    this.ready = loadRig()
      .then(({ scene }) => {
        // Cache small boxes for the individual parts in the rig's own frame.
        // The clear envelope uses its physical sphere, excluding the long wires.
        scene.updateMatrixWorld(true);
        scene.traverse(group => {
          // The GLB is rigid. Only its parent pivot and the wire shader
          // animate. Keep the loaded local transforms for all child meshes.
          group.matrixAutoUpdate = false;
          const probe = group.name.startsWith('Probe');
          if (!probe && !group.name.startsWith('Envelope')) return;
          group.traverse(part => {
            if (!part.isMesh || (!probe && !/^(Valve|Tape)/.test(part.material.name))) return;
            const box = new T.Box3().setFromObject(part).expandByScalar(0.001);
            this.photoTargets[probe ? 'probe' : 'balloon'].push(box);
          });
        });
        this.pivot.add(scene);
        scene.traverse((o) => {
          if (!o.isMesh) return;
          const m = o.material;
          if (m.transmission > 0) {
            m.transmission = 0;
            m.transparent = true;
            m.depthWrite = false;
            m.opacity = 0.7;
          }
          // Each solid cell already has separate, outward-facing front,
          // back and edge geometry. Never draw their hidden reverse faces.
          if (m.name.startsWith('Cell ') || m.name === 'Foil • silver') m.side = T.FrontSide;
          if (m.name === 'Cell silicon') m.envMapIntensity = 0.29;
          if (m.name.startsWith('Envelope')) {
            // A thin sealed membrane transmits without a solid glass sphere's distortion.
            m.opacity = 0.105;
            m.side = T.FrontSide;
            m.roughness = 0.17;
            m.metalness = 0.04;
            m.onBeforeCompile = (shader) => {
              shader.fragmentShader = shader.fragmentShader.replace(
                '#include <opaque_fragment>',
                `
              float rim=pow(1.-max(0.,dot(normal,normalize(vViewPosition))),2.5);
              diffuseColor.a=0.095+0.73*rim+min(.45,length(outgoingLight)*.07);
              outgoingLight+=vec3(.23,.33,.47)*rim;
              #include <opaque_fragment>
            `,
              );
            };
            o.renderOrder = 1;
          }
          if (m.name.startsWith('Weld')) m.opacity = 0.35;
          if (m.name.startsWith('Tape')) {
            m.opacity = 0.84;
            m.color.set(0xff911d);
          }
          if (m.name.startsWith('Felt')) {
            m.depthWrite = false;
            o.renderOrder = 3;
          }
          if (o.name.startsWith('Upper') || o.name.startsWith('Lower'))
            flex(o, this.clock, o.name.startsWith('Lower'));
          if (o.name.startsWith('Envelope')) o.renderOrder = 2;
        });
        onReady();
      });
  }
  hitsPhotoTarget(mode, camera, x, y, height) {
    if (!this.pivot.children.length) return false;
    this.pointerRay.setFromCamera({ x, y }, camera);
    const ray = this.pointerRay.ray.applyMatrix4(this.inversePivot.copy(this.pivot.matrixWorld).invert());
    if (mode === 'contraption') {
      // Allow a nine-pixel margin along the thin wires in the moving rig's frame.
      const metresPerPixel = 2 * ray.origin.length() / (height * camera.projectionMatrix.elements[5]);
      return ray.intersectsSphere(shell) ||
        ray.distanceSqToSegment(wireEnd, shell.center) <= (9 * metresPerPixel) ** 2;
    }
    return this.photoTargets[mode].some(shape =>
      shape.isSphere ? ray.intersectsSphere(shape) : ray.intersectsBox(shape));
  }
  animate(t, dir, alt) {
    this.clock.value = t;
    const s = Math.sin;
    this.pivot.rotation.set(
      0.016 * s(0.74 * t + 0.4) + 0.006 * s(t * 1.32),
      0.1 * s(t * 0.23) + 0.052 * s(0.61 * t + 2),
      0.024 * s(0.64 * t) + 0.009 * s(t * 1.16 + 2),
      'YXZ',
    );
    this.pivot.position.set(0.005 * s(0.5 * t), 0.005 * s(0.72 * t + 0.3), 0.003 * s(0.34 * t));
    // fitRigCamera updates the pivot, then the renderer updates its children.
    const elevation = dir.y + Math.sqrt((2 * alt) / 6371008);
    const daylight = clamp((elevation + 0.12) * 5, 0, 1);
    this.sun.position.copy(dir);
    this.sun.intensity = clamp((elevation + 0.01) * 10, 0, 1) * 3.55;
    this.sun.color.set(0xff8c42).lerp(new T.Color(0xfff8eb), clamp(elevation * 4, 0, 1));
    this.sky.intensity = 0.22 + daylight * 1.07;
    this.scene.environmentIntensity = 0.15 + daylight * 0.63;
  }
}
