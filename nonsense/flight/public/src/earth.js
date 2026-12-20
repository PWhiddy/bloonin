import * as THREE from '../lib/three.module.js';
import { R, DEG, clamp, GAP_SECONDS, sample } from './data.js?v=6';
import { Terrain } from './terrain.js?v=5';
const { Vector3, Matrix4 } = THREE;
export const normal = (lat, lon) =>
  new Vector3(
    Math.cos(lat * DEG) * Math.cos(lon * DEG),
    Math.sin(lat * DEG),
    -Math.cos(lat * DEG) * Math.sin(lon * DEG),
  );
export function basis(lat, lon) {
  const up = normal(lat, lon),
    east = normal(0, lon + 90);
  return new Matrix4().makeBasis(east, up, new Vector3().crossVectors(east, up));
}

// Apparent solar longitude, obliquity and Greenwich mean sidereal time.
export function ephemeris(seconds) {
  const d = seconds / 86400 - 10957.5;
  const g = (357.529 + 0.98560028 * d) * DEG;
  const l = (280.459 + 0.98564736 * d + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * DEG;
  const epsilon = (23.439 - 0.00000036 * d) * DEG;
  const ra = Math.atan2(Math.cos(epsilon) * Math.sin(l), Math.cos(l));
  const dec = Math.asin(Math.sin(epsilon) * Math.sin(l));
  const gmst = ((280.46061837 + 360.98564736629 * d) % 360) * DEG;
  return { sun: normal(dec / DEG, (ra - gmst) / DEG), gmst };
}

// Sun centre crossing the geometric horizon of a moving observer. Use the
// same solar direction and Earth radius as the sky, including the dip of
// the horizon at altitude. Leave unobserved breaks in the track alone.
export function solarEvents(points) {
  return crossings(points, p => {
    const ratio = R / (R + Math.max(0, p.alt));
    return normal(p.lat, p.lon).dot(ephemeris(p.t).sun) >= -Math.sqrt(1 - ratio * ratio);
  }).map(({ t, above }) => ({ t, type: above ? 'sunrise' : 'sunset' }));
}

// Elevation above local horizontal, in degrees. The panels depend on
// incident light, while geometric sunrise also depends on horizon dip.
export function sunAngle(p) {
  return Math.asin(clamp(normal(p.lat, p.lon).dot(ephemeris(p.t).sun), -1, 1)) / DEG;
}

// Count each morning start and evening stop once, regardless of how many
// receivers heard it. Ignore short dropouts, isolated spots, and the launch
// location itself. Never interpret the end of a live burst as a shutdown
// until the feed has covered an hour of silence.
export function contactCutoff(path, contacts, through) {
  const angles = [];
  for (const [i, t] of contacts.entries()) {
    if (t > through) break;
    const start = t - (contacts[i - 1] ?? path[0].t) > GAP_SECONDS;
    const stop = Math.min(contacts[i + 1] ?? through, through) - t > GAP_SECONDS;
    if (start === stop) continue;
    const p = sample(path, t);
    if (p.gap || p.launch || p.forecasted || p.alt < 100 || p.t !== t) continue;
    const angle = sunAngle(p);
    const rising = sunAngle({ ...p, t: t + 60 }) > angle;
    if (rising === start) angles.push(angle);
  }
  const count = angles.length;
  return { count, angle: count ? angles.reduce((sum, x) => sum + x, 0) / count : null };
}

// Split only the drawn path. The replay retains the original wind samples.
// Adjacent runs share the exact crossing so they touch at every zoom level.
export function forecastWindows(path, angle) {
  if (!path?.length) return [];
  if (angle == null) return [{ points: path, online: null }];
  const above = p => sunAngle(p) >= angle;
  const runs = [];
  let first = path[0], online = above(first);
  for (const edge of crossings(path, above)) {
    if (edge.t >= path.at(-1).t) break;
    if (edge.t > first.t) {
      const last = sample(path, edge.t);
      runs.push({ online, points: [first, ...path.filter(p => first.t < p.t && p.t < edge.t), last] });
      first = last;
    }
    online = edge.above;
  }
  runs.push({ online, points: [first, ...path.filter(p => p.t > first.t)] });
  return runs;
}

function crossings(points, above) {
  const events = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    if (b.t - a.t > GAP_SECONDS) continue;
    const pair = [a, b];
    let left = a.t, lit = above(a);
    while (left < b.t) {
      const right = Math.min(b.t, left + 300);
      const next = above(sample(pair, right));
      if (lit !== next) {
        let lo = left, hi = right;
        while (hi - lo > 0.5) {
          const mid = (lo + hi) / 2;
          if (above(sample(pair, mid)) === lit) lo = mid;
          else hi = mid;
        }
        events.push({ t: Math.round((lo + hi) / 2), above: next });
      }
      left = right;
      lit = next;
    }
  }
  return events;
}

export function fitEarthCamera(camera, height) {
  // At orbital distances a near plane at ground level can quantize the
  // whole globe to the same depth as the sky. Allow for 9 km of relief.
  camera.near = Math.max(0.1, height * 0.0008, (height - 9000) * 0.5);
  camera.far = 58000000;
  camera.updateProjectionMatrix();
}

const atmosphere = `
uniform vec3 eye, sun;
uniform mat3 world;
uniform float cameraHeight, clouds;
uniform sampler2D night, weather, water, grain;
const float R=6371.0088;
const vec3 betaR=vec3(.0058,.0135,.0331);
const vec3 betaM=vec3(.0035);
const float PI=3.14159265;
vec2 sphere(vec3 o, vec3 d,float radius){
  float b=dot(o,d);
  float c=(cameraHeight + R-radius)*(cameraHeight+R+radius);
  float delta=b*b-c;
  if(delta<0.)return vec2(-1.);
  float s=sqrt(delta);
  return vec2(-b-s,-b+s);
}
vec2 mapUV(vec3 n){return vec2(.5+atan(-n.z,n.x)/(2.*PI), .5+asin(clamp(n.y,-1.,1.))/PI);}
// RepeatWrapping wraps texels, but automatic mip selection still sees a
// jump of nearly one whole map at ±180°. Take the short longitude step.
mat2 mapGrad(vec2 uv) {
  vec2 dx=dFdx(uv), dy=dFdy(uv);
  dx.x-=round(dx.x);
  dy.x-=round(dy.x);
  return mat2(dx,dy);
}
float fbm(vec2 p,mat2 grad) {
  mat2 rot=mat2(1.56,1.31,-1.31,1.56);
  float a=.53, f=0.;
  for(int i=0;i<5;i++){
    f+=a*textureGrad(grain,p,grad[0],grad[1]).r;
    p=rot*p+vec2(.7,.44);
    grad=rot*grad;
    a*=.5;
  }
  return f;
}
// Rotating each noise octave makes the procedural detail non-periodic.
// Join it to the next copy over a narrow strip west of the date line.
float detailNoise(vec2 uv,mat2 grad,float cycles,vec2 shift) {
  vec2 scale=cycles*vec2(1.,.5);
  mat2 g=mat2(grad[0]*scale,grad[1]*scale);
  // Use a single copy on both sides of the join, even in close-ups.
  if(uv.x>=.999)uv.x-=1.;
  float f=fbm(uv*scale+shift,g);
  if(uv.x<.996)return f;
  float wrapped=fbm((uv-vec2(1.,0.))*scale+shift,g);
  return mix(f,wrapped,smoothstep(.996,.999,uv.x));
}
// Approximate an exponential air column along the ray to the sun. Optical
// depth along the view ray itself is integrated through a spherical shell.
vec3 sunlight(vec3 p, float h){
  float mu=dot(normalize(p),sun);
  float horizon=-sqrt(max(0.,2.*h/R));
  float lit=smoothstep(horizon-.006,horizon+.006,mu);
  float mue=max(.012,.5*(mu+sqrt(mu*mu+.004)));
  vec3 tau=betaR*(8.*exp(-h/8.))+betaM*1.2*exp(-h/1.2);
  return lit*exp(-tau/mue);
}
vec3 scatter(vec3 rd,float endDist,vec3 ground){
  vec2 air=sphere(eye,rd,R+96.);
  if(air.y<=0.)return ground;
  float start=max(0.,air.x);
  float stepSize=(min(endDist,air.y)-start)/10.;
  if(stepSize<=0.)return ground;
  float cosAngle=dot(rd,sun);
  float g=.78;
  float mie=(1.-g*g)/(4.*PI*pow(max(.0001,1.+g*g-2.*g*cosAngle),1.5));
  float ray=3./(16.*PI)*(1.+cosAngle*cosAngle);
  vec3 tr=vec3(1.), light=vec3(0.);
  for (int i=0;i<10;i++){
    vec3 p=eye+rd*(start+(float(i)+.5)*stepSize);
    float h=max(0.,length(p)-R);
    vec3 br=betaR*exp(-h/8.);
    vec3 bm=betaM*exp(-h/1.2);
    vec3 ext=exp(-(br+bm)*stepSize);
    vec3 solar=sunlight(p,h)+vec3(.10,.14,.23)*smoothstep(-.24,.3,dot(sun,normalize(p)));
    light+=tr*solar*(br*ray+bm*mie)*sqrt(ext)*stepSize;
    tr*=ext;
  }
  return max(vec3(0.),tr*ground+light*mix(9.0,4.7,smoothstep(.08,.55,-dot(normalize(eye),rd))));
}
vec3 surface(vec3 p,vec3 rd,vec3 base,float ocean,float relief,vec2 uv,mat2 grad) {
  vec3 n=normalize(p);
  // Web Mercator stops at 85.05°. Blend the imagery into the same
  // polar surface as the globe so its cutoff doesn't draw a circle.
  float cap=smoothstep(sin(radians(84.)),sin(radians(85.)),abs(n.y));
  base=mix(base,vec3(.86,.89,.92),cap);
  ocean=mix(ocean,step(0.,n.y),cap);
  relief=mix(relief,1.,cap);
  float mu=dot(n,sun);
  float localDay=smoothstep(-.15,.25,mu);
  float glow=pow(max(0.,dot(reflect(rd,n),sun)),80.);
  vec3 cities=textureGrad(night,uv,grad[0],grad[1]).rgb;
  vec3 land=pow(base,vec3(1.92));
  float swell=detailNoise(uv,grad,640.*.27,vec2(0.));
  float foam=detailNoise(uv,grad,1280.,vec2(0.));
  vec3 sea=mix(vec3(.001,.012,.044),vec3(.009,.070,.135),swell*.62+foam*.26);
  sea+=pow(max(0.,glow),1.5)*(.06+foam*foam*1.85)*vec3(1.,.89,.74);
  float shadow=textureGrad(weather,uv+vec2(-.00008,.00014),grad[0],grad[1]).r;
  vec3 col=mix(land,sea,ocean);
  float shore=clamp(dot(base,vec3(.36,.51,.13))-.05,0.,1.);
  // Preserve settlement detail as the night-light atlas reaches its texel limit.
  float urban=mix(1.,clamp(shore*2.35,.025,1.3),1.-smoothstep(500.,1900.,cameraHeight));
  cities*=mix(urban,.035,ocean);
  vec3 light=vec3(.012,.022,.055)+localDay*vec3(.19,.30,.43)+
       sunlight(p,.5)*max(.0,mu)*2.55*relief;
  return col*light*(1.-shadow*clouds*.48)+pow(cities,vec3(1.75))*(1.-localDay)*1.3;
}
vec3 cloudsAndAir(vec3 rd,vec3 surfaceColor,float distanceToSurface) {
  vec2 bound=sphere(eye,rd,R+3.6);
  float d=bound.x;
  if(d<0.&&cameraHeight<3.6)d=bound.y;
  float cloudCover=0.;
  vec3 col=surfaceColor;
  if(d>0.&&d<distanceToSurface&&clouds>0.) {
    vec3 p=eye+rd*d;
    vec3 n=normalize(p);
    vec2 uv=mapUV(n);
    mat2 grad=mapGrad(uv);
    float w=textureGrad(weather,uv,grad[0],grad[1]).r;
    float f=detailNoise(uv,grad,42.,vec2(0.));
    float fine=detailNoise(uv,grad,42.*7.29,vec2(0.));
    float bulk=w*.74+f*.88+fine*.33;
    float mask=smoothstep(.69,1.01,bulk);
    float facing=detailNoise(uv,grad,42.,vec2(.003,.001));
    float bright=clamp(.74+(f-facing)*1.16+.48*(fine-.5)+.3*(bulk-.85),.31,1.2);
    float mu=dot(sun,n);
    vec3 day=sunlight(p,3.6)*max(0.,mu)*vec3(1.6,1.51,1.39)*bright;
    vec3 ambient=vec3(.23,.32,.44)*smoothstep(-.18,.44,mu)+vec3(.003,.006,.014);
    float coverage=mix(clamp(mask*.96+w*.29,0.,1.),w,smoothstep(28.,190.,d));
    float strength=1.-.72*smoothstep(46.,240.,d)*(1.-smoothstep(1200.,4800.,d));
    cloudCover=clouds*coverage*strength*smoothstep(.0,.8,abs(cameraHeight-3.6));
    col=mix(col,(day+ambient)*mix(.60,1.,smoothstep(0.,4.,cameraHeight)),cloudCover);
  }
  return scatter(rd, mix(distanceToSurface,d,cloudCover),col);
}
vec3 tone(vec3 col){
  col=max(vec3(0.),col);
  col=col*(2.51*col+.03)/(col*(2.43*col+.59)+.14);
  return pow(clamp(col,0.,1.),vec3(1./2.2));
}
`;
const skyFragment =
  atmosphere +
  `
uniform mat3 viewAxes;
uniform vec2 field,offset;
varying vec2 vPos;
void main(){
  vec3 rd=world*viewAxes*normalize(vec3((vPos+offset)*field,-1.));
  vec2 earth=sphere(eye,rd,R);
  vec3 col;
  if(earth.x>0.){
    vec3 p=eye+rd*earth.x;
    vec2 uv=mapUV(normalize(p));
    mat2 grad=mapGrad(uv);
    // A plain land/ocean silhouette while remote tiles are in flight.
    col=surface(p,rd,vec3(.29,.36,.31),textureGrad(water,uv,grad[0],grad[1]).r,1.,uv,grad);
    col=cloudsAndAir(rd,col,earth.x);
  } else {
    float dotSun=dot(rd,sun);
    float disc=smoothstep(.999984,.999992,dotSun);
    float halo=pow(max(0.,dotSun),550.);
    col=vec3(.00038,.00072,.0019)+vec3(1.,.84,.64)*(disc*14.+halo*.32);
    col=cloudsAndAir(rd,col,1e6);
  }
  gl_FragColor=vec4(tone(col),1.);
}`;
const terrainFragment =
  atmosphere +
  `
uniform sampler2D sat;
varying vec2 tileUV;
varying vec3 ray;
varying float altitude;
void main(){
  float d=length(ray);
  vec3 rd=normalize(ray);
  vec3 p=eye+ray;
  vec3 n=normalize(p);
  if(dot(n,rd)>.001)discard;
  vec3 c=texture2D(sat,tileUV).rgb;
  // The global coastline mask is too coarse to identify estuaries or islands.
  float ocean=(1.-smoothstep(.0,.01,altitude))*smoothstep(.04,.2,c.b-c.r)*.6;
  vec3 N=normalize(cross(dFdx(ray),dFdy(ray)));
  if(dot(N,n)<0.)N=-N;
  float relief=clamp(1.+dot(sun,N-n)*1.6,.19,1.64);
  vec2 uv=mapUV(n);
  vec3 col=surface(p,rd,c,ocean,relief,uv,mapGrad(uv));
  gl_FragColor=vec4(tone(cloudsAndAir(rd,col,d)),1.);
}`;

function texture(path, invalidate) {
  const t = new THREE.TextureLoader().load('maps/' + path + '.webp', invalidate);
  t.wrapS = THREE.RepeatWrapping;
  t.anisotropy = 4;
  return t;
}
function noiseTexture() {
  const a = new Uint8Array(256 * 256);
  let seed = 15927;
  for (let i = 0; i < a.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    a[i] = seed >>> 24;
  }
  const tex = new THREE.DataTexture(a, 256, 256, THREE.RedFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}
export class Earth {
  constructor(invalidate) {
    this.scene = new THREE.Scene();
    const u = (this.u = {
      sun: { value: new Vector3() },
      world: { value: new THREE.Matrix3() },
      viewAxes: { value: new THREE.Matrix3() },
      offset: { value: new THREE.Vector2() },
      eye: { value: new Vector3() },
      field: { value: new THREE.Vector2() },
      cameraHeight: { value: 0 },
      clouds: { value: 1 },
      water: { value: texture('water', invalidate) },
      weather: { value: texture('clouds', invalidate) },
      night: { value: texture('nightmap', invalidate) },
      grain: { value: noiseTexture() },
    });
    const sky = new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      new THREE.ShaderMaterial({
        uniforms: u,
        vertexShader:
          'varying vec2 vPos;void main(){vPos=position.xy;gl_Position=vec4(position.xy,1.,1.);}',
        fragmentShader: skyFragment,
        depthTest: true,
        depthWrite: false,
      }),
    );
    sky.frustumCulled = false;
    // Draw opaque terrain first so the GPU can reject covered sky fragments
    // before running the atmospheric scattering shader a second time.
    sky.renderOrder = 100;
    this.scene.add(sky);
    this.terrain = new Terrain(this.scene, u, terrainFragment, invalidate);
    this.backdrop = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
      uniforms: { frame: { value: null } },
      vertexShader: 'void main(){gl_Position=vec4(position.xy,0.,1.);}',
      fragmentShader: 'uniform sampler2D frame; void main(){gl_FragColor=texelFetch(frame,ivec2(gl_FragCoord.xy),0);}',
      depthTest: false, depthWrite: false,
    }));
    this.backdrop.frustumCulled = false;
    this.loadStars().then(invalidate);
  }
  async loadStars() {
    const stars = await (await fetch('maps/stars.json')).json();
    const xyz = [],
      info = [];
    for (const [ra, dec, m, bv] of stars) {
      xyz.push(...normal(dec, ra).toArray());
      info.push(m, bv);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(xyz, 3));
    geo.setAttribute('info', new THREE.Float32BufferAttribute(info, 2));
    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: THREE.AdditiveBlending,
      uniforms: { ...this.u, sidereal: { value: new THREE.Matrix3() }, ratio: { value: 1 } },
      vertexShader: `attribute vec2 info; uniform mat3 world, sidereal;
      uniform vec3 eye,sun; uniform float cameraHeight,ratio;varying vec3 tint;
      void main(){
        vec3 d=sidereal*position;
        float R=6371.0088;
        float el=dot(d,normalize(eye));
        float horizon=-sqrt(max(0.,1.-pow(R/(R+cameraHeight),2.)));
        float vis=smoothstep(horizon,horizon+.003,el);
        float above=smoothstep(12.,95.,cameraHeight);
        float day=smoothstep(-.23,.02,dot(sun,normalize(eye)));
        float space=smoothstep(horizon+.0004,horizon+.009,el);
        vis*=mix(1.-day,space,above);
        tint=mix(vec3(.69,.82,1.),vec3(1.,.78,.57),clamp(info.y*.64,0.,1.));
        tint*=vis*clamp((7.75-info.x)*.25,.19,1.15);
        gl_Position=projectionMatrix*vec4(mat3(viewMatrix)*(d*world),1.);
        gl_Position.z=gl_Position.w*.998;
        gl_PointSize=ratio*clamp(4.9-info.x*.47,1.83,6.);
      }`,
      fragmentShader: `varying vec3 tint;void main(){
        float f=length(gl_PointCoord-.5);gl_FragColor=vec4(tint,1.-smoothstep(.08,.5,f));}`,
    });
    this.stars = new THREE.Points(geo, mat);
    this.stars.frustumCulled = false;
    this.stars.renderOrder = -90;
    this.scene.add(this.stars);
  }
  draw(renderer, camera, p, time, clouds, detail, near, animate, continuous) {
    const u = this.u;
    const matrix = basis(p.lat, p.lon),
      inv = matrix.clone().transpose();
    const { sun, gmst } = ephemeris(time);
    u.sun.value.copy(sun);
    u.world.value.setFromMatrix4(matrix);
    u.clouds.value = clouds ? 1 : 0;
    const origin = normal(p.lat, p.lon).multiplyScalar(R + p.alt);
    const eye = camera.position.clone().applyMatrix4(matrix).add(origin);
    u.eye.value.copy(eye).multiplyScalar(0.001);
    const altitude = eye.length() - R;
    fitEarthCamera(camera, altitude);
    u.cameraHeight.value = Math.max(0.001, altitude * 0.001);
    const half = Math.tan((camera.fov * DEG) / 2);
    u.field.value.set(camera.aspect * half, half);
    u.offset.value.set(camera.projectionMatrix.elements[8], camera.projectionMatrix.elements[9]);
    camera.updateMatrixWorld(true);
    u.viewAxes.value.setFromMatrix4(camera.matrixWorld);
    if (this.stars) {
      const s = this.stars.material.uniforms;
      s.sidereal.value.setFromMatrix4(new Matrix4().makeRotationY(-gmst));
      s.ratio.value = renderer.getPixelRatio();
    }
    const { width, height } = renderer.domElement;
    const axes = matrix.clone().multiply(new Matrix4().extractRotation(camera.matrixWorld));
    const old = this.previous;
    // Keep sub-hundredth-pixel rig sway from invalidating a distant horizon.
    const tolerance = Math.max(1, altitude) * 2 * half * .01 / height;
    const moved = !old || width !== old.width || height !== old.height ||
      !origin.equals(old.origin) || eye.distanceTo(old.eye) > tolerance ||
      axes.elements.some((x, i) => Math.abs(x - old.axes.elements[i]) > 1e-7);
    const tiles = this.terrain.update(eye, origin, inv, camera, axes, height, detail, moved, performance.now());
    const lights = [u.water, u.night, u.weather].map(tex => tex.value.version).join('/') + !!this.stars;
    const saveBackground = near && animate && !continuous;
    const redraw = continuous || moved || tiles || old.lights !== lights || old.time !== time ||
      old.saved !== saveBackground ||
      old.clouds !== clouds || old.near !== near || old.animate !== animate;
    const frame = this.backdrop.material.uniforms.frame;
    const skip = !redraw && !(near && animate);
    if (redraw) {
      this.previous = { width, height, eye, axes, origin, time, lights, clouds, near, animate, saved: saveBackground };
      renderer.clear();
      renderer.render(this.scene, camera);
      // Only copy a stationary background. In replay or while orbiting,
      // the next frame would immediately replace the entire texture.
      if (saveBackground) {
        if (frame.value?.image.width !== width || frame.value.image.height !== height) {
          frame.value?.dispose();
          frame.value = new THREE.FramebufferTexture(width, height);
        }
        renderer.copyFramebufferToTexture(frame.value);
      } else if (frame.value && !(near && animate)) {
        frame.value.dispose();
        frame.value = null;
      }
    } else if (!skip) {
      renderer.render(this.backdrop, camera);
    }
    return { direction: sun.applyMatrix4(inv), origin, inv, skip };
  }
}
