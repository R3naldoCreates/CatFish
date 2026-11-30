/* CatFish 3D — a tapping pond for cats.
 * Replaces the old 2D DOM renderer with a three.js scene (vendored in lib/three.min.js).
 * All game rules live in the pure `Rules` object below so they can be self-tested
 * with ?selftest=1 — the rest is rendering, input and UI glue.
 */
(function () {
    'use strict';

    // ============================== Constants ==============================

    const SURFACE_Y = 5.2;      // water surface plane (lily pads + ripples live here)
    const FLOOR_Y = -6;         // sandy pond floor
    const BOUNDS_Y = 1.5;       // mid-height of the fish layer, used for screen->world bounds
    const FISH_Y_MIN = 0.4, FISH_Y_MAX = 3.6;  // depth band fish swim in
    const EDGE_MARGIN = 4;      // world-units fish steer away from the bounds
    const COMBO_WINDOW = 4000;  // pops within this window chain into a combo
    const COMBO_BONUS_CAP = 4;  // max extra points a single combo link adds

    const FISH_TYPES = [
        { name: 'goldfish', color: '#FFD700' },
        { name: 'koi',      color: '#FF6B35' },
        { name: 'blue',     color: '#4A90D9' },
        { name: 'purple',   color: '#9B59B6' },
        { name: 'green',    color: '#2ECC71' },
        { name: 'pink',     color: '#E91E63' },
        { name: 'red',      color: '#E74C3C' },
        { name: 'teal',     color: '#1ABC9C' }
    ];
    const GOLDEN_COLOR = '#FFD700';

    const QUALITY_CONFIG = {
        low:    { dpr: 1,   motes: 0,   popParticles: 6 },
        medium: { dpr: 1.5, motes: 150, popParticles: 8 },
        high:   { dpr: 2,   motes: 300, popParticles: 10 },
        ultra:  { dpr: 3,   motes: 500, popParticles: 14 }
    };

    // ============================== Rules (pure, self-testable) ==============================

    const Rules = {
        windows:   { normal: 2000, boss: 5000, golden: 3000 },
        tapsReq:   { normal: 2, boss: 4, golden: 3 },
        tapPoints: { normal: 1, boss: 2, golden: 1 },
        popPoints: { normal: 3, boss: 10, golden: 15 },
        comboWindow: COMBO_WINDOW,
        comboBonusCap: COMBO_BONUS_CAP,

        kindOf(f) { return f.isGolden ? 'golden' : (f.isBoss ? 'boss' : 'normal'); },
        windowFor(f) { return this.windows[this.kindOf(f)]; },

        // f: {isGolden, isBoss, tapped, tapWindowStart}; now: ms timestamp.
        // Returns {pop: bool, points: int}.
        decideTap(f, now) {
            const kind = this.kindOf(f);
            if (f.tapped > 0 && f.tapWindowStart > 0) {
                const elapsed = now - f.tapWindowStart;
                if (elapsed <= this.windows[kind] && f.tapped >= this.tapsReq[kind] - 1) {
                    return { pop: true, points: this.popPoints[kind] };
                }
            }
            return { pop: false, points: this.tapPoints[kind] };
        },

        // streak: how many pops have happened including this one.
        comboBonus(streak) {
            return Math.max(0, Math.min(streak - 1, this.comboBonusCap));
        }
    };

    // ============================== State ==============================

    const SETTINGS_KEY = 'catFishSettings';
    const SCORES_KEY = 'catFishHighScores';

    const DEFAULT_SETTINGS = { duration: 60, fishCount: 8, fishSpeed: 1.0, soundEnabled: true, foreverMode: false, quality: 'high', floor: 'sand' };
    let settings = loadSettings();

    let gameState = 'menu';
    let score = 0;
    let timeLeft = 60;
    let gameTimer = null;
    let isFullscreen = false;
    let isPaused = false;
    let menuSettingsCollapsed = true;

    let fish = [];
    let ripples = [];
    let bursts = [];
    let floaters = [];   // HTML "+N" texts anchored to 3D points
    let fishIdCounter = 0;

    // combo / stats
    let comboStreak = 0;
    let lastPopTime = 0;
    let comboHideTimer = null;
    let stats = { popped: 0, golden: 0, boss: 0, bestStreak: 0 };

    // spawn intervals
    let spawnInterval = null, fastFishInterval = null, goldenFishInterval = null, bossFishInterval = null;

    // fly (screen-space DOM creature, kept from the 2D version)
    let fly = null;
    let flyTimeout = null;

    // wake lock (keeps the screen awake while the cat plays)
    let wakeLock = null;

    // ============================== Audio ==============================

    let audioContext = null;

    function getAudioContext() {
        if (!audioContext) audioContext = new (window.AudioContext || window.webkitAudioContext)();
        return audioContext;
    }

    function tone(opts) {
        // opts: {type, freqs: [[t,f]...], gain, dur, filter?}
        if (!settings.soundEnabled) return;
        try {
            const ctx = getAudioContext();
            if (ctx.state === 'suspended') ctx.resume();
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = opts.type || 'sine';
            for (const [t, f] of opts.freqs) osc.frequency.setValueAtTime(f, ctx.currentTime + t);
            gain.gain.setValueAtTime(opts.gain, ctx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + opts.dur);
            let node = osc;
            if (opts.filter) {
                const flt = ctx.createBiquadFilter();
                flt.type = 'lowpass';
                flt.frequency.setValueAtTime(opts.filter[0], ctx.currentTime);
                flt.frequency.exponentialRampToValueAtTime(opts.filter[1], ctx.currentTime + opts.dur);
                osc.connect(flt);
                node = flt;
            }
            node.connect(gain);
            gain.connect(ctx.destination);
            osc.start(ctx.currentTime);
            osc.stop(ctx.currentTime + opts.dur);
        } catch (e) { /* audio is never worth crashing for */ }
    }

    const playPopSound    = () => tone({ type: 'sine',    freqs: [[0, 800], [0.15, 200]], gain: 0.3,  dur: 0.15 });
    const playSplashSound = () => tone({ type: 'sine',    freqs: [[0, 150], [0.1, 80]],   gain: 0.1,  dur: 0.1 });
    const playScoreSound  = () => tone({ type: 'sine',    freqs: [[0, 523], [0.05, 659]], gain: 0.15, dur: 0.1 });
    const playBuzzSound   = () => tone({ type: 'sawtooth',freqs: [[0, 200], [0.05, 250], [0.1, 200]], gain: 0.05, dur: 0.15 });
    const playMeow = (deep) => tone({
        type: 'sawtooth',
        freqs: deep ? [[0, 320], [0.08, 430], [0.35, 180]] : [[0, 480], [0.08, 640], [0.35, 300]],
        gain: 0.14, dur: 0.4, filter: deep ? [900, 400] : [1400, 600]
    });

    function vibrate(ms) {
        try { if (navigator.vibrate) navigator.vibrate(ms); } catch (e) {}
    }

    // ============================== three.js setup ==============================

    let renderer, scene, camera, raycaster, canvas;
    let bounds = { minX: -16, maxX: 16, minZ: -12, maxZ: 12 };
    let floorBounds = { minX: -16, maxX: 16, minZ: -12, maxZ: 12 };   // screen corners at pond-floor depth
    let animTime = 0;

    // quality-driven objects (rebuilt on quality change)
    let motePoints = null, moteDrift = null;
    let floorMesh = null;

    // lily pad sprite textures from Renaldo's asset sheet (extracted to /textures/lilypads)
    const PAD_TEXTURES = [];
    for (let i = 0; i < 16; i++) PAD_TEXTURES.push('textures/lilypads/pad_' + i + '.png');

    // shared fish geometry/material caches
    const FISH_GEO = {};   // per type: one merged, spine-ready geometry
    let glowTexture, ringGeo, starGeo, starMat;

    function initThree() {
        if (typeof THREE === 'undefined') throw new Error('three.js failed to load');
        canvas = document.getElementById('game-canvas');
        renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
        scene = new THREE.Scene();
        scene.background = new THREE.Color(0x1a5276);
        scene.fog = new THREE.FogExp2(0x1a5276, 0.012);

        camera = new THREE.PerspectiveCamera(55, 1, 0.1, 300);

        raycaster = new THREE.Raycaster();

        scene.add(new THREE.HemisphereLight(0xbfe3ff, 0x3d5a2e, 0.6));
        const sun = new THREE.DirectionalLight(0xfff2d9, 0.7);
        sun.position.set(10, 30, 8);
        scene.add(sun);
        scene.add(new THREE.AmbientLight(0x406080, 0.28));

        buildSharedAssets();
        buildEnvironment();
        onResize();
        window.addEventListener('resize', onResize);
    }

    function applyPixelRatio() {
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, QUALITY_CONFIG[settings.quality].dpr));
    }

    function onResize() {
        const w = window.innerWidth, h = window.innerHeight;
        renderer.setSize(w, h, false);
        camera.aspect = w / h;
        // top-down pond view; keep the smaller screen axis at a fixed world span so
        // fish read at a consistent size on phones, tablets and desktops
        const minSpan = 21;
        const dist = (minSpan / 2) / Math.tan((camera.fov / 2) * Math.PI / 180) + BOUNDS_Y;
        camera.up.set(0, 0, -1);
        camera.position.set(0, dist, 0);
        camera.lookAt(0, BOUNDS_Y, 0);
        camera.updateProjectionMatrix();
        computeBounds();
    }

    // Where do the screen corners hit the fish layer? That rectangle is the play area.
    // Where the screen corners hit the fish layer (inset) and the pond floor (exact).
    // The floor rectangle is wider and further back than the fish one because the camera
    // looks down at an angle, so edge-anchored floor items use it to sit exactly half
    // off-screen on all four sides.
    function computeBounds() {
        const corners = [[-1, -1], [1, -1], [-1, 1], [1, 1]];
        const span = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
        const floorSpan = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
        let ok = true;
        for (const [nx, ny] of corners) {
            raycaster.setFromCamera({ x: nx, y: ny }, camera);
            const hit = rayPointAtY(raycaster.ray, BOUNDS_Y);
            const floorHit = rayPointAtY(raycaster.ray, FLOOR_Y);
            if (!hit || !floorHit) { ok = false; break; }
            for (const [s, h] of [[span, hit], [floorSpan, floorHit]]) {
                s.minX = Math.min(s.minX, h.x); s.maxX = Math.max(s.maxX, h.x);
                s.minZ = Math.min(s.minZ, h.z); s.maxZ = Math.max(s.maxZ, h.z);
            }
        }
        if (ok) {
            bounds = { minX: span.minX + 3, maxX: span.maxX - 3, minZ: span.minZ + 3, maxZ: span.maxZ - 3 };
            floorBounds = floorSpan;
        }
        // ponytail: if corner rays miss the plane we silently keep the previous bounds —
        // only possible with extreme aspect ratios; upgrade path: reposition camera on resize.
    }

    // point where ray crosses horizontal plane y = y, or null
    function rayPointAtY(ray, y) {
        if (Math.abs(ray.direction.y) < 1e-6) return null;
        const t = (y - ray.origin.y) / ray.direction.y;
        if (t < 0) return null;
        return { x: ray.origin.x + ray.direction.x * t, z: ray.origin.z + ray.direction.z * t };
    }

    // ============================== Environment ==============================

    const FLOOR_SETS = [
        { id: 'sand', label: 'Sand' },
        { id: 'sandstones', label: 'Sand & Stones' },
        { id: 'rockpools', label: 'Rock Pools' }
    ];

    function buildFloor() {
        // PBR floor from the vendored seamless sets in /textures/floor
        const texLoader = new THREE.TextureLoader();
        const maxAniso = renderer.capabilities.getMaxAnisotropy();
        const maps = ['albedo.jpg', 'normal.png', 'roughness.png'].map(suffix => {
            const t = texLoader.load('textures/floor/' + settings.floor + '_' + suffix);
            t.wrapS = t.wrapT = THREE.RepeatWrapping;
            t.repeat.set(7, 7);   // ~1 texel per screen pixel at play depth
            t.anisotropy = maxAniso;
            return t;
        });
        const floorMat = new THREE.MeshStandardMaterial({
            map: maps[0],
            normalMap: maps[1], normalScale: new THREE.Vector2(0.5, 0.5),
            roughnessMap: maps[2], roughness: 1, metalness: 0,
            color: 0xa9bcc6   // blue-water multiply — mid-tone so the grain stays visible
        });
        floorMesh = new THREE.Mesh(new THREE.PlaneGeometry(400, 400), floorMat);
        floorMesh.rotation.x = -Math.PI / 2;
        floorMesh.position.y = FLOOR_Y;
        scene.add(floorMesh);
    }

    function clearFloor() {
        if (floorMesh) {
            scene.remove(floorMesh);
            const mat = floorMesh.material;
            [mat.map, mat.normalMap, mat.roughnessMap].forEach(t => t && t.dispose());
            mat.dispose();
            floorMesh.geometry.dispose();
            floorMesh = null;
        }
    }

    function buildEnvironment() {
        buildFloor();

        // water surface tint (the whole scene is seen through it)
        const surface = new THREE.Mesh(
            new THREE.PlaneGeometry(400, 400),
            new THREE.MeshBasicMaterial({ color: 0x2a7fb8, transparent: true, opacity: 0.1, depthWrite: false })
        );
        surface.rotation.x = -Math.PI / 2;
        surface.position.y = SURFACE_Y;
        scene.add(surface);

        buildMotes();
    }

    function buildMotes() {
        if (motePoints) { scene.remove(motePoints); motePoints.geometry.dispose(); motePoints.material.dispose(); motePoints = null; }
        const q = QUALITY_CONFIG[settings.quality];
        const n = q.motes;
        if (!n) return;
        const pos = new Float32Array(n * 3);
        moteDrift = new Float32Array(n * 2);
        for (let i = 0; i < n; i++) {
            pos[i * 3] = (Math.random() - 0.5) * 70;
            pos[i * 3 + 1] = FLOOR_Y + Math.random() * 14;
            pos[i * 3 + 2] = (Math.random() - 0.5) * 60;
            moteDrift[i * 2] = (Math.random() - 0.5) * 0.3;
            moteDrift[i * 2 + 1] = (Math.random() - 0.5) * 0.15;
        }
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        const mat = new THREE.PointsMaterial({ color: 0xdff3ff, size: 0.14, transparent: true, opacity: 0.25, depthWrite: false });
        motePoints = new THREE.Points(geo, mat);
        scene.add(motePoints);
    }

    // Floor items: sprite planes from Renaldo's "Pond Rocks and Aquatic Plants" sheet,
    // in /textures/flooritems. Scattered randomly on each generation, standing still.
    // The art is painted top-down, so they lie flat on the floor like the lily pads,
    // just above it. `size` is the on-world height; width follows each image's real
    // aspect ratio once loaded, so replacement PNGs with the same names drop in
    // without code changes.
    const FLOOR_ITEMS = [];
    for (let i = 0; i < 12; i++) FLOOR_ITEMS.push({ file: 'rock_' + i,    size: 6.6 });
    for (const i of [0, 3, 4, 6, 7, 8, 10, 11, 15, 17, 19]) FLOOR_ITEMS.push({ file: 'pebble_' + i, size: 2.1 });
    for (let i = 0; i < 7; i++) FLOOR_ITEMS.push({ file: 'plant_' + i,   size: 5.7 });

    let floorItemTextures = null;

    function getFloorItemTextures() {
        if (!floorItemTextures) {
            const loader = new THREE.TextureLoader();
            floorItemTextures = {};
            for (const item of FLOOR_ITEMS) {
                if (!floorItemTextures[item.file]) {
                    // placeholder aspect until the image arrives; once the last one lands,
                    // the menu pond is re-scattered so it uses the true proportions
                    const tex = loader.load('textures/flooritems/' + item.file + '.png', loaded => {
                        loaded.aspect = loaded.image.width / loaded.image.height;
                        const waiting = FLOOR_ITEMS.some(i => floorItemTextures[i.file].aspect === 1);
                        if (!waiting && gameState === 'menu') decorateFloor();
                    });
                    floorItemTextures[item.file] = Object.assign(tex, { aspect: 1 });
                }
            }
        }
        return floorItemTextures;
    }

    let floorItems = [];   // current scatter's meshes

    // Material for one pond-floor item: its sprite is faded toward the water colour
    // and shifted blue, like something seen through water. depthWrite is on so a fish
    // swimming in front of a rock is drawn over it instead of underneath.
    function makeUnderwaterMaterial(tex) {
        const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: true });
        mat.customProgramCacheKey = () => 'underwater';
        mat.onBeforeCompile = (shader) => {
            shader.fragmentShader = shader.fragmentShader
                .replace('#include <map_fragment>', [
                    '#include <map_fragment>',
                    // water absorbs warm light first: blue survives, reds drop off
                    'diffuseColor.rgb *= vec3(0.62, 0.86, 1.18);',
                    // wash out: blend toward the water colour
                    'diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.30, 0.52, 0.66), 0.38);'
                ].join('\n'));
        };
        return mat;
    }

    function decorateFloor() {
        // clear the previous scatter so every pond generation gets a fresh layout
        for (const m of floorItems) { scene.remove(m); m.material.dispose(); }
        floorItems = [];
        const textures = getFloorItemTextures();
        const planeGeo = new THREE.PlaneGeometry(1, 1);
        const placed = [];   // {x, z, r} for simple overlap rejection

        // some items sit half off-screen along each edge (left, right, top, bottom) so
        // the pond is framed and the middle isn't crammed; which ones changes every scatter.
        // Anchored to floorBounds — where the screen edge actually meets the pond floor —
        // so they line up on all four sides.
        const order = FLOOR_ITEMS.slice();
        for (let i = order.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [order[i], order[j]] = [order[j], order[i]];
        }
        const edges = ['left', 'right', 'top', 'bottom', 'left', 'right', 'top', 'bottom'];
        const fb = floorBounds;

        for (let n = 0; n < order.length; n++) {
            const item = order[n];
            const tex = textures[item.file];
            const width = item.size * tex.aspect, height = item.size;
            const radius = Math.max(width, height) * 0.5;
            let x = 0, z = 0;
            if (n < edges.length) {
                // centred on the screen boundary: half in view, half off
                const along = 0.12 + Math.random() * 0.76;   // avoid the corners
                if (edges[n] === 'left')       { x = fb.minX; z = fb.minZ + along * (fb.maxZ - fb.minZ); }
                else if (edges[n] === 'right') { x = fb.maxX; z = fb.minZ + along * (fb.maxZ - fb.minZ); }
                else if (edges[n] === 'top')   { z = fb.minZ; x = fb.minX + along * (fb.maxX - fb.minX); }
                else                           { z = fb.maxZ; x = fb.minX + along * (fb.maxX - fb.minX); }
                // if two items on the same edge overlap, slide this one along the edge until clear
                const vertical = edges[n] === 'left' || edges[n] === 'right';
                for (let tries = 0; tries < 20 && placed.some(p => Math.hypot(x - p.x, z - p.z) < radius + p.r); tries++) {
                    if (vertical) z = Math.min(fb.maxZ - radius, Math.max(fb.minZ + radius, z + (radius + 0.5) * (Math.random() < 0.5 ? 1 : -1)));
                    else x = Math.min(fb.maxX - radius, Math.max(fb.minX + radius, x + (radius + 0.5) * (Math.random() < 0.5 ? 1 : -1)));
                }
            } else {
                // the rest go anywhere in the pond (plus margin), not overlapping another item
                let ok = false;
                for (let tries = 0; tries < 60 && !ok; tries++) {
                    x = bounds.minX - 4 + radius + Math.random() * (bounds.maxX - bounds.minX + 8 - 2 * radius);
                    z = bounds.minZ - 4 + radius + Math.random() * (bounds.maxZ - bounds.minZ + 8 - 2 * radius);
                    ok = placed.every(p => Math.hypot(x - p.x, z - p.z) > radius + p.r);
                }
            }
            placed.push({ x, z, r: radius });

            const mesh = new THREE.Mesh(planeGeo, makeUnderwaterMaterial(tex));
            // flat on the floor like a lily pad, just above it, turned a random way
            mesh.scale.set(width, height, 1);
            mesh.rotation.x = -Math.PI / 2;
            mesh.rotation.z = Math.random() * Math.PI * 2;
            mesh.position.set(x, FLOOR_Y + 0.2, z);
            scene.add(mesh);
            floorItems.push(mesh);
        }
    }

    // ============================== Lily pads ==============================

    let lilyPads = [];
    let padTextures = null;   // loaded once, then reused for every pond

    function getPadTextures() {
        if (!padTextures) {
            const loader = new THREE.TextureLoader();
            padTextures = PAD_TEXTURES.map(file => loader.load(file));
        }
        return padTextures;
    }

    function buildLilyPads() {
        for (const p of lilyPads) scene.remove(p.mesh);
        lilyPads = [];

        const textures = getPadTextures();
        const planeGeo = new THREE.PlaneGeometry(2, 2);
        planeGeo.rotateX(-Math.PI / 2);

        const numPads = 4 + Math.floor(Math.random() * 3);
        for (let i = 0; i < numPads; i++) {
            let x = 0, z = 0, attempts = 0, valid = false;
            while (!valid && attempts < 50) {
                x = bounds.minX + 3 + Math.random() * (bounds.maxX - bounds.minX - 6);
                z = bounds.minZ + 3 + Math.random() * (bounds.maxZ - bounds.minZ - 6);
                valid = true;
                for (const pad of lilyPads) {
                    if (Math.hypot(x - pad.x, z - pad.z) < 6.5) { valid = false; break; }
                }
                attempts++;
            }
            // a random pad from the asset sheet each time; notably smaller than before
            const r = 1.2 + Math.random() * 0.7;
            const tex = textures[Math.floor(Math.random() * textures.length)];
            const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false });
            const mesh = new THREE.Mesh(planeGeo, mat);
            mesh.position.set(x, SURFACE_Y + 0.06, z);
            mesh.scale.setScalar(r);
            mesh.rotation.y = Math.random() * Math.PI * 2;
            scene.add(mesh);

            lilyPads.push({
                x, z, rx: r, rz: r, mesh, mat,
                bobPhase: Math.random() * Math.PI * 2,
                spinPhase: Math.random() * Math.PI * 2,
                vx: (Math.random() - 0.5) * 0.24,   // very slow drift, ~0.1 units/s
                vz: (Math.random() - 0.5) * 0.24
            });
        }
    }

    function isUnderLilyPad(x, z) {
        for (const pad of lilyPads) {
            const dx = x - pad.x, dz = z - pad.z;
            if ((dx * dx) / (pad.rx * pad.rx) + (dz * dz) / (pad.rz * pad.rz) <= 1) return true;
        }
        return false;
    }

    // ============================== Fish construction ==============================

    function buildSharedAssets() {
        ringGeo = new THREE.RingGeometry(0.8, 1, 40);
        ringGeo.rotateX(-Math.PI / 2);
        starGeo = new THREE.OctahedronGeometry(0.35, 0);
        starMat = new THREE.MeshStandardMaterial({ color: 0xffd700, emissive: 0xaa8800, roughness: 0.3 });

        // soft radial glow sprite for golden fish
        const c = document.createElement('canvas');
        c.width = c.height = 128;
        const g = c.getContext('2d');
        const grad = g.createRadialGradient(64, 64, 4, 64, 64, 64);
        grad.addColorStop(0, 'rgba(255,225,140,0.85)');
        grad.addColorStop(0.4, 'rgba(255,205,110,0.35)');
        grad.addColorStop(1, 'rgba(255,205,110,0)');
        g.fillStyle = grad;
        g.fillRect(0, 0, 128, 128);
        glowTexture = new THREE.CanvasTexture(c);

        for (const type of FISH_TYPES) FISH_GEO[type.name] = buildTypeAssets(type.color);
        FISH_GEO.golden = buildTypeAssets(GOLDEN_COLOR, true);
    }

    // Concatenate indexed geometries into one, filling vertex colors (part color,
    // or the geometry's own 'color' attribute when it has one).
    function mergeGeoms(parts) {
        let vCount = 0, iCount = 0;
        for (const p of parts) { vCount += p.geo.attributes.position.count; iCount += p.geo.index.count; }
        const pos = new Float32Array(vCount * 3);
        const nor = new Float32Array(vCount * 3);
        const col = new Float32Array(vCount * 3);
        const idx = new Uint16Array(iCount);
        let vo = 0, io = 0;
        const partColor = new THREE.Color();
        for (const p of parts) {
            const g = p.geo;
            partColor.set(p.color);
            const pa = g.attributes.position, na = g.attributes.normal, ca = g.attributes.color;
            for (let i = 0; i < pa.count; i++) {
                pos[(vo + i) * 3] = pa.getX(i); pos[(vo + i) * 3 + 1] = pa.getY(i); pos[(vo + i) * 3 + 2] = pa.getZ(i);
                nor[(vo + i) * 3] = na.getX(i); nor[(vo + i) * 3 + 1] = na.getY(i); nor[(vo + i) * 3 + 2] = na.getZ(i);
                const r = ca ? ca.getX(i) : partColor.r, gr = ca ? ca.getY(i) : partColor.g, b = ca ? ca.getZ(i) : partColor.b;
                col[(vo + i) * 3] = r; col[(vo + i) * 3 + 1] = gr; col[(vo + i) * 3 + 2] = b;
            }
            const ia = g.index;
            for (let i = 0; i < ia.count; i++) idx[io + i] = ia.getX(i) + vo;
            vo += pa.count; io += ia.count;
        }
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
        geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
        geo.setIndex(new THREE.BufferAttribute(idx, 1));
        return geo;
    }

    // Per-fish material with the spine-bend vertex shader. amplitude/frequency are
    // uniforms so the swim reacts to speed and boosting; uPhase differs per fish.
    function makeFishMaterial(golden, opacity) {
        const mat = new THREE.MeshStandardMaterial({
            vertexColors: true, roughness: 0.4, metalness: 0.05, side: THREE.DoubleSide,
            transparent: opacity !== undefined, opacity: opacity !== undefined ? opacity : 1,
            emissive: golden ? 0x996f00 : 0x000000, emissiveIntensity: golden ? 0.5 : 0
        });
        const u = {
            uTime: { value: 0 },
            uPhase: { value: Math.random() * Math.PI * 2 },
            uAmp: { value: 0.28 },
            uFreq: { value: 18 }
        };
        mat.userData.u = u;
        mat.customProgramCacheKey = () => 'fishspine';
        mat.onBeforeCompile = (shader) => {
            Object.assign(shader.uniforms, u);
            shader.vertexShader = 'uniform float uTime;\nuniform float uPhase;\nuniform float uAmp;\nuniform float uFreq;\n' +
                shader.vertexShader.replace('#include <begin_vertex>', [
                    '#include <begin_vertex>',
                    // traveling wave down the spine: crests move head->tail like a real
                    // fish push; nose barely moves, tail swings most
                    'float spineEnv = 0.08 + 0.92 * (1.0 - smoothstep(-1.3, 0.85, position.x));',
                    'float w1 = sin(uTime * uFreq + uPhase + position.x * 2.6);',
                    'float w2 = sin(uTime * uFreq * 1.9 + uPhase * 1.3 + position.x * 5.0);',
                    'transformed.z += (w1 * 0.75 + w2 * 0.25) * uAmp * spineEnv;'
                ].join('\n'));
        };
        return mat;
    }

    function buildTypeAssets(colorHex, golden) {
        const base = new THREE.Color(colorHex);
        const spine = base.clone().multiplyScalar(golden ? 0.72 : 0.62);   // dark along the back
        const flank = base.clone().lerp(new THREE.Color(0xffffff), 0.3);

        // body: lathe profile from nose (+X after rotation) to tail
        const pts = [
            new THREE.Vector2(0.02, 1.05),
            new THREE.Vector2(0.14, 0.85),
            new THREE.Vector2(0.26, 0.45),
            new THREE.Vector2(0.32, 0.0),
            new THREE.Vector2(0.28, -0.45),
            new THREE.Vector2(0.16, -0.8),
            new THREE.Vector2(0.04, -1.0)
        ];
        const body = new THREE.LatheGeometry(pts, 14);
        body.rotateZ(-Math.PI / 2);   // nose now points +X
        // top view shading: darker along the spine center, lighter at the flanks
        const pos = body.attributes.position;
        const colors = new Float32Array(pos.count * 3);
        const tmp = new THREE.Color();
        for (let i = 0; i < pos.count; i++) {
            const t = 1 - Math.min(1, Math.abs(pos.getZ(i)) / 0.32);
            tmp.copy(flank).lerp(spine, t);
            colors[i * 3] = tmp.r; colors[i * 3 + 1] = tmp.g; colors[i * 3 + 2] = tmp.b;
        }
        body.setAttribute('color', new THREE.BufferAttribute(colors, 3));

        // tail fin: flat in the XZ plane so it reads from the top view, fans backward
        const tailShape = new THREE.Shape();
        tailShape.moveTo(0, 0);
        tailShape.quadraticCurveTo(-0.5, 0.42, -0.95, 0.34);
        tailShape.quadraticCurveTo(-0.6, 0, -0.95, -0.34);
        tailShape.quadraticCurveTo(-0.5, -0.42, 0, 0);
        const tail = new THREE.ShapeGeometry(tailShape, 8);
        tail.rotateX(-Math.PI / 2);
        tail.translate(-0.98, 0, 0);

        // dorsal fin: small vertical ridge along the back
        const dorsalShape = new THREE.Shape();
        dorsalShape.moveTo(-0.3, 0);
        dorsalShape.lineTo(0.35, 0);
        dorsalShape.quadraticCurveTo(0.05, 0.5, -0.15, 0.42);
        dorsalShape.lineTo(-0.3, 0);
        const dorsal = new THREE.ShapeGeometry(dorsalShape, 6);
        dorsal.translate(0.05, 0.26, 0);

        // pectoral fins: swept out to the sides, horizontal
        const finShape = new THREE.Shape();
        finShape.moveTo(0, 0);
        finShape.quadraticCurveTo(-0.35, 0.18, -0.55, -0.1);
        finShape.quadraticCurveTo(-0.22, -0.14, 0, -0.2);
        const finL = new THREE.ShapeGeometry(finShape, 5);
        finL.rotateX(-Math.PI / 2);
        finL.rotateY(0.5);
        finL.translate(0.4, -0.02, 0.26);
        const finR = new THREE.ShapeGeometry(finShape, 5);
        finR.rotateX(-Math.PI / 2);
        finR.rotateY(-0.5);
        finR.rotateY(Math.PI);      // mirrored sweep
        finR.translate(0.4, -0.02, -0.26);

        // eyes baked in so they ride along with the head
        const eyeL = new THREE.SphereGeometry(0.09, 8, 6);
        eyeL.translate(0.62, 0.12, 0.18);
        const eyeR = new THREE.SphereGeometry(0.09, 8, 6);
        eyeR.translate(0.62, 0.12, -0.18);
        const pupilL = new THREE.SphereGeometry(0.05, 6, 4);
        pupilL.translate(0.66, 0.12, 0.22);
        const pupilR = new THREE.SphereGeometry(0.05, 6, 4);
        pupilR.translate(0.66, 0.12, -0.22);

        return mergeGeoms([
            { geo: body, color: null },
            { geo: tail, color: spine.clone().lerp(base, 0.25) },
            { geo: dorsal, color: spine },
            { geo: finL, color: spine.clone().lerp(base, 0.15) },
            { geo: finR, color: spine.clone().lerp(base, 0.15) },
            { geo: eyeL, color: 0xf5f5f0 },
            { geo: eyeR, color: 0xf5f5f0 },
            { geo: pupilL, color: 0x101010 },
            { geo: pupilR, color: 0x101010 }
        ]);
    }

    function createFish(isBoss = false, isFast = false, isGolden = false, spawnInside = false) {
        const id = ++fishIdCounter;
        const assetName = isGolden ? 'golden' : FISH_TYPES[Math.floor(Math.random() * FISH_TYPES.length)].name;
        const geo = FISH_GEO[assetName];

        let len;
        if (isGolden) len = 2.0 + Math.random() * 0.5;
        else if (isBoss) len = 7 + Math.random() * 2;
        else if (isFast) len = 1.9 + Math.random() * 0.4;
        else len = 2.4 + Math.random() * 1.2;

        let baseSpeed;
        if (isGolden) baseSpeed = 2.4 + Math.random() * 1.0;
        else if (isFast) baseSpeed = 3.2 + Math.random() * 1.2;
        else if (isBoss) baseSpeed = 0.9 + Math.random() * 0.4;
        else baseSpeed = 1.0 + Math.random() * 0.8;

        // spawn position: inside the pond for the opening batch, otherwise just
        // outside the bounds gliding in like the fish swam in from open water
        let x, z, yaw;
        if (spawnInside) {
            x = bounds.minX + 2 + Math.random() * (bounds.maxX - bounds.minX - 4);
            z = bounds.minZ + 2 + Math.random() * (bounds.maxZ - bounds.minZ - 4);
            yaw = Math.random() * Math.PI * 2;
        } else {
        const edge = Math.floor(Math.random() * 4);
        switch (edge) {
            case 0: x = bounds.minX - 3; z = bounds.minZ + Math.random() * (bounds.maxZ - bounds.minZ); yaw = 0; break;
            case 1: x = bounds.maxX + 3; z = bounds.minZ + Math.random() * (bounds.maxZ - bounds.minZ); yaw = Math.PI; break;
            case 2: z = bounds.minZ - 3; x = bounds.minX + Math.random() * (bounds.maxX - bounds.minX); yaw = Math.PI / 2; break;
            default: z = bounds.maxZ + 3; x = bounds.minX + Math.random() * (bounds.maxX - bounds.minX); yaw = -Math.PI / 2; break;
        }
        }

        const group = new THREE.Group();
        const isGhost = isBoss;   // semi-transparent, like the old boss fish

        const mat = makeFishMaterial(isGolden, isGhost ? 0.5 : undefined);
        const mesh = new THREE.Mesh(geo, mat);
        mesh.scale.setScalar(len / 2.05);
        group.add(mesh);

        const baseY = FISH_Y_MIN + Math.random() * (FISH_Y_MAX - FISH_Y_MIN);

        let glowSprite = null, glowMat = null, starMesh = null;
        if (isGolden) {
            glowMat = new THREE.SpriteMaterial({
                map: glowTexture, transparent: true, opacity: 0.7,
                blending: THREE.AdditiveBlending, depthWrite: false
            });
            glowSprite = new THREE.Sprite(glowMat);
            glowSprite.scale.setScalar(len * 2.2);
            group.add(glowSprite);
        }
        if (isBoss) {
            starMesh = new THREE.Mesh(starGeo, starMat);
            starMesh.position.y = len * 0.75 + 1;
            group.add(starMesh);
        }

        scene.add(group);

        return {
            id, group, mesh, baseMat: mat, baseMatOpacity: isGhost ? 0.5 : 1,
            glowSprite, glowMat, starMesh,
            u: mat.userData.u,
            mats: [],
            x, z, y: baseY, baseY, yaw, targetYaw: yaw, turnTimer: 1 + Math.random() * 2.5,
            speed: baseSpeed, baseSpeed, boost: 0,
            len, hitRadius: Math.max(1.2, len * 0.8),
            bobPhase: Math.random() * Math.PI * 2,
            tapped: 0, tapWindowStart: 0,
            popping: false, popOpacity: 1, spawnScale: 0.15,
            isBoss, isFast, isGolden,
            priority: isGolden ? 4 : (isFast ? 3 : (isBoss ? 1 : 2)),
            colorHex: assetName === 'golden' ? GOLDEN_COLOR : FISH_TYPES.find(t => t.name === assetName).color
        };
    }

    function removeFish(f) {
        scene.remove(f.group);
        if (f.baseMat) f.baseMat.dispose();
        if (f.glowMat) f.glowMat.dispose();
        for (const m of f.mats) m.dispose();
    }

    // ============================== Effects ==============================

    function spawnRipple(x, z, big) {
        const mat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.65, depthWrite: false });
        const mesh = new THREE.Mesh(ringGeo, mat);
        mesh.position.set(x, SURFACE_Y + 0.08, z);
        mesh.scale.setScalar(big ? 2 : 1);
        scene.add(mesh);
        ripples.push({ mesh, mat, life: 1, speed: big ? 9 : 6 });
    }

    function spawnBurst(x, y, z, colorHex, count) {
        const n = count || QUALITY_CONFIG[settings.quality].popParticles;
        const pos = new Float32Array(n * 3);
        const vel = new Float32Array(n * 3);
        for (let i = 0; i < n; i++) {
            pos[i * 3] = x; pos[i * 3 + 1] = y; pos[i * 3 + 2] = z;
            const a = Math.random() * Math.PI * 2, up = Math.random() * 2 - 0.6, sp = 2 + Math.random() * 4;
            vel[i * 3] = Math.cos(a) * sp;
            vel[i * 3 + 1] = up * sp * 0.6;
            vel[i * 3 + 2] = Math.sin(a) * sp;
        }
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        const mat = new THREE.PointsMaterial({ color: new THREE.Color(colorHex), size: 0.55, transparent: true, opacity: 1, depthWrite: false });
        const points = new THREE.Points(geo, mat);
        scene.add(points);
        bursts.push({ points, geo, mat, vel, life: 1 });
    }

    function spawnFloater(x, y, z, text, combo) {
        const el = document.createElement('div');
        el.className = 'floating-points';
        el.style.fontSize = combo ? '26px' : '32px';
        if (combo) el.style.color = '#67e8f9';
        el.textContent = text;
        // position immediately so it doesn't flash in the corner before the next frame
        const v = new THREE.Vector3(x, y, z).project(camera);
        el.style.left = ((v.x + 1) / 2 * window.innerWidth) + 'px';
        el.style.top = ((-v.y + 1) / 2 * window.innerHeight) + 'px';
        document.getElementById('floating-points-container').appendChild(el);
        floaters.push({ el, x, y, z, life: 1.4 });
    }

    function showComboDisplay(streak, bonus) {
        const el = document.getElementById('combo-display');
        el.textContent = 'Combo x' + streak + '!  +' + bonus;
        el.classList.remove('hidden');
        el.style.opacity = '1';
        clearTimeout(comboHideTimer);
        comboHideTimer = setTimeout(() => { el.style.opacity = '0'; }, 1400);
    }

    function hideComboDisplay() {
        clearTimeout(comboHideTimer);
        const el = document.getElementById('combo-display');
        el.style.opacity = '0';
    }

    // ============================== Tap handling ==============================

    const pawCooldowns = new Map();   // pointerId -> last tap time
    const PAW_COOLDOWN = 80;

    function tapFromClient(cx, cy, pointerId) {
        if (gameState !== 'playing' || isPaused) return;
        const now = performance.now();
        const last = pawCooldowns.get(pointerId) || 0;
        if (now - last < PAW_COOLDOWN) return;
        pawCooldowns.set(pointerId, now);

        const rect = canvas.getBoundingClientRect();
        const nx = ((cx - rect.left) / rect.width) * 2 - 1;
        const ny = -((cy - rect.top) / rect.height) * 2 + 1;
        raycaster.setFromCamera({ x: nx, y: ny }, camera);
        const ray = raycaster.ray;

        const surf = rayPointAtY(ray, SURFACE_Y);

        // find the fish under the paw: nearest fish whose plane the ray crosses within hitRadius.
        // A fish directly beneath a lily pad (its own x/z) is protected; an incidental pad
        // overlapping the ray higher up must not veto a clear fish hit (perspective parallax).
        const candidates = [];
        for (const f of fish) {
            if (f.popping || f.spawnScale < 0.5) continue;
            if (isUnderLilyPad(f.x, f.z)) continue;
            const p = rayPointAtY(ray, f.y);
            if (!p) continue;
            const dx = p.x - f.x, dz = p.z - f.z;
            const d2 = dx * dx + dz * dz;
            const r = f.hitRadius;
            if (d2 < r * r) candidates.push({ f, d2 });
        }
        candidates.sort((a, b) => b.f.priority - a.f.priority || a.d2 - b.d2);
        const best = candidates.length ? candidates[0].f : null;

        if (surf) spawnRipple(surf.x, surf.z, false);
        playSplashSound();

        if (best) {
            applyTap(best, surf ? surf.x : best.x, surf ? surf.z : best.z, now);
            return { blocked: null, hitId: best.id, candidates: candidates.length };
        }
        // no fish hit: tapping a pad itself is just a splash (pads protect their fish)
        return { blocked: surf && isUnderLilyPad(surf.x, surf.z) ? 'surface-pad' : null, surf };
    }

    function applyTap(f, px, pz, now) {
        const res = Rules.decideTap(f, now);

        if (res.pop) {
            // combo: consecutive pops within the window chain up
            if (now - lastPopTime <= Rules.comboWindow) comboStreak++;
            else comboStreak = 1;
            lastPopTime = now;
            const bonus = Rules.comboBonus(comboStreak);
            const total = res.points + bonus;

            score += total;
            document.getElementById('score-value').textContent = score;
            stats.popped++;
            if (f.isGolden) stats.golden++;
            if (f.isBoss) stats.boss++;
            if (comboStreak > stats.bestStreak) stats.bestStreak = comboStreak;

            playPopSound();
            if (f.isGolden || f.isBoss) playMeow(f.isBoss);
            vibrate(40);

            spawnBurst(f.x, f.y, f.z, f.colorHex);
            spawnRipple(f.x, f.z, true);
            spawnFloater(f.x, f.y, f.z, '+' + total, bonus > 0);
            if (bonus > 0) showComboDisplay(comboStreak, bonus);

            popFish(f);
        } else {
            score += res.points;
            document.getElementById('score-value').textContent = score;
            playScoreSound();
            vibrate(15);
            spawnFloater(f.x, f.y, f.z, '+' + res.points, false);

            f.tapped++;
            if (f.tapWindowStart === 0) f.tapWindowStart = now;
            f.boost = 1;
            // dart away from the paw
            const flee = Math.atan2(f.z - pz, f.x - px);
            f.yaw = flee;
            f.targetYaw = flee;
        }
    }

    function popFish(f) {
        f.popping = true;
        f.popOpacity = 1;
        f.fadeMats = [];
        // clone the fish's own materials once so this fish alone can fade out;
        // the spine uniforms are shared so the bend keeps flowing during the fade
        const bodyM = f.baseMat.clone();
        bodyM.onBeforeCompile = f.baseMat.onBeforeCompile;
        bodyM.customProgramCacheKey = f.baseMat.customProgramCacheKey;
        bodyM.userData.u = f.u;
        bodyM.transparent = true;
        f.mesh.material = bodyM;
        f.fadeMats.push({ m: bodyM, base: f.baseMatOpacity });
        if (f.glowMat) {
            const gm = f.glowMat.clone();
            gm.transparent = true;
            f.glowSprite.material = gm;
            f.fadeMats.push({ m: gm, base: 0.7 });
        }
        if (f.starMesh) {
            const sm = starMat.clone();
            sm.transparent = true;
            f.starMesh.material = sm;
            f.fadeMats.push({ m: sm, base: 1 });
        }
        f.baseMat.dispose(); f.baseMat = null;
        if (f.glowMat) { f.glowMat.dispose(); f.glowMat = null; }
        f.mats = f.fadeMats.map(x => x.m);
    }

    // ============================== Update loop ==============================

    function updateFish(dt) {
        const speedMult = settings.fishSpeed;
        const now = performance.now();

        for (let i = fish.length - 1; i >= 0; i--) {
            const f = fish[i];

            if (f.popping) {
                f.popOpacity -= dt * 2.8;
                const s = 1 + (1 - Math.max(0, f.popOpacity)) * 0.5;
                f.group.scale.setScalar(s);
                for (const fm of f.fadeMats) fm.m.opacity = fm.base * Math.max(0, f.popOpacity);
                if (f.popOpacity <= 0) {
                    removeFish(f);
                    fish.splice(i, 1);
                }
                continue;
            }

            // spawn scale-in
            if (f.spawnScale < 1) {
                f.spawnScale = Math.min(1, f.spawnScale + dt * 2.5);
            }

            // tap-window expiry (mirrors decideTap windows)
            if (f.tapped > 0 && f.tapWindowStart > 0) {
                const elapsed = now - f.tapWindowStart;
                if (elapsed > Rules.windowFor(f) && f.tapped < Rules.tapsReq[Rules.kindOf(f)] - 1) {
                    f.tapped = 0;
                    f.tapWindowStart = 0;
                }
            }

            const boosting = f.boost > 0;
            if (boosting) f.boost -= dt;
            const spd = f.baseSpeed * (boosting ? 3 : 1) * speedMult;

            f.turnTimer -= dt;
            if (f.turnTimer <= 0) {
                f.targetYaw = Math.random() * Math.PI * 2;
                f.turnTimer = 0.8 + Math.random() * 2.5;
            }

            let dYaw = f.targetYaw - f.yaw;
            while (dYaw > Math.PI) dYaw -= Math.PI * 2;
            while (dYaw < -Math.PI) dYaw += Math.PI * 2;
            f.yaw += dYaw * Math.min(1, dt * 1.6);

            f.x += Math.cos(f.yaw) * spd * dt;
            f.z += Math.sin(f.yaw) * spd * dt;

            // steer away from edges
            if (f.x < bounds.minX + EDGE_MARGIN) { f.targetYaw = (Math.random() - 0.5) * 0.5; f.turnTimer = 0.5; }
            if (f.x > bounds.maxX - EDGE_MARGIN) { f.targetYaw = Math.PI + (Math.random() - 0.5) * 0.5; f.turnTimer = 0.5; }
            if (f.z < bounds.minZ + EDGE_MARGIN) { f.targetYaw = Math.PI / 2 + (Math.random() - 0.5) * 0.5; f.turnTimer = 0.5; }
            if (f.z > bounds.maxZ - EDGE_MARGIN) { f.targetYaw = -Math.PI / 2 + (Math.random() - 0.5) * 0.5; f.turnTimer = 0.5; }

            // pose
            f.y = f.baseY + Math.sin(animTime * 1.3 + f.bobPhase) * 0.4;
            f.group.position.set(f.x, f.y, f.z);
            f.group.rotation.y = -f.yaw;
            f.group.scale.setScalar(f.spawnScale);

            // spine rig: gentle cruise beat, quicker when boosting or swimming fast
            if (f.u) {
                f.u.uTime.value = animTime;
                f.u.uFreq.value = (boosting ? 20 : 9) + f.baseSpeed * 1.5;
                f.u.uAmp.value = boosting ? 0.34 : 0.27;
            }


            if (f.starMesh) {
                f.starMesh.rotation.y += dt * 3;
                f.starMesh.position.y = f.len * 0.75 + 1 + Math.sin(animTime * 2) * 0.15;
            }
        }

        // gentle separation: fish bob vertically with different phases, so two
        // overlapping fish would clip through each other and flicker. Push and
        // steer apart whenever bodies are near. ponytail: O(n²) pairs — fine at ≤25 fish.
        for (let a = 0; a < fish.length; a++) {
            const fa = fish[a];
            if (fa.popping) continue;
            for (let b = a + 1; b < fish.length; b++) {
                const fb = fish[b];
                if (fb.popping) continue;
                const dx = fa.x - fb.x, dy = fa.y - fb.y, dz = fa.z - fb.z;
                const minDist = (fa.len + fb.len) * 0.5;
                const d2 = dx * dx + dy * dy * 4 + dz * dz;   // depth gaps matter less — fish can pass over/under
                if (d2 > minDist * minDist || d2 < 1e-6) continue;
                const d = Math.sqrt(d2);
                const push = (minDist - d) / d * 0.5;
                fa.x += dx * push; fa.z += dz * push;
                fb.x -= dx * push; fb.z -= dz * push;
                fa.targetYaw = Math.atan2(dz, dx);
                fb.targetYaw = Math.atan2(-dz, -dx);
            }
        }
    }

    function updateEffects(dt) {
        for (let i = ripples.length - 1; i >= 0; i--) {
            const r = ripples[i];
            r.life -= dt * 1.4;
            r.mesh.scale.addScalar(r.speed * dt);
            r.mat.opacity = Math.max(0, r.life) * 0.65;
            if (r.life <= 0) {
                scene.remove(r.mesh);
                r.mat.dispose();
                ripples.splice(i, 1);
            }
        }

        for (let i = bursts.length - 1; i >= 0; i--) {
            const b = bursts[i];
            b.life -= dt * 1.1;
            const pos = b.geo.attributes.position;
            for (let j = 0; j < pos.count; j++) {
                b.vel[j * 3 + 1] += 0.8 * dt;   // bursts drift upward in water
                b.vel[j * 3] *= 0.97; b.vel[j * 3 + 1] *= 0.97; b.vel[j * 3 + 2] *= 0.97;
                pos.array[j * 3] += b.vel[j * 3] * dt;
                pos.array[j * 3 + 1] += b.vel[j * 3 + 1] * dt;
                pos.array[j * 3 + 2] += b.vel[j * 3 + 2] * dt;
            }
            pos.needsUpdate = true;
            b.mat.opacity = Math.max(0, b.life);
            if (b.life <= 0) {
                scene.remove(b.points);
                b.geo.dispose();
                b.mat.dispose();
                bursts.splice(i, 1);
            }
        }

        // HTML floaters anchored to 3D points
        const w = window.innerWidth, h = window.innerHeight;
        const v = new THREE.Vector3();
        for (let i = floaters.length - 1; i >= 0; i--) {
            const fl = floaters[i];
            fl.life -= dt * 0.9;
            fl.y += dt * 2;
            if (fl.life <= 0) {
                fl.el.remove();
                floaters.splice(i, 1);
                continue;
            }
            v.set(fl.x, fl.y, fl.z).project(camera);
            fl.el.style.left = ((v.x + 1) / 2 * w) + 'px';
            fl.el.style.top = ((-v.y + 1) / 2 * h) + 'px';
            fl.el.style.opacity = Math.min(1, fl.life);
        }
    }

    function updateAmbience(dt) {
        if (motePoints) {
            const pos = motePoints.geometry.attributes.position;
            for (let i = 0; i < pos.count; i++) {
                pos.array[i * 3] += moteDrift[i * 2] * dt;
                pos.array[i * 3 + 1] += moteDrift[i * 2 + 1] * dt;
                if (pos.array[i * 3] > 35) pos.array[i * 3] = -35;
                if (pos.array[i * 3] < -35) pos.array[i * 3] = 35;
            }
            pos.needsUpdate = true;
        }
        // lily pads bob with the ripples and drift very slowly across the pond
        for (const p of lilyPads) {
            p.x += p.vx * dt;
            p.z += p.vz * dt;
            if (p.x < bounds.minX + 1 || p.x > bounds.maxX - 1) p.vx = -p.vx;
            if (p.z < bounds.minZ + 1 || p.z > bounds.maxZ - 1) p.vz = -p.vz;
            p.mesh.position.x = p.x;
            p.mesh.position.z = p.z;
            p.mesh.position.y = SURFACE_Y + 0.06 + Math.sin(animTime * 0.9 + p.bobPhase) * 0.07;
            p.mesh.rotation.x = Math.sin(animTime * 0.7 + p.bobPhase * 1.3) * 0.05;
            p.mesh.rotation.z = Math.cos(animTime * 0.6 + p.spinPhase) * 0.05;
        }
    }

    let lastFrameT = 0;

    function gameLoop(t) {
        requestAnimationFrame(gameLoop);
        const dt = Math.min((t - lastFrameT) / 1000, 0.05);
        lastFrameT = t;
        if (dt <= 0) return;
        animTime += dt;

        if (!isPaused) {
            updateFish(dt);
            updateEffects(dt);
            updateAmbience(dt);
        }
        updateFly(dt);
        renderer.render(scene, camera);
    }

    // ============================== Spawning ==============================

    function activeFishCount() {
        let n = 0;
        for (const f of fish) if (!f.popping) n++;
        return n;
    }

    function spawnFish() {
        if (activeFishCount() < settings.fishCount) fish.push(createFish());
    }
    function spawnFastFish() {
        if (activeFishCount() < settings.fishCount) fish.push(createFish(false, true, false));
    }
    function spawnGoldenFish() {
        if (!fish.some(f => f.isGolden && !f.popping)) fish.push(createFish(false, false, true));
    }
    function spawnBossFish() {
        if (!fish.some(f => f.isBoss && !f.popping)) fish.push(createFish(true, false, false));
    }

    function startSpawners() {
        spawnInterval = setInterval(spawnFish, 2000);
        fastFishInterval = setInterval(spawnFastFish, 8000 + Math.random() * 7000);
        goldenFishInterval = setInterval(spawnGoldenFish, 8000 + Math.random() * 7000);
        bossFishInterval = setInterval(spawnBossFish, 20000 + Math.random() * 20000);
    }

    function stopSpawners() {
        clearInterval(spawnInterval);
        clearInterval(fastFishInterval);
        clearInterval(goldenFishInterval);
        clearInterval(bossFishInterval);
    }

    function clearAllFish() {
        for (const f of fish) removeFish(f);
        fish = [];
    }

    // ============================== Game flow ==============================

    function startGame() {
        gameState = 'playing';
        score = 0;
        timeLeft = settings.duration;
        comboStreak = 0;
        lastPopTime = 0;
        stats = { popped: 0, golden: 0, boss: 0, bestStreak: 0 };
        isPaused = false;

        clearAllFish();
        for (const r of ripples) { scene.remove(r.mesh); r.mat.dispose(); }
        ripples = [];
        for (const b of bursts) { scene.remove(b.points); b.geo.dispose(); b.mat.dispose(); }
        bursts = [];
        for (const fl of floaters) fl.el.remove();
        floaters = [];
        hideComboDisplay();

        document.getElementById('score-value').textContent = '0';
        document.getElementById('timer-value').textContent = formatTime(timeLeft);
        document.getElementById('timer-value').classList.remove('timer-warning');
        document.getElementById('menu-screen').classList.add('hidden');
        document.getElementById('game-over-screen').classList.add('hidden');
        document.getElementById('settings-modal').classList.add('hidden');
        document.getElementById('score-display').classList.remove('hidden');
        document.getElementById('sound-btn').classList.remove('hidden');
        document.getElementById('timer-display').classList.toggle('hidden', settings.foreverMode);

        buildLilyPads();
        decorateFloor();   // fresh random scatter of rocks, pebbles and plants

        for (let i = 0; i < settings.fishCount; i++) fish.push(createFish(false, false, false, true));

        startSpawners();
        requestWakeLock();

        if (!settings.foreverMode) {
            gameTimer = setInterval(() => {
                timeLeft--;
                document.getElementById('timer-value').textContent = formatTime(Math.max(0, timeLeft));
                if (timeLeft <= 10) document.getElementById('timer-value').classList.add('timer-warning');
                if (timeLeft <= 0) endGame();
            }, 1000);
        }
    }

    function endGame() {
        gameState = 'ended';
        stopSpawners();
        clearInterval(gameTimer);
        releaseWakeLock();
        hideComboDisplay();

        document.getElementById('final-score').textContent = score;
        document.getElementById('stat-popped').textContent = stats.popped;
        document.getElementById('stat-golden').textContent = stats.golden;
        document.getElementById('stat-boss').textContent = stats.boss;
        document.getElementById('stat-combo').textContent = 'x' + stats.bestStreak;
        document.getElementById('game-over-screen').classList.remove('hidden');

        saveHighScore(score);
    }

    function stopGame() {
        gameState = 'menu';
        stopSpawners();
        clearInterval(gameTimer);
        releaseWakeLock();
        hideComboDisplay();

        document.getElementById('game-over-screen').classList.add('hidden');
        document.getElementById('menu-screen').classList.remove('hidden');
        document.getElementById('score-display').classList.add('hidden');
        document.getElementById('sound-btn').classList.add('hidden');
        document.getElementById('timer-value').classList.remove('timer-warning');
    }

    function showMenu() { stopGame(); }

    function formatTime(seconds) {
        const m = Math.floor(seconds / 60);
        const s = (seconds % 60).toString().padStart(2, '0');
        return m + ':' + s;
    }

    // ============================== High scores ==============================

    function loadHighScores() {
        try {
            const saved = localStorage.getItem(SCORES_KEY);
            if (saved) {
                const scores = JSON.parse(saved);
                renderHighScores(scores);
                return scores;
            }
        } catch (e) {}
        return [];
    }

    function saveHighScore(newScore) {
        try {
            const saved = localStorage.getItem(SCORES_KEY) || '[]';
            let scores = JSON.parse(saved);
            scores.push({ score: newScore, date: new Date().toLocaleDateString() });
            scores.sort((a, b) => b.score - a.score);
            scores = scores.slice(0, 10);
            localStorage.setItem(SCORES_KEY, JSON.stringify(scores));
            renderHighScores(scores);

            if (scores[0] && scores[0].score === newScore) {
                document.getElementById('new-high-score').classList.remove('hidden');
            } else {
                document.getElementById('new-high-score').classList.add('hidden');
            }
        } catch (e) {}
    }

    function renderHighScores(scores) {
        if (scores.length > 0) {
            document.getElementById('high-scores').classList.remove('hidden');
            const list = document.getElementById('high-scores-list');
            list.innerHTML = scores.slice(0, 5).map((s, i) =>
                '<div class="high-score-item"><span>#' + (i + 1) + ': ' + s.score + ' pts</span><span style="font-size: 12px; color: #9ca3af;">' + s.date + '</span></div>'
            ).join('');
        }
    }

    // ============================== Settings (persisted now) ==============================

    function loadSettings() {
        try {
            const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY));
            if (saved && typeof saved === 'object') {
                return Object.assign({}, DEFAULT_SETTINGS, saved);
            }
        } catch (e) {}
        return Object.assign({}, DEFAULT_SETTINGS);
    }

    function saveSettings() {
        try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (e) {}
    }

    function applySettingsToUI() {
        document.getElementById('duration-slider').value = settings.duration;
        document.getElementById('duration-label').textContent = 'Duration: ' + formatTime(settings.duration);
        document.getElementById('duration-slider-modal').value = settings.duration;
        document.getElementById('duration-label-modal').textContent = 'Duration: ' + formatTime(settings.duration);

        document.getElementById('fish-count-slider').value = settings.fishCount;
        document.getElementById('fish-count-label').textContent = 'Fish: ' + settings.fishCount;
        document.getElementById('fish-count-slider-modal').value = settings.fishCount;
        document.getElementById('fish-count-label-modal').textContent = 'Fish: ' + settings.fishCount;

        document.getElementById('fish-speed-slider').value = settings.fishSpeed * 10;
        document.getElementById('fish-speed-label').textContent = 'Speed: ' + settings.fishSpeed.toFixed(1) + 'x';
        document.getElementById('fish-speed-slider-modal').value = settings.fishSpeed * 10;
        document.getElementById('fish-speed-label-modal').textContent = 'Speed: ' + settings.fishSpeed.toFixed(1) + 'x';

        document.getElementById('forever-toggle').classList.toggle('active', settings.foreverMode);
        document.getElementById('forever-toggle-modal').classList.toggle('active', settings.foreverMode);
        document.getElementById('duration-setting').style.display = settings.foreverMode ? 'none' : 'block';
        document.getElementById('duration-setting-modal').style.display = settings.foreverMode ? 'none' : 'block';

        updateSoundIcons();
        updateQualityButtons();
        updateFloorButtons();
    }

    function toggleMenuSettings() {
        menuSettingsCollapsed = !menuSettingsCollapsed;
        const content = document.getElementById('menu-settings-content');
        const chevron = document.getElementById('settings-chevron');
        if (menuSettingsCollapsed) {
            content.classList.add('hidden');
            chevron.innerHTML = '<polyline points="6,9 12,15 18,9"/>';
        } else {
            content.classList.remove('hidden');
            chevron.innerHTML = '<polyline points="6,15 12,9 18,15"/>';
        }
    }

    function openSettings() {
        isPaused = true;
        document.getElementById('settings-modal').classList.remove('hidden');
        applySettingsToUI();
    }

    function closeSettings() {
        isPaused = false;
        document.getElementById('settings-modal').classList.add('hidden');
    }

    function updateDuration() {
        settings.duration = parseInt(document.getElementById('duration-slider').value);
        document.getElementById('duration-label').textContent = 'Duration: ' + formatTime(settings.duration);
        document.getElementById('duration-slider-modal').value = settings.duration;
        document.getElementById('duration-label-modal').textContent = 'Duration: ' + formatTime(settings.duration);
        saveSettings();
    }

    function updateDurationModal() {
        settings.duration = parseInt(document.getElementById('duration-slider-modal').value);
        document.getElementById('duration-label-modal').textContent = 'Duration: ' + formatTime(settings.duration);
        document.getElementById('duration-slider').value = settings.duration;
        document.getElementById('duration-label').textContent = 'Duration: ' + formatTime(settings.duration);
        saveSettings();
    }

    function updateFishCount() {
        settings.fishCount = parseInt(document.getElementById('fish-count-slider').value);
        document.getElementById('fish-count-label').textContent = 'Fish: ' + settings.fishCount;
        document.getElementById('fish-count-slider-modal').value = settings.fishCount;
        document.getElementById('fish-count-label-modal').textContent = 'Fish: ' + settings.fishCount;
        saveSettings();
    }

    function updateFishCountModal() {
        settings.fishCount = parseInt(document.getElementById('fish-count-slider-modal').value);
        document.getElementById('fish-count-label-modal').textContent = 'Fish: ' + settings.fishCount;
        document.getElementById('fish-count-slider').value = settings.fishCount;
        document.getElementById('fish-count-label').textContent = 'Fish: ' + settings.fishCount;
        saveSettings();
    }

    function updateFishSpeed() {
        settings.fishSpeed = parseInt(document.getElementById('fish-speed-slider').value) / 10;
        document.getElementById('fish-speed-label').textContent = 'Speed: ' + settings.fishSpeed.toFixed(1) + 'x';
        document.getElementById('fish-speed-slider-modal').value = settings.fishSpeed * 10;
        document.getElementById('fish-speed-label-modal').textContent = 'Speed: ' + settings.fishSpeed.toFixed(1) + 'x';
        saveSettings();
    }

    function updateFishSpeedModal() {
        settings.fishSpeed = parseInt(document.getElementById('fish-speed-slider-modal').value) / 10;
        document.getElementById('fish-speed-label-modal').textContent = 'Speed: ' + settings.fishSpeed.toFixed(1) + 'x';
        document.getElementById('fish-speed-slider').value = settings.fishSpeed * 10;
        document.getElementById('fish-speed-label').textContent = 'Speed: ' + settings.fishSpeed.toFixed(1) + 'x';
        saveSettings();
    }

    function toggleForeverMode() {
        settings.foreverMode = !settings.foreverMode;
        saveSettings();
        applySettingsToUI();
    }

    function toggleSound() {
        settings.soundEnabled = !settings.soundEnabled;
        saveSettings();
        updateSoundIcons();
    }

    function toggleSoundSetting() {
        settings.soundEnabled = !settings.soundEnabled;
        saveSettings();
        updateSoundIcons();
    }

    function updateSoundIcons() {
        document.getElementById('sound-on-icon').classList.toggle('hidden', !settings.soundEnabled);
        document.getElementById('sound-off-icon').classList.toggle('hidden', settings.soundEnabled);
        document.getElementById('sound-toggle').classList.toggle('active', settings.soundEnabled);
        document.getElementById('sound-toggle-modal').classList.toggle('active', settings.soundEnabled);
    }

    function setQuality(q) {
        settings.quality = q;
        saveSettings();
        applyPixelRatio();
        buildBubbles();
        buildMotes();
        updateQualityButtons();
    }

    function setFloor(name) {
        if (!FLOOR_SETS.some(s => s.id === name)) return;
        settings.floor = name;
        saveSettings();
        clearFloor();
        buildFloor();
        updateFloorButtons();
    }

    function updateFloorButtons() {
        FLOOR_SETS.forEach(s => {
            const b1 = document.getElementById('floor-' + s.id);
            const b2 = document.getElementById('floor-' + s.id + '-modal');
            if (b1) b1.classList.toggle('active', s.id === settings.floor);
            if (b2) b2.classList.toggle('active', s.id === settings.floor);
        });
    }

    function updateQualityButtons() {
        ['low', 'medium', 'high', 'ultra'].forEach(q => {
            const btn1 = document.getElementById('quality-' + q);
            const btn2 = document.getElementById('quality-' + q + '-modal');
            if (btn1) btn1.classList.toggle('active', q === settings.quality);
            if (btn2) btn2.classList.toggle('active', q === settings.quality);
        });
    }

    function clearAllData() {
        localStorage.removeItem(SCORES_KEY);
        localStorage.removeItem(SETTINGS_KEY);
        const floorChanged = settings.floor !== DEFAULT_SETTINGS.floor;
        settings = Object.assign({}, DEFAULT_SETTINGS);
        document.getElementById('high-scores').classList.add('hidden');
        if (floorChanged) { clearFloor(); buildFloor(); }
        applySettingsToUI();
    }

    // ============================== Fullscreen ==============================

    function toggleFullscreen() {
        if (!document.fullscreenElement) {
            document.documentElement.requestFullscreen().catch(() => {});
            isFullscreen = true;
        } else {
            document.exitFullscreen().catch(() => {});
            isFullscreen = false;
        }
        updateFullscreenUI();
    }

    function exitFullscreen() {
        document.exitFullscreen().catch(() => {});
        isFullscreen = false;
        updateFullscreenUI();
    }

    function updateFullscreenUI() {
        document.getElementById('control-bar').classList.toggle('hidden', isFullscreen);
        document.getElementById('fullscreen-exit').classList.toggle('hidden', !isFullscreen);
        document.getElementById('fullscreen-text').textContent = isFullscreen ? 'Exit Fullscreen' : 'Go Fullscreen';
    }

    document.addEventListener('fullscreenchange', () => {
        isFullscreen = !!document.fullscreenElement;
        updateFullscreenUI();
    });

    // ============================== Wake lock ==============================

    async function requestWakeLock() {
        try {
            if (navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen');
        } catch (e) { /* unsupported or denied — the game still works */ }
    }

    function releaseWakeLock() {
        try { if (wakeLock) { wakeLock.release(); wakeLock = null; } } catch (e) {}
    }

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && gameState === 'playing' && !wakeLock) {
            requestWakeLock();
        }
    });

    // ============================== Fly (screen-space, ported from 2D) ==============================

    function createFly() {
        const width = window.innerWidth;
        const height = window.innerHeight;
        const edge = Math.floor(Math.random() * 4);
        let x, y, targetX, targetY;
        switch (edge) {
            case 0: x = -30; y = Math.random() * height; targetX = width + 30; targetY = Math.random() * height; break;
            case 1: x = width + 30; y = Math.random() * height; targetX = -30; targetY = Math.random() * height; break;
            case 2: x = Math.random() * width; y = -30; targetX = Math.random() * width; targetY = height + 30; break;
            default: x = Math.random() * width; y = height + 30; targetX = Math.random() * width; targetY = -30; break;
        }
        return {
            x, y, targetX, targetY, startX: x, startY: y,
            progress: 0, speed: 0.35 + Math.random() * 0.15,   // crosses in ~2.5s regardless of fps
            wobble: Math.random() * Math.PI * 2, wingPhase: 0
        };
    }

    function updateFly(dt) {
        if (!fly) return;
        fly.progress += fly.speed * dt;
        fly.wobble += 0.15;
        fly.wingPhase += 0.8;

        if (fly.progress >= 1) { fly = null; renderFly(); return; }

        fly.x = fly.startX + (fly.targetX - fly.startX) * fly.progress;
        fly.y = fly.startY + (fly.targetY - fly.startY) * fly.progress + Math.sin(fly.wobble) * 30;
        renderFly();

        if (Math.random() < 0.02) playBuzzSound();
    }

    function renderFly() {
        const container = document.getElementById('fly-container');
        container.innerHTML = '';
        if (!fly) return;

        const div = document.createElement('div');
        div.className = 'fly';
        div.style.left = fly.x + 'px';
        div.style.top = fly.y + 'px';
        div.style.transform = 'translate(-50%, -50%)';

        const dx = fly.targetX - fly.startX;
        const dy = fly.targetY - fly.startY;
        const angle = Math.atan2(dy, dx) * 180 / Math.PI;
        const wingAngle = Math.sin(fly.wingPhase) * 45;

        div.innerHTML = '<svg width="24" height="24" viewBox="0 0 24 24" style="transform: rotate(' + angle + 'deg)"><ellipse cx="12" cy="12" rx="4" ry="3" fill="#1a1a1a"/><ellipse cx="8" cy="10" rx="5" ry="2.5" fill="#2d2d2d" transform="rotate(' + (-wingAngle) + ', 8, 10)"/><ellipse cx="16" cy="10" rx="5" ry="2.5" fill="#2d2d2d" transform="rotate(' + wingAngle + ', 16, 10)"/><circle cx="10" cy="11" r="1" fill="#800000"/><circle cx="14" cy="11" r="1" fill="#800000"/></svg>';
        container.appendChild(div);
    }

    function scheduleFly() {
        // the fly darts past quickly, then stays away for a long random while
        const delay = 60000 + Math.random() * 120000;
        flyTimeout = setTimeout(() => {
            if (!fly) fly = createFly();
            scheduleFly();
        }, delay);
    }

    // ============================== Input ==============================

    function initInput() {
        const container = document.getElementById('game-container');

        // Pointer events cover mouse AND every finger independently (per-pointerId),
        // so multi-paw taps each land where the paw actually is.
        container.addEventListener('pointerdown', e => {
            e.preventDefault();
            window.__lastTap = { x: e.clientX, y: e.clientY, pointerId: e.pointerId, state: gameState, paused: isPaused };
            tapFromClient(e.clientX, e.clientY, e.pointerId);
        });

        container.addEventListener('touchstart', e => e.preventDefault(), { passive: false });
        container.addEventListener('touchend', e => e.preventDefault(), { passive: false });
        container.addEventListener('contextmenu', e => e.preventDefault());
        document.addEventListener('touchmove', e => e.preventDefault(), { passive: false });
    }

    // ============================== Self-test ==============================

    function runSelfTest() {
        const results = [];
        const assert = (name, cond) => results.push({ name, ok: !!cond });

        const mk = (kind, tapped, windowStart) => ({ isGolden: kind === 'golden', isBoss: kind === 'boss', tapped, tapWindowStart: windowStart });
        const t0 = 100000;

        // normal fish: tap -> tap within 2s pops
        let f = mk('normal', 0, 0);
        let r = Rules.decideTap(f, t0);
        assert('normal first tap scores 1', !r.pop && r.points === 1);
        f.tapped = 1; f.tapWindowStart = t0;
        r = Rules.decideTap(f, t0 + 1500);
        assert('normal second tap within 2s pops for 3', r.pop && r.points === 3);
        r = Rules.decideTap(f, t0 + 2500);
        assert('normal second tap after 2s scores 1', !r.pop && r.points === 1);

        // boss: 4 taps within 5s
        f = mk('boss', 3, t0);
        r = Rules.decideTap(f, t0 + 4000);
        assert('boss 4th tap within 5s pops for 10', r.pop && r.points === 10);
        f = mk('boss', 3, t0);
        r = Rules.decideTap(f, t0 + 6000);
        assert('boss 4th tap after 5s scores 2', !r.pop && r.points === 2);

        // golden: 3 taps within 3s
        f = mk('golden', 2, t0);
        r = Rules.decideTap(f, t0 + 2000);
        assert('golden 3rd tap within 3s pops for 15', r.pop && r.points === 15);
        f = mk('golden', 2, t0);
        r = Rules.decideTap(f, t0 + 3500);
        assert('golden 3rd tap after 3s scores 1', !r.pop && r.points === 1);

        // combo bonus: 1st pop no bonus, grows, capped
        assert('combo 1 no bonus', Rules.comboBonus(1) === 0);
        assert('combo 2 +1', Rules.comboBonus(2) === 1);
        assert('combo 5 +4', Rules.comboBonus(5) === 4);
        assert('combo 9 capped at +4', Rules.comboBonus(9) === 4);

        // settings roundtrip
        const before = JSON.stringify(settings);
        saveSettings();
        const reloaded = loadSettings();
        assert('settings save/load roundtrip', JSON.stringify(reloaded) === before);

        const passed = results.filter(r => r.ok).length;
        const failed = results.length - passed;
        console.log('[CatFish self-test] ' + passed + ' passed, ' + failed + ' failed');
        results.filter(r => !r.ok).forEach(r => console.error('FAIL: ' + r.name));

        const banner = document.createElement('div');
        banner.style.cssText = 'position:fixed;bottom:12px;left:12px;z-index:9999;padding:10px 16px;border-radius:10px;font-family:monospace;font-size:14px;color:white;background:' + (failed ? '#dc2626' : '#16a34a') + ';';
        banner.textContent = 'Self-test: ' + passed + ' passed, ' + failed + ' failed';
        document.body.appendChild(banner);
    }

    // ============================== Init ==============================

    function init() {
        try {
            initThree();
        } catch (e) {
            const err = document.getElementById('webgl-error');
            err.style.display = 'flex';
            err.textContent = e.message === 'three.js failed to load'
                ? 'Could not load the 3D library (lib/three.min.js missing?)'
                : 'This device can\'t run the 3D pond (WebGL unavailable). Try another browser.';
            console.error(e);
            return;
        }

        applySettingsToUI();
        loadHighScores();
        buildLilyPads();
        decorateFloor();   // the pond behind the menu gets a scatter too

        // ambient fish behind the menu, so the pond is alive before the first tap
        for (let i = 0; i < 5; i++) fish.push(createFish(false, false, false, true));

        initInput();
        scheduleFly();
        requestAnimationFrame(gameLoop);

        if (location.search.indexOf('selftest') !== -1) runSelfTest();

        // tiny debug hook for automated checks (selftest, browser smoke test)
        window.__catfish = {
            state: () => gameState,
            score: () => score,
            stats: () => stats,
            fishList: () => fish.map(f => ({ id: f.id, popping: f.popping, isGolden: f.isGolden, isBoss: f.isBoss, isFast: f.isFast, x: f.x, y: f.y, z: f.z })),
            screenPos(id) {
                const f = fish.find(f => f.id === id);
                if (!f) return null;
                const v = new THREE.Vector3(f.x, f.y, f.z).project(camera);
                return { x: (v.x + 1) / 2 * window.innerWidth, y: (-v.y + 1) / 2 * window.innerHeight };
            },
            tapAt: (cx, cy, pid) => tapFromClient(cx, cy, pid || 'test'),
            pads: () => lilyPads.map(p => ({ x: Math.round(p.x * 10) / 10, z: Math.round(p.z * 10) / 10 })),
            floorMat: () => floorMesh.material,
            floorItems: () => floorItems.map(m => ({ x: Math.round(m.position.x * 10) / 10, z: Math.round(m.position.z * 10) / 10 })),
            endGame: () => endGame(),
            spawn: kind => fish.push(createFish(kind === 'boss', kind === 'fast', kind === 'golden'))
        };
    }

    init();

    // expose the functions the HTML shell calls
    window.startGame = startGame;
    window.stopGame = stopGame;
    window.showMenu = showMenu;
    window.openSettings = openSettings;
    window.closeSettings = closeSettings;
    window.toggleFullscreen = toggleFullscreen;
    window.exitFullscreen = exitFullscreen;
    window.toggleSound = toggleSound;
    window.toggleSoundSetting = toggleSoundSetting;
    window.toggleForeverMode = toggleForeverMode;
    window.toggleMenuSettings = toggleMenuSettings;
    window.updateDuration = updateDuration;
    window.updateDurationModal = updateDurationModal;
    window.updateFishCount = updateFishCount;
    window.updateFishCountModal = updateFishCountModal;
    window.updateFishSpeed = updateFishSpeed;
    window.updateFishSpeedModal = updateFishSpeedModal;
    window.setQuality = setQuality;
    window.setFloor = setFloor;
    window.clearAllData = clearAllData;
})();
