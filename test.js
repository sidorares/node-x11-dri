// Self-test for the native companion. No X server involved: exercises what
// the addon itself provides and skips whatever this machine lacks. Exits
// non-zero only when a capability that IS present malfunctions.
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const dri = require('./');

let failures = 0;
const report = (name, fn) => {
    try {
        const note = fn();
        console.log(`ok   ${name}${note ? ` (${note})` : ''}`);
    } catch (e) {
        if (e && e.skip) {
            console.log(`skip ${name} (${e.skip})`);
        } else {
            failures++;
            console.log(`FAIL ${name}: ${e.message}`);
        }
    }
};
const skip = why => { const e = new Error(why); e.skip = why; throw e; };

const caps = dri.probe();
console.log('probe:', caps);

// A surface in the GPU's own layout, or a linear one where the driver will
// not give EGL a window surface over a tiled buffer: NVIDIA's answers
// eglCreateWindowSurface over a render-only gbm surface with an error and
// takes the same size once it is linear — the retry ntk's swap chain makes
// (its `linearFallback`). Without it none of the GL tests below ran there.
const makeSurface = (gpu, width, height) => {
    try {
        return gpu.createSurface(width, height);
    } catch (e) {
        if (!/eglCreateWindowSurface/.test(e.message)) throw e;
        return gpu.createSurface(width, height, dri.GBM_USE.LINEAR);
    }
};

// Every GL test needs the same preamble — a render node, a context on it, a
// surface to draw into — and every one of them should skip rather than fail
// on a machine with no GPU to offer.
const glSurface = (size, opts) => {
    for (const [name, cap] of [['gbm', caps.gbm], ['egl', caps.egl], ['gles', caps.gles]])
        if (cap !== true)
            skip(`${name}: ${cap}`);
    if (dri.listRenderNodes().length === 0)
        skip('no /dev/dri/renderD*');
    let gpu;
    try {
        gpu = new dri.Gpu(opts);
    } catch (e) {
        skip(`render node unusable: ${e.message}`);
    }
    const surf = makeSurface(gpu, size, size);
    gpu.makeCurrent(surf);
    gpu.gl.viewport(0, 0, size, size);
    return { gpu, surf, gl: gpu.gl };
};

// A linked program, or an assertion carrying the log that explains why not.
const buildProgram = (gl, vsSrc, fsSrc) => {
    const compile = (type, src, what) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        assert.ok(gl.getShaderParameter(s, gl.COMPILE_STATUS),
            `${what}: ${gl.getShaderInfoLog(s)}`);
        return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, vsSrc, 'vertex shader'));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fsSrc, 'fragment shader'));
    gl.linkProgram(p);
    assert.ok(gl.getProgramParameter(p, gl.LINK_STATUS), `link: ${gl.getProgramInfoLog(p)}`);
    return p;
};

report('dup', () => {
    const fd = fs.openSync('/dev/null', 'r');
    const d = dri.dup(fd);
    assert.notStrictEqual(d, fd);
    fs.closeSync(fd);
    fs.fstatSync(d); // still open
    fs.closeSync(d);
});

// index.d.ts is hand-written, and the addon it describes grows entry points,
// so something has to hold the two together. This reads the declarations as
// text and compares names against the objects actually exported — no GPU and
// no TypeScript needed, which makes it the one GL-surface check that runs on
// every machine. `npm run test:types` is the other half: this says the names
// match, that says the signatures compile.
report('index.d.ts covers the runtime surface', () => {
    const dts = fs.readFileSync(path.join(__dirname, 'index.d.ts'), 'utf8');
    // members of one `export interface Name {` block, by their declaring line:
    // `readonly FOO: GLenum;` or `bar(...)`. Continuation lines of a wrapped
    // signature are indented further and so cannot match.
    const membersOf = name => {
        const block = new RegExp(`^export interface ${name}[^{]*\\{\\n([\\s\\S]*?)^\\}`, 'm').exec(dts);
        assert.ok(block, `index.d.ts declares interface ${name}`);
        return new Set([...block[1].matchAll(/^ {4}(?:readonly )?(\w+)\??\s*[:(]/gm)].map(m => m[1]));
    };
    // top-level declarations only — matching anywhere in the file would let a
    // missing export pass because some interface happens to have a member of
    // the same name
    const exported = new Set([...dts.matchAll(
        /^export (?:declare )?(?:const|function|class|interface|type) (\w+)/gm)].map(m => m[1]));
    for (const name of Object.keys(dri))
        assert.ok(exported.has(name), `index.d.ts declares the ${name} export`);

    // the two halves of `gl`: constants and entry points
    const constants = membersOf('GLConstants');
    const methods = membersOf('GLContext');
    const both = new Set([...constants, ...methods]);

    for (const name of Object.keys(dri.GL))
        assert.ok(constants.has(name), `index.d.ts declares GL.${name}`);
    for (const name of Object.keys(dri.gl))
        assert.ok(both.has(name), `index.d.ts declares gl.${name}`);

    // and nothing declared has gone away — a typo here would otherwise be a
    // method consumers can call and the addon does not have
    for (const name of both)
        assert.ok(name in dri.gl, `gl.${name} is declared but does not exist`);
    for (const name of constants)
        assert.ok(name in dri.GL, `GL.${name} is declared but does not exist`);

    // the small constant objects, checked the same way
    for (const [group, values] of [['FORMAT', dri.FORMAT], ['GBM_USE', dri.GBM_USE],
        ['MODIFIER', dri.MODIFIER], ['DMABUF_SYNC', dri.DMABUF_SYNC]]) {
        const block = new RegExp(`export declare const ${group}: \\{\\n([\\s\\S]*?)^\\};`, 'm').exec(dts);
        assert.ok(block, `index.d.ts declares ${group}`);
        const names = new Set([...block[1].matchAll(/^ {4}readonly (\w+):/gm)].map(m => m[1]));
        assert.deepStrictEqual([...names].sort(), Object.keys(values).sort(),
            `${group} matches its declaration`);
    }

    return `${constants.size} constants, ${methods.size} entry points`;
});

// The degradation contract on hosts with no dma-buf ABI (macOS and friends):
// the entry points exist and throw something that explains itself, rather
// than being absent or crashing. Loading the addon at all is half the test.
report('non-dma-buf platform degrades cleanly', () => {
    if (caps.dmabuf !== false)
        skip('this host has dma-buf');
    assert.strictEqual(dri.listRenderNodes().length, 0, 'no render nodes off Linux');
    assert.throws(() => dri.createUdmabuf(4096), /dma-buf/, 'udmabufCreate explains itself');
    assert.throws(() => dri.dmabufSync(0, 0), /dma-buf/, 'dmabufSync explains itself');
    assert.throws(() => dri.mapDmabuf(0, 4096), /dma-buf/, 'mapDmabuf explains itself');
    assert.throws(() => new dri.Gpu({}), /DRI3|DRM/, 'Gpu explains itself');
    return `${caps.platform}: gbm/dma-buf reported unavailable`;
});

// The Apple-DRI/CGL backend, as far as it goes with no X server: everything
// except the surface attach — WindowServer handshake, a core-profile context,
// the ES2-shader shim, the default VAO, and an FBO round trip. The attach
// itself needs an XQuartz window to exist (examples/xquartz/cube.js is that
// test). Skips where the WindowServer is unreachable (SSH, CI without a GUI
// session) rather than failing.
report('Apple-DRI context: ES2 shaders + FBO on CGL', () => {
    if (caps.appledri !== true)
        skip(typeof caps.appledri === 'string' ? caps.appledri : 'appledri unavailable');
    try {
        dri.apple.clientId();
    } catch (e) {
        skip(`WindowServer unreachable: ${e.message}`);
    }
    const ctx = new dri.apple.Context({ depthSize: 0 });
    try {
        ctx.makeCurrent();
        const gl = dri.gl;
        assert.ok(ctx.glVersion.major >= 3, `core profile expected, got ${ctx.glVersion.string}`);
        assert.strictEqual(ctx.features.vertexArrayObject, true, 'VAO feature on 4.1');

        const SIZE = 32;
        const tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, SIZE, SIZE, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        const fbo = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
        assert.strictEqual(gl.checkFramebufferStatus(gl.FRAMEBUFFER), gl.FRAMEBUFFER_COMPLETE);
        gl.viewport(0, 0, SIZE, SIZE);

        // WebGL-1 spelling, no #version line — the shim must make the core
        // profile accept it
        const prog = buildProgram(gl, `
            attribute vec2 aPos;
            void main() { gl_Position = vec4(aPos, 0.0, 1.0); }
        `, `
            precision mediump float;
            void main() { gl_FragColor = vec4(1.0, 0.5, 0.0, 1.0); }
        `);
        const vbo = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.bufferData(gl.ARRAY_BUFFER,
            new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
        const aPos = gl.getAttribLocation(prog, 'aPos');
        gl.useProgram(prog);
        gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(aPos);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        assert.strictEqual(gl.getError(), gl.NO_ERROR);

        const px = new Uint8Array(4);
        gl.readPixels(SIZE >> 1, SIZE >> 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        assert.ok(px[0] === 255 && px[1] >= 120 && px[1] <= 135 && px[2] === 0,
            `fullscreen-triangle pixel: got [${px.join(', ')}]`);

        const exts = gl.getSupportedExtensions();
        assert.ok(Array.isArray(exts) && exts.length > 0, 'extension list on a core profile');
        return `${gl.getString(gl.RENDERER)}, GL ${ctx.glVersion.major}.${ctx.glVersion.minor}`;
    } finally {
        ctx.destroy();
    }
});

// The IOSurface render target — the Cocoa-backend presentation path, tested
// end to end without any compositor: draw into the target, read the pixels
// back off its framebuffer, and check the surface got a process-global id
// the presentation side could look up.
report('Apple IOSurface target: draw, read back, global id', () => {
    if (caps.appledri !== true)
        skip(typeof caps.appledri === 'string' ? caps.appledri : 'appledri unavailable');
    try {
        dri.apple.clientId();
    } catch (e) {
        skip(`WindowServer unreachable: ${e.message}`);
    }
    const ctx = new dri.apple.Context({ depthSize: 16 });
    try {
        const target = ctx.createTarget(24, 16);
        const sid = target.iosurfaceId;
        try {
            assert.ok(target.iosurfaceId > 0, 'IOSurfaceID is global and nonzero');
            assert.strictEqual(target.width, 24);
            assert.strictEqual(target.height, 16);
            const gl = dri.gl;
            target.bind();
            gl.viewport(0, 0, 24, 16);
            gl.clearColor(0.0, 1.0, 0.25, 1.0);
            gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
            gl.flush();
            const px = new Uint8Array(4);
            gl.readPixels(12, 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
            assert.ok(px[0] === 0 && px[1] === 255 && px[2] >= 60 && px[2] <= 68,
                `clear colour through the IOSurface FBO: got [${px.join(', ')}]`);
            // a second target coexists — the swapchain shape
            const back = ctx.createTarget(24, 16);
            assert.notStrictEqual(back.iosurfaceId, target.iosurfaceId);
            back.destroy();
            ctx.bindTarget(null);
        } finally {
            target.destroy();
        }
        return `IOSurfaceID 0x${sid.toString(16)}`;
    } finally {
        ctx.destroy();
    }
});

// Unlike everything else in the apple namespace this needs no XQuartz and no
// WindowServer handshake — only the system frameworks — so it is gated on
// the platform alone. Null is a legal answer (a headless session has no rate
// to report), a number outside any plausible panel's range is not.
report('apple.refreshRate answers in Hz or null', () => {
    if (caps.platform !== 'darwin')
        skip('needs macOS');
    const hz = dri.apple.refreshRate();
    if (hz === null)
        return 'null (no display would state a rate — headless session?)';
    assert.strictEqual(typeof hz, 'number');
    assert.ok(hz >= 24 && hz <= 500, `a plausible display rate, got ${hz}`);
    return `${hz} Hz`;
});

report('apple path degrades cleanly off macOS', () => {
    if (caps.platform === 'darwin')
        skip('this host is macOS');
    assert.throws(() => dri.apple.clientId(), /macOS|XQuartz/, 'clientId explains itself');
    assert.throws(() => dri.apple.refreshRate(), /macOS|XQuartz/, 'refreshRate explains itself');
    assert.throws(() => new dri.apple.Context(), /macOS|XQuartz/, 'Context explains itself');
    return `${caps.platform}: appledri reported unavailable`;
});

report('udmabuf create/write/sync', () => {
    if (caps.udmabuf !== true)
        skip(typeof caps.udmabuf === 'string' ? caps.udmabuf : '/dev/udmabuf not accessible');
    const ud = dri.createUdmabuf(4096);
    const px = new Uint32Array(ud.buffer);
    ud.sync(dri.DMABUF_SYNC.START | dri.DMABUF_SYNC.WRITE);
    px[0] = 0x11223344;
    px[px.length - 1] = 0x55667788;
    ud.sync(dri.DMABUF_SYNC.END | dri.DMABUF_SYNC.WRITE);
    assert.strictEqual(px[0], 0x11223344);
    assert.ok(fs.fstatSync(ud.fd).size >= 4096, 'dma-buf reports its size');
    ud.close();
});

// A Gpu that fails to construct has already opened the render node by the
// time the native side refuses, and there is no object left to destroy() —
// so the constructor has to give the fd back itself. Counting /proc/self/fd
// across a loop of expected throws is the only way to see that: one leaked
// fd per failure is invisible until a long-lived process runs out.
report('Gpu: a refused construction leaks no fd', () => {
    const fdDir = '/proc/self/fd';
    if (!fs.existsSync(fdDir))
        skip('no /proc/self/fd on this platform');
    const nodes = dri.listRenderNodes();
    if (nodes.length === 0)
        skip('no /dev/dri/renderD* — nothing is opened to leak');
    const openFds = () => fs.readdirSync(fdDir).length;
    // Every shape of refusal, since they leave the constructor from
    // different depths: a glVersion and a bit count are checked before any
    // device work, while a 99-bit depth buffer gets through the dlopens,
    // the fd dup, gbm and eglInitialize before there turns out to be no
    // config for it. One of each up front, so nothing one-time (those
    // dlopens, a driver's own caches) lands inside the measured loops.
    const refusals = [
        [{ glVersion: 4 }, /must be 2, 3, or 0/],
        [{ depthSize: -1 }, /not negative/],
        [{ stencilSize: -1 }, /not negative/]
    ];
    const noConfig = { depthSize: 99 };
    for (const [opts, why] of refusals)
        assert.throws(() => new dri.Gpu(opts), why);
    try { new dri.Gpu(noConfig).destroy(); } catch { /* the expected case */ }

    const before = openFds();
    for (let i = 0; i < 32; i++) {
        const [opts, why] = refusals[i % refusals.length];
        assert.throws(() => new dri.Gpu(opts), why);
    }
    const after = openFds();
    assert.strictEqual(after, before, `32 refused constructions: ${before} -> ${after} open fds`);

    // And the deeper one on its own: when the failure comes from inside
    // EGL setup the native side unwinds its own dup, and the fd opened
    // here is still ours to close.
    const deep = openFds();
    let refused = 0;
    for (let i = 0; i < 8; i++) {
        try { new dri.Gpu(noConfig).destroy(); } catch { refused++; }
    }
    if (refused === 8)
        assert.strictEqual(openFds(), deep, 'a failure inside EGL setup returns the fd too');

    // The other half of the contract: a caller-supplied fd is the caller's,
    // and a failure must not close it out from under them.
    const fd = fs.openSync(nodes[0], 'r+');
    try {
        assert.throws(() => new dri.Gpu({ fd, glVersion: 4 }), /must be 2, 3, or 0/);
        fs.fstatSync(fd); // EBADF if the constructor closed it
    } finally {
        fs.closeSync(fd);
    }

    // And the success path still balances, which is what makes the counts
    // above meaningful rather than accidentally constant. The first one is
    // the probe: where there is no usable device, the refusals are still
    // the whole point of this test.
    let usable = null;
    try {
        usable = new dri.Gpu({});
    } catch { /* no context to be had here */ }
    if (usable) {
        usable.destroy();
        const live = openFds();
        for (let i = 0; i < 4; i++)
            new dri.Gpu({}).destroy();
        assert.strictEqual(openFds(), live, 'construct + destroy balances');
    }
    return `${refused === 8 ? '40' : '32'} refusals` +
        (usable ? ' and 4 round trips, fd count flat' : ', fd count flat (no device for the success path)');
});

report('GPU render + readback + dma-buf export', () => {
    for (const [name, cap] of [['gbm', caps.gbm], ['egl', caps.egl], ['gles', caps.gles]])
        if (cap !== true)
            skip(`${name}: ${cap}`);
    if (dri.listRenderNodes().length === 0)
        skip('no /dev/dri/renderD*');
    let gpu;
    try {
        gpu = new dri.Gpu({});
    } catch (e) {
        skip(`render node unusable: ${e.message}`);
    }
    const surf = makeSurface(gpu, 64, 64);
    gpu.makeCurrent(surf);
    const gl = gpu.gl;
    gl.viewport(0, 0, 64, 64);
    gl.clearColor(0.2, 0.4, 0.6, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const px = new Uint8Array(4);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    assert.deepStrictEqual(Array.from(px), [51, 102, 153, 255]);
    const renderer = gl.getString(gl.RENDERER);
    const out = surf.swap();
    assert.strictEqual(out.isNew, true);
    assert.ok(out.fd >= 0, 'exports a dma-buf fd');
    assert.ok(out.stride >= 64 * 4, 'stride covers the row');
    assert.strictEqual(typeof out.modifier, 'bigint');
    fs.closeSync(out.fd); // normally consumed by the X send
    surf.release(out.key);
    surf.destroy();
    gpu.destroy();
    return renderer;
});

// A resize rebuilds the swapchain under a surface that keeps its identity,
// and `generation` is what makes that safe to observe from outside: `key` is
// a GEM handle, which the kernel is free to hand to a buffer of the new size
// once the old one is freed, so a release or a cache lookup that names a key
// alone can land on the wrong buffer. Nothing here can force that collision
// to happen — it is the namespace that is under test, not the driver's
// handle allocator.
report('GPU surface resize: same identity, new buffers, new generation', () => {
    const { gpu, surf, gl } = glSurface(64);
    assert.strictEqual(surf.generation, 0);

    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const first = surf.swap();
    assert.strictEqual(first.generation, 0);
    assert.strictEqual(first.width, 64);
    if (first.isNew) fs.closeSync(first.fd);

    // the size it already has: no teardown, no generation, and the buffer
    // locked across it is still the surface's to give back
    surf.resize(64, 64);
    assert.strictEqual(surf.generation, 0, 'resize to the same size is a no-op');
    assert.strictEqual(surf.release(first), true);

    // a buffer deliberately left locked across the real resize
    gl.clear(gl.COLOR_BUFFER_BIT);
    const stale = surf.swap();
    assert.ok(stale, 'a swap with nothing locked has a buffer to give');
    if (stale.isNew) fs.closeSync(stale.fd);

    surf.resize(128, 96);
    assert.strictEqual(surf.generation, 1, 'a real resize moves the generation');
    assert.deepStrictEqual([surf.width, surf.height], [128, 96]);

    // the context came back current on the new swapchain by itself: GL still
    // draws, and the far corner of the new size is inside the framebuffer
    gl.viewport(0, 0, 128, 96);
    gl.clearColor(0.2, 0.4, 0.6, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const px = new Uint8Array(4);
    gl.readPixels(127, 95, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    assert.deepStrictEqual(Array.from(px), [51, 102, 153, 255],
        'the corner only the resized surface has');

    const out = surf.swap();
    assert.strictEqual(out.generation, 1);
    assert.strictEqual(out.isNew, true, 'every buffer of a new swapchain is new');
    assert.deepStrictEqual([out.width, out.height], [128, 96]);
    assert.ok(out.stride >= 128 * 4, 'stride covers the wider row');
    fs.closeSync(out.fd);

    // the trap this closes: by key alone, a late release of `stale` could
    // free `out` instead
    assert.strictEqual(surf.release(stale), false,
        'a release from the previous generation is ignored');
    assert.strictEqual(surf.release(out), true);

    assert.throws(() => surf.resize(0, 10), /not a size/, 'a zero dimension is refused');
    assert.throws(() => surf.release({ key: out.key }), TypeError,
        'an object release says which generation or nothing');

    surf.destroy();
    assert.throws(() => surf.resize(32, 32), /destroyed/);
    assert.throws(() => surf.swap(), /destroyed/);
    gpu.destroy();
    return `64x64 -> ${out.width}x${out.height}, generation ${surf.generation}`;
});

// A caller that replaces a surface with a new one — ntk's swap chain makes
// one per size — destroys the old one, which is usually the current one.
// EGL defers deleting a current EGL surface, but the gbm surface under it
// went at once, and on NVIDIA's driver every swap after that failed with
// EGL_BAD_SURFACE, on whichever surface was made current next. So a current
// surface is unbound before it goes, and nothing is current afterwards.
report('destroying the current surface leaves the next one drawable', () => {
    const { gpu, surf, gl } = glSurface(32);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const first = surf.swap();
    if (first.isNew) fs.closeSync(first.fd);
    surf.release(first);

    surf.destroy(); // current when it goes
    assert.throws(() => gl.clear(gl.COLOR_BUFFER_BIT), /no current GL context/,
        'the destroyed surface is not current any more, and nothing else is');

    const next = makeSurface(gpu, 48, 40);
    gpu.makeCurrent(next);
    gl.viewport(0, 0, 48, 40);
    gl.clearColor(0.2, 0.4, 0.6, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const out = next.swap(); // threw EGL_BAD_SURFACE (0x300d) on NVIDIA
    assert.ok(out, 'the new surface swaps');
    assert.deepStrictEqual([out.width, out.height], [48, 40]);
    const px = new Uint8Array(4);
    gl.readPixels(47, 39, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    assert.deepStrictEqual(Array.from(px), [51, 102, 153, 255]);
    if (out.isNew) fs.closeSync(out.fd);
    next.release(out);
    next.destroy();
    gpu.destroy();
});

// Every argument check happens in JavaScript, before the addon is asked for
// anything — so this is the one part of the import path that can be tested on
// a machine with no GPU (and it proves a bad call touches no descriptor).
report('importDmabuf argument checking', () => {
    const base = {
        width: 4, height: 4, fourcc: dri.FORMAT.XRGB8888,
        planes: [{ fd: 0, stride: 16, offset: 0 }]
    };
    assert.throws(() => dri.gl.importDmabuf({ ...base, planes: [] }), /planes/);
    assert.throws(() => dri.gl.importDmabuf({ ...base, planes: undefined }), /planes/);
    assert.throws(() => dri.gl.importDmabuf({ ...base, planes: [{ stride: 16 }] }), /plane 0/);
    assert.throws(() => dri.gl.importDmabuf({ ...base, fourcc: undefined }), /fourcc/);
    assert.throws(() => dri.gl.importDmabuf({ ...base, height: 0 }), /width and height/);
    assert.throws(() => dri.gl.importDmabuf({ ...base, modifier: 0 }), /BigInt/);
    fs.fstatSync(0); // nothing above got as far as consuming a descriptor
});

// The other direction of the dma-buf story: a descriptor this process did
// allocate, read back through the borrowed-fd path a foreign one would take.
report('mapDmabuf reads a dma-buf through a borrowed descriptor', () => {
    if (caps.udmabuf !== true)
        skip(typeof caps.udmabuf === 'string' ? caps.udmabuf : '/dev/udmabuf not accessible');
    const ud = dri.createUdmabuf(4096);
    try {
        ud.sync(dri.DMABUF_SYNC.START | dri.DMABUF_SYNC.WRITE);
        new Uint32Array(ud.buffer)[0] = 0xdeadbeef;
        ud.sync(dri.DMABUF_SYNC.END | dri.DMABUF_SYNC.WRITE);

        const m = dri.mapDmabuf(ud.fd); // size taken from the descriptor
        assert.ok(m.size >= 4096, `mapped ${m.size} bytes`);
        assert.strictEqual(m.writable, true, 'a udmabuf descriptor is read-write');
        m.sync(dri.DMABUF_SYNC.START | dri.DMABUF_SYNC.READ);
        assert.strictEqual(new Uint32Array(m.buffer)[0], 0xdeadbeef,
            'the mapping sees the same memory');
        m.sync(dri.DMABUF_SYNC.END | dri.DMABUF_SYNC.READ);

        const view = new Uint8Array(m.buffer);
        m.close();
        assert.strictEqual(view.byteLength, 0, 'close() detaches views over the mapping');
        m.close(); // idempotent
        fs.fstatSync(ud.fd); // borrowed, not consumed
        return `${m.size} bytes`;
    } finally {
        ud.close();
    }
});

// A dma-buf descriptor carries an access mode like any other fd, and the one
// a GPU exports is commonly read-only: DRM_RDWR is opt-in and gbm_bo_get_fd
// does not pass it. Mapping has to cope rather than fail, and has to say
// which kind of mapping came back — writing through a read-only one faults,
// and a segfault is no way to learn that.
report('mapDmabuf copes with a read-only descriptor', () => {
    const { gpu, surf, gl } = glSurface(32, {});
    try {
        gl.clear(gl.COLOR_BUFFER_BIT);
        const out = surf.swap();
        assert.ok(out && out.isNew, 'a descriptor to map');
        // ground truth for what the kernel will allow, straight from the fd
        const flags = /flags:\s*(\d+)/.exec(
            fs.readFileSync(`/proc/self/fdinfo/${out.fd}`, 'utf8'))[1];
        const readOnly = (parseInt(flags, 8) & 3) === 0; // O_RDONLY is 0

        let m;
        try {
            m = dri.mapDmabuf(out.fd);
        } catch (e) {
            // Not every exporter implements mmap at all — a tiled buffer
            // does not, and that is a different answer from "read-only".
            surf.release(out.key);
            fs.closeSync(out.fd);
            skip(`this buffer does not map: ${e.message}`);
        }
        assert.strictEqual(m.writable, !readOnly,
            `writable reports the descriptor's own access mode (flags 0${flags})`);
        // reading is what a read-only mapping is for, and must not fault
        const bytes = new Uint8Array(m.buffer);
        assert.strictEqual(bytes.length, m.size);
        let sum = 0;
        for (let i = 0; i < Math.min(bytes.length, 4096); i++)
            sum += bytes[i];
        assert.ok(sum >= 0, 'the mapping reads without faulting');
        m.close();
        surf.release(out.key);
        fs.closeSync(out.fd);
        return readOnly ? 'exported read-only, mapped for reading'
                        : 'exported read-write';
    } finally {
        surf.destroy();
        gpu.destroy();
    }
});

// A texture name is meaningful only inside the context that issued it, so an
// imported image may only be destroyed while that context is current —
// otherwise glDeleteTextures would delete whatever the *current* context
// happens to be calling by that number. Two contexts hand out the same low
// names, so this is not a remote possibility.
report('an imported image is destroyed only by its own context', () => {
    const b = glSurface(32, {});
    let a = null;
    try {
        if (!b.gpu.features.dmabufImport)
            skip('driver has no EGL_EXT_image_dma_buf_import');
        b.gl.clear(b.gl.COLOR_BUFFER_BIT);
        const out = b.surf.swap();
        const image = b.gl.importDmabuf({
            width: 32, height: 32, fourcc: b.gpu.format,
            modifier: b.gpu.features.dmabufImportModifiers ? out.modifier : undefined,
            planes: [{ fd: out.fd, stride: out.stride, offset: out.offset }]
        });

        try {
            a = glSurface(32, {});
        } catch (e) {
            image.destroy();
            b.surf.release(out.key);
            skip(`no second context to collide with: ${e.message}`);
        }
        // a fresh context issues names from 1 again, so this is the same
        // number the image above holds in the other one
        const texA = a.gl.createTexture();
        a.gl.bindTexture(a.gl.TEXTURE_2D, texA);
        a.gl.texImage2D(a.gl.TEXTURE_2D, 0, a.gl.RGBA, 8, 8, 0,
            a.gl.RGBA, a.gl.UNSIGNED_BYTE, null);
        assert.strictEqual(a.gl.isTexture(texA), true);

        assert.throws(() => image.destroy(), /not current/,
            'destroying B\'s image while A is current is refused');
        assert.strictEqual(a.gl.isTexture(texA), true,
            "A's texture survived B's image being destroyed");

        // and with the right context current it works, twice over
        b.gpu.makeCurrent(b.surf);
        image.destroy();
        image.destroy();
        a.gpu.makeCurrent(a.surf);
        assert.strictEqual(a.gl.isTexture(texA), true, "A's texture is still A's");
        a.gl.deleteTexture(texA);

        b.gpu.makeCurrent(b.surf);
        b.surf.release(out.key);
        return `texture name ${texA} in both contexts, deleted only in its own`;
    } finally {
        if (a) { a.surf.destroy(); a.gpu.destroy(); }
        b.surf.destroy();
        b.gpu.destroy();
    }
});

// Destroying the Gpu takes its imported images with it — eglTerminate frees
// every image on the display and the context takes its texture names — so a
// destroy() that arrives afterwards has nothing left to do and must not go
// looking for it on a terminated display.
report('imported images outlive nothing: the Gpu takes them', () => {
    const { gpu, surf, gl } = glSurface(32, {});
    let image = null;
    try {
        if (!gpu.features.dmabufImport)
            skip('driver has no EGL_EXT_image_dma_buf_import');
        gl.clear(gl.COLOR_BUFFER_BIT);
        const out = surf.swap();
        image = gl.importDmabuf({
            width: 32, height: 32, fourcc: gpu.format,
            modifier: gpu.features.dmabufImportModifiers ? out.modifier : undefined,
            planes: [{ fd: out.fd, stride: out.stride, offset: out.offset }]
        });
        surf.release(out.key);
    } finally {
        surf.destroy();
        gpu.destroy();
    }
    image.destroy(); // a no-op, not a call into a destroyed context
    image.destroy();
    return 'destroy() after gpu.destroy() is a no-op';
});

// The round trip, which is the whole point: render a frame, export it as a
// dma-buf (what DRI3 PixmapFromBuffer would be handed), then import that same
// descriptor back as a texture and sample it. If the pixels survive the trip
// the import is real — no copy happened anywhere along it.
report('dma-buf import: export a frame, import it back and sample it', () => {
    const W = 64;
    const { gpu, surf, gl } = glSurface(W, {});
    try {
        if (!gpu.features.dmabufImport)
            skip('driver has no EGL_EXT_image_dma_buf_import');

        gl.clearColor(0.2, 0.4, 0.6, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        const out = surf.swap();
        assert.ok(out && out.isNew, 'the first swap of a surface exports a descriptor');

        // A modifier is only legal to pass where the second extension is
        // there to understand it; INVALID means "implicit" either way.
        const withModifier = gpu.features.dmabufImportModifiers &&
            out.modifier !== dri.MODIFIER.INVALID;
        const image = gl.importDmabuf({
            width: W,
            height: W,
            fourcc: gpu.format,
            modifier: withModifier ? out.modifier : undefined,
            planes: [{ fd: out.fd, stride: out.stride, offset: out.offset }]
        });
        try {
            assert.strictEqual(image.target, gl.TEXTURE_2D,
                'one RGB plane imports onto TEXTURE_2D');
            assert.ok(image.texture > 0, 'a texture name came back');
            assert.throws(() => fs.fstatSync(out.fd), /EBADF/,
                'the descriptor was consumed by the import');

            // Sample it into an FBO — the surface's own back buffer belongs
            // to the swapchain now, and this keeps the check independent of it.
            const dest = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, dest);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, W, W, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            const fbo = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0,
                gl.TEXTURE_2D, dest, 0);
            assert.strictEqual(gl.checkFramebufferStatus(gl.FRAMEBUFFER),
                gl.FRAMEBUFFER_COMPLETE);

            const prog = buildProgram(gl,
                'attribute vec2 position;\nvarying vec2 vUv;\n' +
                'void main() { vUv = position * 0.5 + 0.5;' +
                ' gl_Position = vec4(position, 0.0, 1.0); }',
                'precision mediump float;\nuniform sampler2D uMap;\nvarying vec2 vUv;\n' +
                'void main() { gl_FragColor = texture2D(uMap, vUv); }');
            const quad = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, quad);
            gl.bufferData(gl.ARRAY_BUFFER,
                new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
            gl.useProgram(prog);
            const loc = gl.getAttribLocation(prog, 'position');
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(image.target, image.texture);
            gl.uniform1i(gl.getUniformLocation(prog, 'uMap'), 0);
            gl.viewport(0, 0, W, W);
            gl.clearColor(0, 0, 0, 1);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
            assert.strictEqual(gl.getError(), gl.NO_ERROR, 'sampling the imported texture');

            const px = new Uint8Array(4);
            gl.readPixels(W >> 1, W >> 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
            assert.ok(Math.abs(px[0] - 51) <= 2 && Math.abs(px[1] - 102) <= 2 &&
                Math.abs(px[2] - 153) <= 2,
                `the exported frame came back through the import: [${px.join(', ')}]`);

            gl.bindFramebuffer(gl.FRAMEBUFFER, 0);
            gl.deleteFramebuffer(fbo);
            gl.deleteTexture(dest);
        } finally {
            image.destroy();
            image.destroy(); // idempotent
        }
        surf.release(out.key);
        return `${gpu.format.toString(16)}${withModifier ? ' with modifier' : ' implicit modifier'}`;
    } finally {
        surf.destroy();
        gpu.destroy();
    }
});

// Everything the ES 2.0 binding covers beyond "clear it and read it back":
// textures, blending, render-to-texture and the uniform setters. Pixels are
// the oracle throughout — a wrapper that passes its arguments in the wrong
// order still compiles and still runs, and only the result says otherwise.
report('GL ES 2.0 surface: textures, blending, FBO, uniforms', () => {
    const W = 64;
    const { gpu, surf, gl } = glSurface(W, { format: dri.FORMAT.ARGB8888, depthSize: 24 });

    const glOk = what => {
        const e = gl.getError();
        assert.strictEqual(e, gl.NO_ERROR, `${what}: GL error 0x${e.toString(16)}`);
    };
    const build = (vsSrc, fsSrc) => buildProgram(gl, vsSrc, fsSrc);
    const pixels = new Uint8Array(W * W * 4);
    const read = () => gl.readPixels(0, 0, W, W, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    const at = (x, y) => {
        const o = (y * W + x) * 4;
        return [pixels[o], pixels[o + 1], pixels[o + 2], pixels[o + 3]];
    };
    const near = (got, want, tol) => got.every((c, i) => Math.abs(c - want[i]) <= (tol || 4));

    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const bindQuad = p => {
        const loc = gl.getAttribLocation(p, 'position');
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
        return loc;
    };

    // getParameter answers in the type the parameter actually has
    assert.deepStrictEqual(gl.getParameter(gl.VIEWPORT), [0, 0, W, W], 'VIEWPORT is four ints');
    assert.strictEqual(typeof gl.getParameter(gl.DEPTH_TEST), 'boolean');
    assert.strictEqual(typeof gl.getParameter(gl.LINE_WIDTH), 'number');
    assert.deepStrictEqual(gl.getParameter(gl.COLOR_WRITEMASK), [true, true, true, true]);
    glOk('getParameter');

    // a 2x2 texture sampled with NEAREST, so each texel owns a quadrant.
    // readPixels is bottom-up, so row 0 of the upload is the bottom row here.
    const texVs = 'attribute vec2 position;\nvarying vec2 vUv;\n' +
        'void main() { vUv = position * 0.5 + 0.5; gl_Position = vec4(position, 0.0, 1.0); }';
    const texFs = 'precision mediump float;\nuniform sampler2D uMap;\nvarying vec2 vUv;\n' +
        'void main() { gl_FragColor = texture2D(uMap, vUv); }';
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE,
        new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    glOk('texImage2D');
    const texProgram = build(texVs, texFs);
    gl.useProgram(texProgram);
    bindQuad(texProgram);
    gl.uniform1i(gl.getUniformLocation(texProgram, 'uMap'), 0);
    gl.disable(gl.BLEND);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    read();
    assert.ok(near(at(10, 10), [255, 0, 0, 255]), `texel 0,0: ${at(10, 10)}`);
    assert.ok(near(at(54, 10), [0, 255, 0, 255]), `texel 1,0: ${at(54, 10)}`);
    assert.ok(near(at(10, 54), [0, 0, 255, 255]), `texel 0,1: ${at(10, 54)}`);
    assert.ok(near(at(54, 54), [255, 255, 255, 255]), `texel 1,1: ${at(54, 54)}`);

    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE,
        new Uint8Array([255, 255, 0, 255]));
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    read();
    assert.ok(near(at(10, 10), [255, 255, 0, 255]), `after texSubImage2D: ${at(10, 10)}`);
    glOk('texSubImage2D');

    const flat = build(
        'attribute vec2 position;\nvoid main() { gl_Position = vec4(position, 0.0, 1.0); }',
        'precision mediump float;\nuniform vec4 uColor;\nvoid main() { gl_FragColor = uColor; }');
    gl.useProgram(flat);
    const flatPos = bindQuad(flat);
    const uColor = gl.getUniformLocation(flat, 'uColor');

    // half-opaque white over black. Alpha blends by the same factors, so it
    // lands at 0.5*0.5 + 0.5*1 = 0.75 while the colour channels land at 0.5.
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform4fv(uColor, new Float32Array([1, 1, 1, 0.5]));
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    read();
    assert.ok(near(at(32, 32), [128, 128, 128, 191], 6), `blended: ${at(32, 32)}`);
    gl.blendFuncSeparate(gl.ONE, gl.ZERO, gl.ONE, gl.ZERO);
    gl.blendColor(0.25, 0.25, 0.25, 1);
    gl.blendEquationSeparate(gl.FUNC_ADD, gl.FUNC_ADD);
    gl.disable(gl.BLEND);
    glOk('blending');

    // scissor confines where a draw lands; colorMask confines which channels move
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, 0, 32, 32);
    gl.uniform4fv(uColor, new Float32Array([0, 1, 0, 1]));
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disable(gl.SCISSOR_TEST);
    read();
    assert.ok(near(at(10, 10), [0, 255, 0, 255]), `inside the scissor: ${at(10, 10)}`);
    assert.ok(near(at(50, 50), [0, 0, 0, 255]), `outside it: ${at(50, 50)}`);
    assert.deepStrictEqual(gl.getParameter(gl.SCISSOR_BOX), [0, 0, 32, 32]);
    gl.colorMask(true, false, false, true);
    gl.uniform4fv(uColor, new Float32Array([1, 1, 1, 1]));
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.colorMask(true, true, true, true);
    read();
    assert.strictEqual(at(50, 50)[0], 255, 'red was written');
    assert.strictEqual(at(50, 50)[1], 0, 'green was masked off');
    glOk('scissor and colorMask');

    gl.depthMask(false);
    assert.strictEqual(gl.getParameter(gl.DEPTH_WRITEMASK), false);
    gl.depthMask(true);
    gl.depthRange(0, 1);
    gl.polygonOffset(1, 1);
    glOk('depth state');

    // render into a texture through an FBO, then sample that texture back
    const target = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, target);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 32, 32, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const rb = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, 32, 32);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb);
    assert.strictEqual(gl.checkFramebufferStatus(gl.FRAMEBUFFER), gl.FRAMEBUFFER_COMPLETE,
        'the framebuffer is complete');
    gl.viewport(0, 0, 32, 32);
    gl.useProgram(flat);
    gl.uniform4fv(uColor, new Float32Array([1, 0, 1, 1]));
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    const off = new Uint8Array(32 * 32 * 4);
    gl.readPixels(0, 0, 32, 32, gl.RGBA, gl.UNSIGNED_BYTE, off);
    assert.ok(near([off[0], off[1], off[2], off[3]], [255, 0, 255, 255]), 'drew into the texture');
    gl.bindFramebuffer(gl.FRAMEBUFFER, 0);
    gl.viewport(0, 0, W, W);
    gl.useProgram(texProgram);
    bindQuad(texProgram);
    gl.bindTexture(gl.TEXTURE_2D, target);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    read();
    assert.ok(near(at(32, 32), [255, 0, 255, 255]), `sampled the render target: ${at(32, 32)}`);
    gl.deleteFramebuffer(fbo);
    gl.deleteRenderbuffer(rb);
    gl.deleteTexture(target);
    glOk('render to texture');

    // each uniform setter contributes one term, and six of them make full red
    const sum = build(
        'attribute vec2 position;\nvoid main() { gl_Position = vec4(position, 0.0, 1.0); }',
        'precision mediump float;\n' +
        'uniform vec2 uV2;\nuniform vec3 uV3[2];\nuniform mat3 uM3;\nuniform mat2 uM2;\n' +
        'uniform ivec2 uI2;\nuniform float uF[2];\n' +
        'void main() {\n' +
        '  float s = uV2.x + uV3[1].y + uM3[2][2] + uM2[1][1] + float(uI2.y) + uF[1];\n' +
        '  gl_FragColor = vec4(s / 6.0, 0.0, 0.0, 1.0);\n}');
    gl.useProgram(sum);
    bindQuad(sum);
    gl.uniform2f(gl.getUniformLocation(sum, 'uV2'), 1, 0);
    gl.uniform3fv(gl.getUniformLocation(sum, 'uV3[0]'), new Float32Array([0, 0, 0, 0, 1, 0]));
    gl.uniformMatrix3fv(gl.getUniformLocation(sum, 'uM3'), false,
        new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]));
    gl.uniformMatrix2fv(gl.getUniformLocation(sum, 'uM2'), false, new Float32Array([1, 0, 0, 1]));
    gl.uniform2i(gl.getUniformLocation(sum, 'uI2'), 0, 1);
    gl.uniform1fv(gl.getUniformLocation(sum, 'uF[0]'), new Float32Array([0, 1]));
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    read();
    assert.ok(near(at(32, 32), [255, 0, 0, 255], 3), `uniform sum: ${at(32, 32)}`);
    glOk('uniform setters');

    // a disabled attribute array takes the constant value instead, and
    // bufferSubData rewrites geometry without reallocating
    gl.useProgram(flat);
    gl.disableVertexAttribArray(flatPos);
    gl.vertexAttrib4f(flatPos, 0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform4fv(uColor, new Float32Array([0, 0, 1, 1]));
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    read();
    assert.ok(near(at(32, 32), [0, 0, 0, 255]), `a degenerate quad drew nothing: ${at(32, 32)}`);
    gl.enableVertexAttribArray(flatPos);
    gl.vertexAttribPointer(flatPos, 2, gl.FLOAT, false, 0, 0);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0,
        new Float32Array([-0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, 0.5]));
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    read();
    assert.ok(near(at(32, 32), [0, 0, 255, 255]), `inside the smaller quad: ${at(32, 32)}`);
    assert.ok(near(at(2, 2), [0, 0, 0, 255]), `outside it: ${at(2, 2)}`);
    glOk('attributes and bufferSubData');

    gl.enable(gl.STENCIL_TEST);
    gl.clearStencil(0);
    gl.stencilMask(0xff);
    gl.stencilFunc(gl.ALWAYS, 1, 0xff);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
    gl.disable(gl.STENCIL_TEST);
    glOk('stencil state');

    // a wrong argument is a thrown Error naming what was wanted, not a
    // segfault somewhere inside the driver
    assert.throws(() => gl.uniformMatrix3fv(0, false, new Float32Array([1, 2])), /9\*n floats/);
    assert.throws(() => gl.uniform3fv(0, new Float32Array([1, 2])), /3\*n floats/);
    assert.throws(() => gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA,
        gl.UNSIGNED_BYTE, 'nope'), /TypedArray or null/);
    assert.throws(() => gl.bufferSubData(gl.ARRAY_BUFFER, 0, {}), /TypedArray/);

    const maxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    surf.destroy();
    gpu.destroy();
    return `max texture ${maxTexture}px`;
});

// Introspection asks GL to describe things this test already knows: a value
// just written through a uniform setter, a size just handed to bufferData, a
// pointer just described to vertexAttribPointer. An answer that disagrees is
// the wrapper marshalling something wrong.
report('GL introspection and compressed textures', () => {
    const W = 64;
    const { gpu, surf, gl } = glSurface(W, { format: dri.FORMAT.ARGB8888, depthSize: 24 });
    const glOk = what => {
        const e = gl.getError();
        assert.strictEqual(e, gl.NO_ERROR, `${what}: GL error 0x${e.toString(16)}`);
    };

    // one of every uniform shape getUniform has to know how to read back,
    // all of them referenced so the linker keeps them
    const vsSrc = 'attribute vec2 position;\nattribute vec3 aTint;\nvarying vec3 vTint;\n' +
        'void main() { vTint = aTint; gl_Position = vec4(position, 0.0, 1.0); }';
    const fsSrc = 'precision mediump float;\n' +
        'uniform vec4 uColor;\nuniform float uScale;\nuniform bool uOn;\n' +
        'uniform int uMode;\nuniform mat2 uM2;\nuniform vec2 uArr[3];\n' +
        'varying vec3 vTint;\n' +
        'void main() {\n' +
        '  vec2 m = uM2 * (uArr[0] + uArr[1] + uArr[2]);\n' +
        '  float s = uScale + float(uMode) + m.x + m.y + (uOn ? 1.0 : 0.0);\n' +
        '  gl_FragColor = vec4(uColor.rgb * vTint * s, uColor.a);\n}';
    const p = buildProgram(gl, vsSrc, fsSrc);
    gl.useProgram(p);

    // enumerate what the program declares
    const uniforms = {};
    const nUniforms = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < nUniforms; i++) {
        const info = gl.getActiveUniform(p, i);
        uniforms[info.name] = info;
    }
    assert.ok(uniforms.uColor, `uColor is active: ${Object.keys(uniforms)}`);
    assert.strictEqual(uniforms.uColor.type, gl.FLOAT_VEC4);
    assert.strictEqual(uniforms.uColor.size, 1);
    assert.strictEqual(uniforms.uM2.type, gl.FLOAT_MAT2);
    assert.strictEqual(uniforms.uOn.type, gl.BOOL);
    assert.strictEqual(uniforms.uMode.type, gl.INT);
    // an array is reported once, under its zeroth element, with its length
    assert.ok(uniforms['uArr[0]'], `the array is named uArr[0]: ${Object.keys(uniforms)}`);
    assert.strictEqual(uniforms['uArr[0]'].size, 3);
    assert.strictEqual(gl.getActiveUniform(p, nUniforms), null, 'out of range is null');
    glOk('getActiveUniform');

    const attribs = {};
    const nAttribs = gl.getProgramParameter(p, gl.ACTIVE_ATTRIBUTES);
    for (let i = 0; i < nAttribs; i++) {
        const info = gl.getActiveAttrib(p, i);
        attribs[info.name] = info;
    }
    assert.strictEqual(attribs.position.type, gl.FLOAT_VEC2);
    assert.strictEqual(attribs.aTint.type, gl.FLOAT_VEC3);
    assert.strictEqual(gl.getActiveAttrib(p, nAttribs), null);
    glOk('getActiveAttrib');

    // set through the setters, read back through getUniform, in the type the
    // uniform was declared with
    const loc = name => gl.getUniformLocation(p, name);
    gl.uniform4f(loc('uColor'), 0.25, 0.5, 0.75, 1);
    gl.uniform1f(loc('uScale'), 2.5);
    gl.uniform1i(loc('uOn'), 1);
    gl.uniform1i(loc('uMode'), 3);
    gl.uniformMatrix2fv(loc('uM2'), false, new Float32Array([1, 2, 3, 4]));
    gl.uniform2fv(loc('uArr[0]'), new Float32Array([1, 2, 3, 4, 5, 6]));
    assert.deepStrictEqual(Array.from(gl.getUniform(p, loc('uColor'))), [0.25, 0.5, 0.75, 1]);
    assert.strictEqual(gl.getUniform(p, loc('uScale')), 2.5);
    assert.strictEqual(gl.getUniform(p, loc('uOn')), true, 'a bool comes back as a boolean');
    assert.strictEqual(gl.getUniform(p, loc('uMode')), 3);
    assert.deepStrictEqual(Array.from(gl.getUniform(p, loc('uM2'))), [1, 2, 3, 4]);
    assert.deepStrictEqual(Array.from(gl.getUniform(p, loc('uArr[1]'))), [3, 4],
        'each array element reads back on its own location');
    assert.strictEqual(gl.getUniform(p, -1), null, 'a location of -1 has no value');
    glOk('getUniform');

    // the shaders behind the program, and the source GL kept for them
    const shaders = gl.getAttachedShaders(p);
    assert.strictEqual(shaders.length, 2, `two shaders attached: ${shaders}`);
    const sources = shaders.map(s => gl.getShaderSource(s));
    assert.ok(sources.includes(vsSrc), 'the vertex source round-trips');
    assert.ok(sources.includes(fsSrc), 'the fragment source round-trips');
    assert.ok(shaders.every(s => gl.isShader(s)));
    const precision = gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.MEDIUM_FLOAT);
    assert.ok(precision.rangeMin > 0 && precision.rangeMax > 0 && precision.precision > 0,
        `mediump float has a range: ${JSON.stringify(precision)}`);
    gl.validateProgram(p);
    assert.ok(gl.getProgramParameter(p, gl.VALIDATE_STATUS), 'the program validates');
    glOk('shader introspection');

    // is*: live names are live, and a number nobody handed out is not
    assert.strictEqual(gl.isProgram(p), true);
    assert.strictEqual(gl.isProgram(0), false);
    assert.strictEqual(gl.isShader(0xbeef), false);
    gl.enable(gl.DEPTH_TEST);
    assert.strictEqual(gl.isEnabled(gl.DEPTH_TEST), true);
    gl.disable(gl.DEPTH_TEST);
    assert.strictEqual(gl.isEnabled(gl.DEPTH_TEST), false);
    glOk('is*');

    // buffers: what bufferData was told, read back off the binding
    const quad = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);
    assert.strictEqual(gl.isBuffer(buf), true);
    assert.strictEqual(gl.getBufferParameter(gl.ARRAY_BUFFER, gl.BUFFER_SIZE), quad.byteLength);
    assert.strictEqual(gl.getBufferParameter(gl.ARRAY_BUFFER, gl.BUFFER_USAGE), gl.STATIC_DRAW);
    assert.strictEqual(gl.getParameter(gl.ARRAY_BUFFER_BINDING), buf);
    glOk('getBufferParameter');

    // attributes: the pointer description comes back the way it went in
    const pos = gl.getAttribLocation(p, 'position');
    gl.enableVertexAttribArray(pos);
    gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 16, 8);
    assert.strictEqual(gl.getVertexAttrib(pos, gl.VERTEX_ATTRIB_ARRAY_ENABLED), true);
    assert.strictEqual(gl.getVertexAttrib(pos, gl.VERTEX_ATTRIB_ARRAY_SIZE), 2);
    assert.strictEqual(gl.getVertexAttrib(pos, gl.VERTEX_ATTRIB_ARRAY_TYPE), gl.FLOAT);
    assert.strictEqual(gl.getVertexAttrib(pos, gl.VERTEX_ATTRIB_ARRAY_STRIDE), 16);
    assert.strictEqual(gl.getVertexAttrib(pos, gl.VERTEX_ATTRIB_ARRAY_NORMALIZED), false);
    assert.strictEqual(gl.getVertexAttrib(pos, gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING), buf);
    assert.strictEqual(gl.getVertexAttribOffset(pos, gl.VERTEX_ATTRIB_ARRAY_POINTER), 8);
    const generic = gl.getVertexAttrib(pos, gl.CURRENT_VERTEX_ATTRIB);
    assert.strictEqual(generic.length, 4, `the generic value is four floats: ${generic}`);
    gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0);
    glOk('getVertexAttrib');

    // textures and framebuffers describe their own attachments
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 8, 8, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    assert.strictEqual(gl.isTexture(tex), true);
    assert.strictEqual(gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER), gl.NEAREST);
    assert.strictEqual(gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S), gl.CLAMP_TO_EDGE);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    assert.strictEqual(gl.isFramebuffer(fbo), true);
    assert.strictEqual(
        gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0,
            gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME),
        tex, 'the attachment names the texture it was given');
    assert.strictEqual(
        gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0,
            gl.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE),
        gl.TEXTURE);
    const rb = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, 16, 32);
    assert.strictEqual(gl.isRenderbuffer(rb), true);
    assert.strictEqual(gl.getRenderbufferParameter(gl.RENDERBUFFER, gl.RENDERBUFFER_WIDTH), 16);
    assert.strictEqual(gl.getRenderbufferParameter(gl.RENDERBUFFER, gl.RENDERBUFFER_HEIGHT), 32);
    gl.bindFramebuffer(gl.FRAMEBUFFER, 0);
    gl.deleteFramebuffer(fbo);
    gl.deleteRenderbuffer(rb);
    gl.deleteTexture(tex);
    glOk('framebuffer and renderbuffer queries');

    // the driver's format list is as long as it says it is
    const formats = gl.getParameter(gl.COMPRESSED_TEXTURE_FORMATS);
    assert.ok(Array.isArray(formats), 'COMPRESSED_TEXTURE_FORMATS is an array');
    assert.strictEqual(formats.length, gl.getParameter(gl.NUM_COMPRESSED_TEXTURE_FORMATS));
    const exts = gl.getSupportedExtensions();
    assert.ok(exts.length > 0 && exts.every(e => !/\s/.test(e)), 'the extension list splits');
    glOk('extension and format queries');

    assert.throws(() => gl.compressedTexImage2D(gl.TEXTURE_2D, 0, 0, 4, 4, 0, null),
        /TypedArray/, 'compressed uploads want their data');

    // A DXT1 block whose two endpoints are the same colour decodes to exactly
    // that colour, so the readback below is an equality check rather than a
    // tolerance one. Four solid blocks make an 8x8 texture with four
    // quadrants — and readPixels is bottom-up, so block row 0 is the bottom.
    let note = 'no DXT1 on this driver';
    if (exts.includes('GL_EXT_texture_compression_dxt1')) {
        const dxt1Solid = colors => {
            const out = new Uint8Array(colors.length * 8);
            colors.forEach(([r, g, b], i) => {
                const c = ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);
                out[i * 8] = out[i * 8 + 2] = c & 0xff;       // color0 == color1,
                out[i * 8 + 1] = out[i * 8 + 3] = c >> 8;     // indices all zero
            });
            return out;
        };
        const red = [255, 0, 0], green = [0, 255, 0];
        const blue = [0, 0, 255], white = [255, 255, 255];
        const ctex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, ctex);
        gl.compressedTexImage2D(gl.TEXTURE_2D, 0, gl.COMPRESSED_RGB_S3TC_DXT1_EXT, 8, 8, 0,
            dxt1Solid([red, green, blue, white]));
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        glOk('compressedTexImage2D');

        const show = buildProgram(gl,
            'attribute vec2 position;\nvarying vec2 vUv;\n' +
            'void main() { vUv = position * 0.5 + 0.5; gl_Position = vec4(position, 0.0, 1.0); }',
            'precision mediump float;\nuniform sampler2D uMap;\nvarying vec2 vUv;\n' +
            'void main() { gl_FragColor = texture2D(uMap, vUv); }');
        gl.useProgram(show);
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        const sp = gl.getAttribLocation(show, 'position');
        gl.enableVertexAttribArray(sp);
        gl.vertexAttribPointer(sp, 2, gl.FLOAT, false, 0, 0);
        gl.uniform1i(gl.getUniformLocation(show, 'uMap'), 0);
        gl.activeTexture(gl.TEXTURE0);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        const px = new Uint8Array(W * W * 4);
        gl.readPixels(0, 0, W, W, gl.RGBA, gl.UNSIGNED_BYTE, px);
        const at = (x, y) => {
            const o = (y * W + x) * 4;
            return [px[o], px[o + 1], px[o + 2]];
        };
        assert.deepStrictEqual(at(16, 16), red, `block 0: ${at(16, 16)}`);
        assert.deepStrictEqual(at(48, 16), green, `block 1: ${at(48, 16)}`);
        assert.deepStrictEqual(at(16, 48), blue, `block 2: ${at(16, 48)}`);
        assert.deepStrictEqual(at(48, 48), white, `block 3: ${at(48, 48)}`);

        // one block replaced in place
        gl.compressedTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 4, 4,
            gl.COMPRESSED_RGB_S3TC_DXT1_EXT, dxt1Solid([[255, 255, 0]]));
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        gl.readPixels(0, 0, W, W, gl.RGBA, gl.UNSIGNED_BYTE, px);
        assert.deepStrictEqual(at(16, 16), [255, 255, 0], `after subimage: ${at(16, 16)}`);
        assert.deepStrictEqual(at(48, 48), white, 'the other blocks are untouched');
        gl.deleteTexture(ctex);
        glOk('compressedTexSubImage2D');
        note = 'DXT1 blocks decoded exactly';
    }

    surf.destroy();
    gpu.destroy();
    return `${exts.length} extensions, ${note}`;
});

// The three optional features. Each may be absent — that is the whole point
// of resolving them separately — so each is checked against gpu.features
// first and noted as skipped rather than failing the run. What is NOT
// optional is the contract: when features says false the wrapper throws a
// message rather than jumping through a null pointer.
report('GL vertex arrays, instancing and multiple render targets', () => {
    const W = 64;
    const { gpu, surf, gl } = glSurface(W, { format: dri.FORMAT.ARGB8888, depthSize: 24 });
    const glOk = what => {
        const e = gl.getError();
        assert.strictEqual(e, gl.NO_ERROR, `${what}: GL error 0x${e.toString(16)}`);
    };
    const px = new Uint8Array(W * W * 4);
    const read = () => gl.readPixels(0, 0, W, W, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const at = (x, y) => {
        const o = (y * W + x) * 4;
        return [px[o], px[o + 1], px[o + 2]];
    };
    const near = (got, want, tol) => got.every((c, i) => Math.abs(c - want[i]) <= (tol || 4));

    const features = gpu.features;
    assert.ok(features && typeof features.vertexArrayObject === 'boolean',
        `makeCurrent reports features: ${JSON.stringify(features)}`);
    // whatever is missing must say so, not crash
    if (!features.vertexArrayObject)
        assert.throws(() => gl.createVertexArray(), /not available/);
    if (!features.instancedArrays)
        assert.throws(() => gl.vertexAttribDivisor(0, 1), /not available/);
    if (!features.drawBuffers)
        assert.throws(() => gl.drawBuffers([gl.COLOR_ATTACHMENT0]), /not available/);

    const quadData = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]);
    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, quadData, gl.STATIC_DRAW);

    const done = [];

    // A vertex array object captures the attribute state set while it is
    // bound, so tearing that state down afterwards and rebinding the object
    // has to bring it back — which is what the second draw proves.
    if (features.vertexArrayObject) {
        const p = buildProgram(gl,
            'attribute vec2 position;\nvoid main() { gl_Position = vec4(position * 0.5, 0.0, 1.0); }',
            'precision mediump float;\nvoid main() { gl_FragColor = vec4(0.0, 1.0, 0.0, 1.0); }');
        gl.useProgram(p);
        const loc = gl.getAttribLocation(p, 'position');
        const vao = gl.createVertexArray();
        assert.strictEqual(gl.isVertexArray(vao), false, 'a name is not an object until bound');
        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, quad);
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
        assert.strictEqual(gl.isVertexArray(vao), true);
        assert.strictEqual(gl.getParameter(gl.VERTEX_ARRAY_BINDING), vao);
        gl.bindVertexArray(0);
        assert.strictEqual(gl.getParameter(gl.VERTEX_ARRAY_BINDING), 0);
        // dismantle the default vertex array's state, so a rebind is the only
        // thing that could make the draw work
        gl.disableVertexAttribArray(loc);
        gl.bindBuffer(gl.ARRAY_BUFFER, 0);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.bindVertexArray(vao);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        read();
        assert.ok(near(at(32, 32), [0, 255, 0]), `the object restored its state: ${at(32, 32)}`);
        assert.ok(near(at(4, 4), [0, 0, 0]), `and only where it should: ${at(4, 4)}`);
        gl.bindVertexArray(0);
        gl.deleteVertexArray(vao);
        assert.strictEqual(gl.isVertexArray(vao), false, 'deleted');
        glOk('vertex array objects');
        done.push('VAO');
    }

    // One draw call, four quads, differing only by attributes marked as
    // advancing per instance rather than per vertex.
    if (features.instancedArrays) {
        const p = buildProgram(gl,
            'attribute vec2 position;\nattribute vec2 aOffset;\nattribute vec3 aColor;\n' +
            'varying vec3 vColor;\n' +
            'void main() {\n' +
            '  vColor = aColor;\n' +
            '  gl_Position = vec4(position * 0.2 + aOffset, 0.0, 1.0);\n}',
            'precision mediump float;\nvarying vec3 vColor;\n' +
            'void main() { gl_FragColor = vec4(vColor, 1.0); }');
        gl.useProgram(p);
        const pos = gl.getAttribLocation(p, 'position');
        gl.bindBuffer(gl.ARRAY_BUFFER, quad);
        gl.enableVertexAttribArray(pos);
        gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0);
        gl.vertexAttribDivisor(pos, 0);

        const corners = [[-0.5, -0.5], [0.5, -0.5], [-0.5, 0.5], [0.5, 0.5]];
        const colors = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 0]];
        const perInstance = (data, name, size) => {
            const b = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, b);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data.flat()), gl.STATIC_DRAW);
            const l = gl.getAttribLocation(p, name);
            gl.enableVertexAttribArray(l);
            gl.vertexAttribPointer(l, size, gl.FLOAT, false, 0, 0);
            gl.vertexAttribDivisor(l, 1);
            assert.strictEqual(gl.getVertexAttrib(l, gl.VERTEX_ATTRIB_ARRAY_DIVISOR), 1);
            return l;
        };
        const offLoc = perInstance(corners, 'aOffset', 2);
        const colLoc = perInstance(colors, 'aColor', 3);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 4);
        read();
        // NDC (-0.5,-0.5) is a quarter across and a quarter up, and readPixels
        // is bottom-up, so instance 0 sits at (16,16)
        assert.ok(near(at(16, 16), colors[0].map(c => c * 255)), `instance 0: ${at(16, 16)}`);
        assert.ok(near(at(48, 16), colors[1].map(c => c * 255)), `instance 1: ${at(48, 16)}`);
        assert.ok(near(at(16, 48), colors[2].map(c => c * 255)), `instance 2: ${at(16, 48)}`);
        assert.ok(near(at(48, 48), colors[3].map(c => c * 255)), `instance 3: ${at(48, 48)}`);
        assert.ok(near(at(32, 32), [0, 0, 0]), `and nothing between them: ${at(32, 32)}`);

        // fewer instances than there are offsets: only the first two draw
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 2);
        read();
        assert.ok(near(at(16, 16), [255, 0, 0]), 'instance 0 still there');
        assert.ok(near(at(16, 48), [0, 0, 0]), 'instance 2 was not asked for');

        // indexed instancing draws the same thing through an index buffer
        const idx = gl.createBuffer();
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idx);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2, 2, 1, 3]),
            gl.STATIC_DRAW);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawElementsInstanced(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0, 4);
        read();
        assert.ok(near(at(48, 48), [255, 255, 0]), `indexed instance 3: ${at(48, 48)}`);
        glOk('instanced drawing');

        gl.vertexAttribDivisor(offLoc, 0);
        gl.vertexAttribDivisor(colLoc, 0);
        gl.disableVertexAttribArray(offLoc);
        gl.disableVertexAttribArray(colLoc);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, 0);
        done.push('instancing');
    }

    // Two colour attachments written by one fragment shader in one pass.
    // ES 2.0 has no glReadBuffer, so each attachment is read back through a
    // framebuffer that has only that texture on attachment 0.
    if (features.drawBuffers) {
        assert.ok(gl.getParameter(gl.MAX_DRAW_BUFFERS) >= 2,
            'a driver with drawBuffers has at least two of them');
        const S = 32;
        const targets = [0, 1].map(() => {
            const t = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, t);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, S, S, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            return t;
        });
        const fbo = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, targets[0], 0);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, targets[1], 0);
        assert.strictEqual(gl.checkFramebufferStatus(gl.FRAMEBUFFER), gl.FRAMEBUFFER_COMPLETE);
        gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);

        const p = buildProgram(gl,
            'attribute vec2 position;\nvoid main() { gl_Position = vec4(position, 0.0, 1.0); }',
            '#extension GL_EXT_draw_buffers : require\n' +
            'precision mediump float;\n' +
            'void main() {\n' +
            '  gl_FragData[0] = vec4(1.0, 0.0, 0.0, 1.0);\n' +
            '  gl_FragData[1] = vec4(0.0, 0.0, 1.0, 1.0);\n}');
        gl.useProgram(p);
        gl.bindBuffer(gl.ARRAY_BUFFER, quad);
        const loc = gl.getAttribLocation(p, 'position');
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
        gl.viewport(0, 0, S, S);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        glOk('drawBuffers');

        const one = gl.createFramebuffer();
        const readTarget = t => {
            gl.bindFramebuffer(gl.FRAMEBUFFER, one);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
            const out = new Uint8Array(S * S * 4);
            gl.readPixels(0, 0, S, S, gl.RGBA, gl.UNSIGNED_BYTE, out);
            return [out[0], out[1], out[2]];
        };
        assert.ok(near(readTarget(targets[0]), [255, 0, 0]),
            `attachment 0 took gl_FragData[0]: ${readTarget(targets[0])}`);
        assert.ok(near(readTarget(targets[1]), [0, 0, 255]),
            `attachment 1 took gl_FragData[1]: ${readTarget(targets[1])}`);

        // NONE in a slot takes that attachment out of the pass entirely: not
        // just the draw, but the clear too, so attachment 1 comes through
        // holding what the previous pass left in it.
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.NONE]);
        gl.clearColor(0, 1, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        assert.ok(near(readTarget(targets[0]), [255, 0, 0]), 'attachment 0 was still written');
        assert.ok(near(readTarget(targets[1]), [0, 0, 255]),
            `attachment 1 was left alone: ${readTarget(targets[1])}`);
        glOk('drawBuffers with NONE');

        gl.bindFramebuffer(gl.FRAMEBUFFER, 0);
        gl.viewport(0, 0, W, W);
        gl.deleteFramebuffer(fbo);
        gl.deleteFramebuffer(one);
        targets.forEach(t => gl.deleteTexture(t));
        done.push('MRT');
    }

    surf.destroy();
    gpu.destroy();
    return done.length ? done.join(', ') : 'none of the three offered by this driver';
});

// Which ES version the context is, and what that buys. Two numbers matter
// and they are not the same one: contextVersion is what EGL was asked for and
// granted, glVersion is what the driver then reported — a request for ES 2.0
// is a floor, and Mesa answers it with an ES 3.0 context.
report('GL ES 3.0 context selection', () => {
    const W = 64;
    const { gpu, surf, gl } = glSurface(W, { format: dri.FORMAT.ARGB8888, depthSize: 24 });
    const glOk = what => {
        const e = gl.getError();
        assert.strictEqual(e, gl.NO_ERROR, `${what}: GL error 0x${e.toString(16)}`);
    };

    assert.strictEqual(typeof gpu.robustAccess, 'boolean', 'says whether it was granted');
    assert.ok([2, 3].includes(gpu.contextVersion),
        `auto picked an ES version: ${gpu.contextVersion}`);
    assert.ok(gpu.glVersion.major >= gpu.contextVersion,
        `the driver gives at least what was asked: ${gpu.glVersion.string}`);
    assert.ok(gpu.glVersion.string.includes('OpenGL ES'),
        `and says so: ${gpu.glVersion.string}`);

    let note = `auto -> ES ${gpu.contextVersion}, driver ${gpu.glVersion.major}.${gpu.glVersion.minor}`;

    // The point of the whole exercise: on an ES 3.0 driver, GLSL ES 3.00
    // compiles — `in`/`out` instead of attribute/varying, an explicit output,
    // and attribute locations chosen in the shader rather than by the linker.
    if (gpu.glVersion.major >= 3) {
        const p = buildProgram(gl,
            '#version 300 es\n' +
            'layout(location = 0) in vec2 position;\n' +
            'out vec2 vUv;\n' +
            'void main() { vUv = position * 0.5 + 0.5; gl_Position = vec4(position, 0.0, 1.0); }',
            '#version 300 es\n' +
            'precision mediump float;\n' +
            'uniform vec3 uColor;\n' +
            'in vec2 vUv;\n' +
            'layout(location = 0) out vec4 fragColor;\n' +
            'void main() { fragColor = vec4(uColor * vUv.x, 1.0); }');
        gl.useProgram(p);
        assert.strictEqual(gl.getAttribLocation(p, 'position'), 0,
            'layout(location = 0) is where the attribute went');
        const buf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER,
            new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        gl.uniform3f(gl.getUniformLocation(p, 'uColor'), 1, 0, 0);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        const px = new Uint8Array(W * W * 4);
        gl.readPixels(0, 0, W, W, gl.RGBA, gl.UNSIGNED_BYTE, px);
        const redAt = x => px[(32 * W + x) * 4];
        // fragColor.r = vUv.x, so the quad is a ramp across the viewport
        assert.ok(Math.abs(redAt(48) - 191) <= 6, `three quarters across: ${redAt(48)}`);
        assert.ok(Math.abs(redAt(16) - 64) <= 6, `one quarter across: ${redAt(16)}`);
        glOk('GLSL ES 3.00');
        note += ', GLSL ES 3.00 compiles';
    }
    surf.destroy();
    gpu.destroy();

    // An explicit version is honoured, and a nonsense one is refused before
    // any device is touched.
    const pinned = new dri.Gpu({ glVersion: 2, format: dri.FORMAT.ARGB8888 });
    assert.strictEqual(pinned.contextVersion, 2, 'glVersion: 2 asks for exactly that');
    pinned.destroy();
    assert.throws(() => new dri.Gpu({ glVersion: 4 }), /must be 2, 3, or 0/);

    // ES 3.0 either works or says which version could not be had — never a
    // silent downgrade, which is the difference from 'auto'.
    try {
        const three = new dri.Gpu({ glVersion: 3, format: dri.FORMAT.ARGB8888 });
        assert.strictEqual(three.contextVersion, 3);
        three.destroy();
    } catch (e) {
        assert.match(e.message, /no ES 3 context/, `and explains itself: ${e.message}`);
        note += ' (no ES 3.0 config here)';
    }
    return note;
});

// A stencil buffer on the surface itself, rather than on a framebuffer the
// test built for itself. EGL_STENCIL_SIZE is part of the config query, so the
// Gpu constructor is the only place it can be asked for — and a default
// framebuffer with no stencil bits *passes every stencil test*, quietly, with
// no GL error to notice. That silence is what makes the negative half of this
// worth asserting rather than assuming.
report('GL stencil on the surface: stencilSize picks the config', () => {
    const W = 64;
    const quad = (gl, positions) => {
        const b = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, b);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(positions), gl.STATIC_DRAW);
        return b;
    };
    // Stencil-then-cover, the shape a vector-path fill has: mark a region
    // with colour writes off, then paint the whole viewport through an EQUAL
    // test so only the marked part survives. Answers what the two halves of
    // the surface came out as.
    const stencilThenCover = gl => {
        const p = buildProgram(gl,
            'attribute vec2 position;\nvoid main() { gl_Position = vec4(position, 0.0, 1.0); }',
            'precision mediump float;\nvoid main() { gl_FragColor = vec4(1.0, 0.0, 0.0, 1.0); }');
        gl.useProgram(p);
        const loc = gl.getAttribLocation(p, 'position');
        gl.enableVertexAttribArray(loc);
        const left = quad(gl, [-1, -1, 0, -1, -1, 1, 0, 1]);
        const full = quad(gl, [-1, -1, 1, -1, -1, 1, 1, 1]);
        const draw = buffer => {
            gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
            gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        };

        gl.clearColor(0, 0, 0, 1);
        gl.clearStencil(0);
        gl.stencilMask(0xff);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
        gl.enable(gl.STENCIL_TEST);
        gl.colorMask(false, false, false, false);
        gl.stencilFunc(gl.ALWAYS, 1, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
        draw(left);
        gl.colorMask(true, true, true, true);
        gl.stencilFunc(gl.EQUAL, 1, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
        draw(full);
        gl.disable(gl.STENCIL_TEST);

        const px = new Uint8Array(W * W * 4);
        gl.readPixels(0, 0, W, W, gl.RGBA, gl.UNSIGNED_BYTE, px);
        const e = gl.getError();
        assert.strictEqual(e, gl.NO_ERROR, `stencil-then-cover: GL error 0x${e.toString(16)}`);
        const red = x => px[((W / 2) * W + x) * 4] > 127;
        return { marked: red(W / 4), unmarked: red((W * 3) / 4) };
    };

    // The default asks for no stencil bits, and nothing about that changed:
    // the cover pass paints everywhere because there is no buffer to hold
    // the mark. (EGL only promises *at least* what was asked, so a driver
    // handing back stencil bits unbidden is allowed — read back, don't
    // assume, and skip the demonstration in that case.)
    const plain = glSurface(W, { format: dri.FORMAT.ARGB8888 });
    assert.strictEqual(typeof plain.gpu.stencilSize, 'number', 'the config reports its stencil bits');
    assert.ok(plain.gpu.depthSize >= 16, `depthSize defaults to at least 16: ${plain.gpu.depthSize}`);
    let note = `default: ${plain.gpu.depthSize}-bit depth, ${plain.gpu.stencilSize}-bit stencil`;
    if (plain.gpu.stencilSize === 0) {
        const none = stencilThenCover(plain.gl);
        assert.deepStrictEqual(none, { marked: true, unmarked: true },
            'with no stencil bits every stencil test passes — the cover pass paints everywhere');
    }
    plain.surf.destroy();
    plain.gpu.destroy();

    // And with the option, the same draw fills only what was marked.
    const { gpu, surf, gl } = glSurface(W, { format: dri.FORMAT.ARGB8888, stencilSize: 8 });
    assert.ok(gpu.stencilSize >= 8,
        `stencilSize: 8 got a config with stencil bits: ${gpu.stencilSize}`);
    assert.deepStrictEqual(stencilThenCover(gl), { marked: true, unmarked: false },
        'the cover pass fills only where the stencil was marked');
    note += `; stencilSize 8 -> ${gpu.depthSize}-bit depth, ${gpu.stencilSize}-bit stencil`;
    surf.destroy();
    gpu.destroy();

    // Bit counts, so a negative one is refused before EGL is asked anything.
    assert.throws(() => new dri.Gpu({ stencilSize: -1 }), /not negative/);
    assert.throws(() => new dri.Gpu({ depthSize: -1 }), /not negative/);
    return note;
});

// 3D textures, array textures and immutable storage. The distinction the
// pixels have to show is that TEXTURE_3D filters across its third axis while
// TEXTURE_2D_ARRAY does not — same call, same data, different target, and a
// wrapper that mixed the two up would still run.
report('GL 3D textures, array textures and immutable storage', () => {
    const W = 64;
    const { gpu, surf, gl } = glSurface(W, { format: dri.FORMAT.ARGB8888, depthSize: 24 });
    const glOk = what => {
        const e = gl.getError();
        assert.strictEqual(e, gl.NO_ERROR, `${what}: GL error 0x${e.toString(16)}`);
    };
    const px = new Uint8Array(W * W * 4);
    const read = () => gl.readPixels(0, 0, W, W, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const at = (x, y) => {
        const o = (y * W + x) * 4;
        return [px[o], px[o + 1], px[o + 2]];
    };
    const near = (got, want, tol) => got.every((c, i) => Math.abs(c - want[i]) <= (tol || 4));

    if (!gpu.features.texture3D) {
        assert.throws(() => gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA, 1, 1, 1, 0,
            gl.RGBA, gl.UNSIGNED_BYTE, null), /not available/);
        surf.destroy();
        gpu.destroy();
        return 'no 3D textures on this driver';
    }
    // The sampler side needs GLSL ES 3.00: sampler2DArray does not exist in
    // ES 1.00, and GL_OES_texture_3D only brings the 3D half.
    if (gpu.glVersion.major < 3) {
        surf.destroy();
        gpu.destroy();
        return 'entry points present, but no GLSL ES 3.00 to sample them with';
    }

    const VS = '#version 300 es\n' +
        'layout(location = 0) in vec2 position;\n' +
        'out vec2 vUv;\n' +
        'void main() { vUv = position * 0.5 + 0.5; gl_Position = vec4(position, 0.0, 1.0); }';
    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const solidLayers = colors => {
        const out = new Uint8Array(colors.length * 4 * 4); // 2x2 RGBA per layer
        colors.forEach(([r, g, b], i) => {
            for (let t = 0; t < 4; t++) {
                const o = (i * 4 + t) * 4;
                out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = 255;
            }
        });
        return out;
    };
    const red = [255, 0, 0], green = [0, 255, 0], blue = [0, 0, 255], yellow = [255, 255, 0];

    // --- a 2D array texture: four layers, addressed by index ---------------
    const arrayProgram = buildProgram(gl, VS, '#version 300 es\n' +
        'precision mediump float;\nprecision mediump sampler2DArray;\n' +
        'uniform sampler2DArray uTex;\nuniform float uLayer;\n' +
        'in vec2 vUv;\nlayout(location = 0) out vec4 fragColor;\n' +
        'void main() { fragColor = texture(uTex, vec3(vUv, uLayer)); }');
    gl.useProgram(arrayProgram);
    const arr = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, arr);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA, 2, 2, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE,
        solidLayers([red, green, blue, yellow]));
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    glOk('texImage3D(TEXTURE_2D_ARRAY)');
    assert.strictEqual(gl.getParameter(gl.TEXTURE_BINDING_2D_ARRAY), arr);

    gl.uniform1i(gl.getUniformLocation(arrayProgram, 'uTex'), 0);
    const uLayer = gl.getUniformLocation(arrayProgram, 'uLayer');
    const drawLayer = (layer, x, y) => {
        gl.viewport(x, y, 32, 32);
        gl.uniform1f(uLayer, layer);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    drawLayer(0, 0, 0);
    drawLayer(1, 32, 0);
    drawLayer(2, 0, 32);
    drawLayer(3, 32, 32);
    read();
    assert.ok(near(at(16, 16), red), `layer 0: ${at(16, 16)}`);
    assert.ok(near(at(48, 16), green), `layer 1: ${at(48, 16)}`);
    assert.ok(near(at(16, 48), blue), `layer 2: ${at(16, 48)}`);
    assert.ok(near(at(48, 48), yellow), `layer 3: ${at(48, 48)}`);

    // The defining property: layers are not filtered between. A fractional
    // index rounds to one layer rather than blending two.
    gl.viewport(0, 0, W, W);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform1f(uLayer, 0.4);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    read();
    assert.ok(near(at(32, 32), red), `layer 0.4 rounds to layer 0, unblended: ${at(32, 32)}`);
    glOk('array layer selection');

    // one layer replaced in place
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 1, 2, 2, 1, gl.RGBA, gl.UNSIGNED_BYTE,
        solidLayers([[255, 0, 255]]));
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform1f(uLayer, 1);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    read();
    assert.ok(near(at(32, 32), [255, 0, 255]), `after texSubImage3D: ${at(32, 32)}`);
    glOk('texSubImage3D');

    // --- a 3D texture: the third axis filters ------------------------------
    const volumeProgram = buildProgram(gl, VS, '#version 300 es\n' +
        'precision mediump float;\nprecision mediump sampler3D;\n' +
        'uniform sampler3D uTex;\nuniform float uR;\n' +
        'in vec2 vUv;\nlayout(location = 0) out vec4 fragColor;\n' +
        'void main() { fragColor = texture(uTex, vec3(vUv, uR)); }');
    gl.useProgram(volumeProgram);
    const vol = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, vol);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA, 2, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE,
        solidLayers([red, blue]));
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    glOk('texImage3D(TEXTURE_3D)');
    gl.uniform1i(gl.getUniformLocation(volumeProgram, 'uTex'), 0);
    const uR = gl.getUniformLocation(volumeProgram, 'uR');
    const sampleAt = r => {
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.uniform1f(uR, r);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        read();
        return at(32, 32);
    };
    assert.ok(near(sampleAt(0.0), red), `the near slice: ${sampleAt(0.0)}`);
    assert.ok(near(sampleAt(1.0), blue), `the far slice: ${sampleAt(1.0)}`);
    // texel centres sit at r = 0.25 and 0.75, so the midpoint is an even mix
    assert.ok(near(sampleAt(0.5), [128, 0, 128], 6),
        `halfway is a blend, which an array texture would not do: ${sampleAt(0.5)}`);
    glOk('3D filtering');

    // --- rendering into one layer ------------------------------------------
    const flat = buildProgram(gl, VS, '#version 300 es\n' +
        'precision mediump float;\nuniform vec4 uColor;\n' +
        'in vec2 vUv;\nlayout(location = 0) out vec4 fragColor;\n' +
        'void main() { fragColor = uColor; }');
    const rt = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, rt);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA, 32, 32, 3, 0, gl.RGBA,
        gl.UNSIGNED_BYTE, new Uint8Array(32 * 32 * 3 * 4));
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, rt, 0, 1);
    assert.strictEqual(gl.checkFramebufferStatus(gl.FRAMEBUFFER), gl.FRAMEBUFFER_COMPLETE,
        'one layer of an array texture is a complete attachment');
    gl.useProgram(flat);
    gl.uniform4f(gl.getUniformLocation(flat, 'uColor'), 0, 1, 1, 1);
    gl.viewport(0, 0, 32, 32);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, 0);
    gl.viewport(0, 0, W, W);
    glOk('framebufferTextureLayer');

    gl.useProgram(arrayProgram);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, rt);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform1f(uLayer, 1);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    read();
    assert.ok(near(at(32, 32), [0, 255, 255]), `layer 1 was drawn into: ${at(32, 32)}`);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform1f(uLayer, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    read();
    assert.ok(near(at(32, 32), [0, 0, 0]), `and layer 0 was not: ${at(32, 32)}`);
    glOk('rendering to a layer');

    // --- immutable storage --------------------------------------------------
    let storageNote = 'no texStorage';
    if (gpu.features.textureStorage) {
        const imm = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, imm);
        gl.texStorage2D(gl.TEXTURE_2D, 3, gl.RGBA8, 4, 4);
        glOk('texStorage2D');
        assert.strictEqual(gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_IMMUTABLE_FORMAT), 1,
            'the texture reports itself immutable');
        // contents still change; shape does not
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE,
            new Uint8Array([1, 2, 3, 4]));
        glOk('texSubImage2D into immutable storage');
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 8, 8);
        assert.strictEqual(gl.getError(), gl.INVALID_OPERATION,
            'a second allocation is refused, which is the whole point');

        const immArray = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, immArray);
        gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, 2, 2, 4);
        gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, 2, 2, 4, gl.RGBA,
            gl.UNSIGNED_BYTE, solidLayers([red, green, blue, yellow]));
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        glOk('texStorage3D + texSubImage3D');
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.uniform1f(uLayer, 2);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        read();
        assert.ok(near(at(32, 32), blue), `immutable array layer 2: ${at(32, 32)}`);
        gl.deleteTexture(imm);
        gl.deleteTexture(immArray);
        storageNote = 'immutable storage';
    }

    const maxLayers = gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS);
    const max3d = gl.getParameter(gl.MAX_3D_TEXTURE_SIZE);
    gl.deleteFramebuffer(fbo);
    gl.deleteTexture(arr);
    gl.deleteTexture(vol);
    gl.deleteTexture(rt);
    surf.destroy();
    gpu.destroy();
    return `${maxLayers} layers, ${max3d}px volumes, ${storageNote}`;
});

// ---------------------------------------------------------------------------
// From here on the tests draw into framebuffers they build themselves, so
// they need nothing from a window system and run the same on either flavor —
// whichever context this machine can make: a CGL one on macOS (the Apple
// Software Renderer on CI's runners, which have no GPU) or an EGL one on a
// Linux render node. Each says which it ran on.
const anyContext = () => {
    if (caps.appledri === true) {
        try {
            dri.apple.clientId();
        } catch (e) {
            skip(`WindowServer unreachable: ${e.message}`);
        }
        const ctx = new dri.apple.Context({ depthSize: 0 });
        ctx.makeCurrent();
        const gl = dri.gl;
        return {
            gl, apple: ctx, features: ctx.features,
            flavor: `${gl.getString(gl.RENDERER)}, GL ${ctx.glVersion.major}.${ctx.glVersion.minor}`,
            destroy: () => ctx.destroy()
        };
    }
    const { gpu, surf, gl } = glSurface(16, { format: dri.FORMAT.ARGB8888 });
    return {
        gl, apple: null, features: gpu.features,
        flavor: `${gl.getString(gl.RENDERER)}, ${gpu.glVersion.string}`,
        destroy: () => { surf.destroy(); gpu.destroy(); }
    };
};

// A pause between polls that is not a spin, in a synchronous test: blocks
// this thread for `ms` and nothing else.
const sleepMs = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// A framebuffer to draw into and read back: an RGBA texture and, when asked,
// a depth+stencil renderbuffer — attached twice rather than as
// DEPTH_STENCIL_ATTACHMENT, the spelling every profile of both dialects
// accepts (the IOSurface target does the same).
const colorTarget = (gl, S, withStencil) => {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, S, S, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    let rb = 0;
    if (withStencil) {
        rb = gl.createRenderbuffer();
        gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH24_STENCIL8, S, S);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.STENCIL_ATTACHMENT, gl.RENDERBUFFER, rb);
    }
    assert.strictEqual(gl.checkFramebufferStatus(gl.FRAMEBUFFER), gl.FRAMEBUFFER_COMPLETE,
        `a ${S}px colour${withStencil ? ' + stencil' : ''} framebuffer is complete`);
    return {
        fbo, tex,
        destroy() {
            gl.deleteFramebuffer(fbo);
            gl.deleteTexture(tex);
            if (rb)
                gl.deleteRenderbuffer(rb);
        }
    };
};

// One colour, from a uniform, over the positions in a buffer of its own.
const flatProgram = (gl, positions) => {
    const program = buildProgram(gl,
        'attribute vec2 position;\nvoid main() { gl_Position = vec4(position, 0.0, 1.0); }',
        'precision mediump float;\nuniform vec4 uColor;\nvoid main() { gl_FragColor = uColor; }');
    gl.useProgram(program);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(positions), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(program, 'position');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const uColor = gl.getUniformLocation(program, 'uColor');
    return { color: rgba => gl.uniform4fv(uColor, new Float32Array(rgba)) };
};

// The bound framebuffer, S pixels square, as a lookup of [r, g, b] by pixel.
const readRgb = (gl, S) => {
    const px = new Uint8Array(S * S * 4);
    gl.readPixels(0, 0, S, S, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return (x, y) => {
        const o = (y * S + x) * 4;
        return [px[o], px[o + 1], px[o + 2]];
    };
};
const colorName = ([r, g, b]) => ({
    '000': 'black', '100': 'red', '010': 'green', '001': 'blue', '111': 'white'
})[[r, g, b].map(v => (v > 127 ? 1 : 0)).join('')] || `rgb(${r}, ${g}, ${b})`;

const glOkFor = gl => what => {
    const e = gl.getError();
    assert.strictEqual(e, gl.NO_ERROR, `${what}: GL error 0x${e.toString(16)}`);
};

// A non-zero fill, the way the map renderer does one: the winding number
// counted into the stencil buffer — up on front faces, down on back faces —
// then colour wherever it is not zero. With the one-facing setters that is a
// pass per facing with face culling in between; the *Separate ones count
// both facings in the same draw.
report('GL separate stencil: a non-zero fill in one pass', () => {
    const c = anyContext();
    try {
        const gl = c.gl;
        const glOk = glOkFor(gl);
        const S = 32;

        // a fresh context's masks are all ones, which read back unsigned
        const mask = gl.getParameter(gl.STENCIL_WRITEMASK);
        assert.ok(mask >= 0xff, `STENCIL_WRITEMASK reads unsigned: ${mask}`);
        assert.strictEqual(gl.getParameter(gl.STENCIL_BACK_WRITEMASK), mask);

        // Two quads overlapping across the middle half, the left one wound
        // counter-clockwise (front-facing) and the right one clockwise — as
        // triangles, so both go down in one draw — then a full-viewport quad
        // each way round to paint with. So the winding number is +1 over the
        // left quarter, +1 - 1 = 0 over the middle, and -1 over the right
        // quarter, which an 8-bit stencil holds as 255.
        const quad = (x0, x1, ccw) => ccw
            ? [x0, -1, x1, -1, x0, 1, x0, 1, x1, -1, x1, 1]
            : [x0, -1, x0, 1, x1, -1, x0, 1, x1, 1, x1, -1];
        const flat = flatProgram(gl, [...quad(-1, 0.5, true), ...quad(-0.5, 1, false),
            ...quad(-1, 1, true), ...quad(-1, 1, false)]);
        const WINDING = [0, 12], FRONT = [12, 6], BACK = [18, 6];
        const draw = ([first, count], rgba) => {
            if (rgba)
                flat.color(rgba);
            gl.drawArrays(gl.TRIANGLES, first, count);
        };
        const RED = [1, 0, 0, 1], GREEN = [0, 1, 0, 1], BLUE = [0, 0, 1, 1], WHITE = [1, 1, 1, 1];
        const regions = () => {
            const at = readRgb(gl, S);
            return [at(3, 16), at(16, 16), at(28, 16)].map(colorName);
        };
        const countWinding = () => {
            gl.colorMask(false, false, false, false);
            gl.stencilFunc(gl.ALWAYS, 0, 0xff);
            gl.stencilOpSeparate(gl.FRONT, gl.KEEP, gl.KEEP, gl.INCR_WRAP);
            gl.stencilOpSeparate(gl.BACK, gl.KEEP, gl.KEEP, gl.DECR_WRAP);
            draw(WINDING);
            gl.colorMask(true, true, true, true);
        };
        const paintWhereStencil = pairs => {
            gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
            for (const [ref, rgba] of pairs) {
                gl.stencilFunc(gl.EQUAL, ref, 0xff);
                draw(FRONT, rgba);
            }
        };

        const fillInto = (fbo, where) => {
            gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
            gl.viewport(0, 0, S, S);
            gl.disable(gl.CULL_FACE);
            gl.disable(gl.DEPTH_TEST);
            gl.disable(gl.BLEND);
            gl.stencilMask(0xff);
            gl.clearStencil(0);
            gl.clearColor(0, 0, 0, 1);
            gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
            gl.enable(gl.STENCIL_TEST);

            // First, that there is a stencil buffer at all. A framebuffer
            // without one passes every stencil test, so "write, then draw
            // where written" draws either way; NOTEQUAL 0 over a cleared
            // stencil draws only where there is none.
            gl.stencilFunc(gl.NOTEQUAL, 0, 0xff);
            gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
            draw(FRONT, WHITE);
            assert.deepStrictEqual(regions(), ['black', 'black', 'black'],
                `${where}: a cleared stencil passed NOTEQUAL 0 — no stencil buffer?`);

            // The winding number, both facings in one draw, read back as
            // colour: +1 red, 0 green, -1 blue.
            countWinding();
            assert.strictEqual(gl.getParameter(gl.STENCIL_PASS_DEPTH_PASS), gl.INCR_WRAP);
            assert.strictEqual(gl.getParameter(gl.STENCIL_BACK_PASS_DEPTH_PASS), gl.DECR_WRAP);
            assert.strictEqual(gl.getParameter(gl.STENCIL_BACK_PASS_DEPTH_FAIL), gl.KEEP);
            assert.strictEqual(gl.getParameter(gl.STENCIL_BACK_FAIL), gl.KEEP);
            paintWhereStencil([[1, RED], [0, GREEN], [0xff, BLUE]]);
            assert.deepStrictEqual(regions(), ['red', 'green', 'blue'],
                `${where}: front faces count up, back faces down, and the overlap cancels`);

            // The fill: wherever the winding number is not zero.
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.stencilFunc(gl.NOTEQUAL, 0, 0xff);
            draw(FRONT, WHITE);
            assert.deepStrictEqual(regions(), ['white', 'black', 'white'],
                `${where}: the non-zero rule fills both quads and not their overlap`);

            // stencilFuncSeparate: each facing tests against its own reference
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.stencilFuncSeparate(gl.FRONT, gl.EQUAL, 1, 0xff);
            gl.stencilFuncSeparate(gl.BACK, gl.EQUAL, 0xff, 0xff);
            draw(FRONT, RED);
            draw(BACK, BLUE);
            assert.deepStrictEqual(regions(), ['red', 'black', 'blue'],
                `${where}: front faces tested against 1, back faces against 255`);
            assert.strictEqual(gl.getParameter(gl.STENCIL_REF), 1);
            assert.strictEqual(gl.getParameter(gl.STENCIL_BACK_REF), 0xff);
            assert.strictEqual(gl.getParameter(gl.STENCIL_BACK_FUNC), gl.EQUAL);

            // stencilMaskSeparate: each facing writes through its own mask,
            // so the back faces' decrement from 0 lands as 0x0f, not 0xff
            gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
            gl.stencilMaskSeparate(gl.BACK, 0x0f);
            assert.strictEqual(gl.getParameter(gl.STENCIL_WRITEMASK), 0xff);
            assert.strictEqual(gl.getParameter(gl.STENCIL_BACK_WRITEMASK), 0x0f);
            countWinding();
            paintWhereStencil([[1, RED], [0x0f, BLUE]]);
            assert.deepStrictEqual(regions(), ['red', 'black', 'blue'],
                `${where}: the back faces wrote through their own mask`);
            gl.stencilMask(0xff);
            gl.disable(gl.STENCIL_TEST);
            glOk(where);
        };

        const own = colorTarget(gl, S, true);
        fillInto(own.fbo, 'a depth+stencil renderbuffer');
        own.destroy();
        let into = 'a depth+stencil framebuffer';
        // and the IOSurface target, which is where the map draws on Cocoa
        if (c.apple) {
            const target = c.apple.createTarget(S, S);
            try {
                fillInto(target.fbo, 'the IOSurface target');
            } finally {
                target.destroy();
            }
            into += ' and an IOSurface target';
        }
        return `${c.flavor}: into ${into}`;
    } finally {
        c.destroy();
    }
});

// Antialiasing from the hardware: draw into a renderbuffer that keeps
// several samples per pixel, and resolve it with a blit into one that can be
// read. The resolved edge has pixels strictly between the colours either side
// of it; the same draw without samples has none, which is what makes the
// greys evidence of multisampling rather than of anything else.
report('GL multisampling: a blit resolves an antialiased edge', () => {
    const c = anyContext();
    try {
        const { gl, features } = c;
        const glOk = glOkFor(gl);
        if (!features.multisample) {
            assert.throws(() => gl.renderbufferStorageMultisample(gl.RENDERBUFFER, 4,
                gl.RGBA8, 1, 1), /not available/);
            assert.throws(() => gl.blitFramebuffer(0, 0, 1, 1, 0, 0, 1, 1,
                gl.COLOR_BUFFER_BIT, gl.NEAREST), /not available/);
            return `no multisampling on ${c.flavor}`;
        }
        const S = 32;
        // a triangle whose long edge climbs across the whole viewport at a
        // slope that cuts pixels at every offset
        const flat = flatProgram(gl, [-1, -1, 1, -1, 1, 0.3]);
        flat.color([1, 1, 1, 1]);
        const drawEdge = () => {
            gl.viewport(0, 0, S, S);
            gl.clearColor(0, 0, 0, 1);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        };
        const edgeOf = () => {
            const px = new Uint8Array(S * S * 4);
            gl.readPixels(0, 0, S, S, gl.RGBA, gl.UNSIGNED_BYTE, px);
            let grey = 0;
            for (let i = 0; i < px.length; i += 4)
                if (px[i] > 0 && px[i] < 255)
                    grey++;
            return { grey, inside: px[(4 * S + 28) * 4], outside: px[(28 * S + 4) * 4] };
        };

        // A blit between two single-sample framebuffers first: the green
        // quarter of the source lands in the destination's top-right
        // quarter, where its coordinates say — a wrapper passing them out of
        // order would put it elsewhere, or be refused.
        const src = colorTarget(gl, S), dst = colorTarget(gl, S);
        gl.bindFramebuffer(gl.FRAMEBUFFER, src.fbo);
        gl.clearColor(1, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(0, 0, S / 2, S / 2);
        gl.clearColor(0, 1, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.disable(gl.SCISSOR_TEST);
        gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, src.fbo);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, dst.fbo);
        assert.strictEqual(gl.getParameter(gl.READ_FRAMEBUFFER_BINDING), src.fbo);
        assert.strictEqual(gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING), dst.fbo);
        gl.blitFramebuffer(0, 0, S / 2, S / 2, S / 2, S / 2, S, S, gl.COLOR_BUFFER_BIT, gl.NEAREST);
        glOk('blitFramebuffer');
        gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
        let at = readRgb(gl, S);
        assert.deepStrictEqual([at(24, 24), at(8, 8), at(24, 8), at(8, 24)].map(colorName),
            ['green', 'black', 'black', 'black'], 'the quarter landed where the destination said');

        // readBuffer: with the two textures on one framebuffer, readPixels
        // reads whichever attachment it is told to.
        let reads = 'readBuffer absent';
        if (features.readBuffer) {
            const both = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, both);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, src.tex, 0);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, dst.tex, 0);
            assert.strictEqual(gl.checkFramebufferStatus(gl.FRAMEBUFFER), gl.FRAMEBUFFER_COMPLETE);
            gl.readBuffer(gl.COLOR_ATTACHMENT1);
            assert.strictEqual(gl.getParameter(gl.READ_BUFFER), gl.COLOR_ATTACHMENT1);
            at = readRgb(gl, S);
            assert.deepStrictEqual([at(24, 24), at(24, 8)].map(colorName), ['green', 'black'],
                'attachment 1 is the blit destination');
            gl.readBuffer(gl.COLOR_ATTACHMENT0);
            at = readRgb(gl, S);
            assert.deepStrictEqual([at(8, 8), at(24, 8)].map(colorName), ['green', 'red'],
                'attachment 0 is the source');
            gl.deleteFramebuffer(both);
            glOk('readBuffer');
            reads = 'readBuffer';
        } else {
            assert.throws(() => gl.readBuffer(gl.COLOR_ATTACHMENT0), /not available/);
        }
        src.destroy();
        dst.destroy();

        const most = gl.getParameter(gl.MAX_SAMPLES);
        if (most < 2)
            return `${c.flavor}: blits and ${reads}; MAX_SAMPLES is ${most}, so nothing to resolve`;
        const samples = Math.min(4, most);

        // The resolve target is a renderbuffer of the same sized format as
        // the multisampled one: ES 3.0 refuses a resolve between formats
        // that are not identical.
        const renderbufferTarget = n => {
            const rb = gl.createRenderbuffer();
            gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
            if (n)
                gl.renderbufferStorageMultisample(gl.RENDERBUFFER, n, gl.RGBA8, S, S);
            else
                gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, S, S);
            const fbo = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
            gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rb);
            assert.strictEqual(gl.checkFramebufferStatus(gl.FRAMEBUFFER), gl.FRAMEBUFFER_COMPLETE,
                `the ${n ? `${n}-sample` : 'single-sample'} framebuffer is complete`);
            return { fbo, rb };
        };
        const ms = renderbufferTarget(samples);
        gl.bindRenderbuffer(gl.RENDERBUFFER, ms.rb);
        const given = gl.getRenderbufferParameter(gl.RENDERBUFFER, gl.RENDERBUFFER_SAMPLES);
        assert.ok(given >= samples, `asked for ${samples} samples, got ${given}`);
        gl.bindFramebuffer(gl.FRAMEBUFFER, ms.fbo);
        assert.ok(gl.getParameter(gl.SAMPLES) >= 2,
            `the bound framebuffer has samples: ${gl.getParameter(gl.SAMPLES)}`);
        const resolved = renderbufferTarget(0);

        // the control: the triangle with one sample per pixel
        drawEdge();
        const aliased = edgeOf();
        assert.strictEqual(aliased.grey, 0, 'one sample per pixel: every pixel black or white');

        gl.bindFramebuffer(gl.FRAMEBUFFER, ms.fbo);
        drawEdge();
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, ms.fbo);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, resolved.fbo);
        gl.blitFramebuffer(0, 0, S, S, 0, 0, S, S, gl.COLOR_BUFFER_BIT, gl.NEAREST);
        glOk('the resolve');
        gl.bindFramebuffer(gl.FRAMEBUFFER, resolved.fbo);
        const edge = edgeOf();
        assert.ok(edge.grey >= S / 4, `the resolved edge has grey pixels: ${edge.grey}`);
        assert.strictEqual(edge.inside, 255, 'inside the triangle is white');
        assert.strictEqual(edge.outside, 0, 'outside it is black');

        // and resolved straight into an IOSurface target, the way the map
        // would present a multisampled frame on Cocoa
        let intoTarget = '';
        if (c.apple) {
            const target = c.apple.createTarget(S, S, { depth: false });
            try {
                gl.bindFramebuffer(gl.READ_FRAMEBUFFER, ms.fbo);
                gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, target.fbo);
                gl.blitFramebuffer(0, 0, S, S, 0, 0, S, S, gl.COLOR_BUFFER_BIT, gl.NEAREST);
                glOk('the resolve into an IOSurface target');
                gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
                const onTarget = edgeOf();
                assert.strictEqual(onTarget.grey, edge.grey,
                    `the IOSurface target took the same resolve: ${onTarget.grey} grey pixels`);
            } finally {
                target.destroy();
            }
            intoTarget = ', also into an IOSurface target';
        }
        for (const t of [ms, resolved]) {
            gl.deleteFramebuffer(t.fbo);
            gl.deleteRenderbuffer(t.rb);
        }
        glOk('multisampling');
        return `${c.flavor}: ${given}x, ${edge.grey} grey edge pixels after the resolve` +
            `${intoTarget}; blits and ${reads}`;
    } finally {
        c.destroy();
    }
});

// A fence asks "is that frame done?" and gets its answer at once — where
// finish() answers only by stalling until it is. Polled here the way a frame
// loop would: a zero timeout, which never blocks, until the fence has passed.
report('GL sync objects: a fence signals, polled without blocking', () => {
    const c = anyContext();
    try {
        const { gl, features } = c;
        const glOk = glOkFor(gl);
        if (!features.sync) {
            assert.throws(() => gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0), /not available/);
            return `no sync objects on ${c.flavor}`;
        }
        // some work for the fence to follow
        const S = 256;
        const t = colorTarget(gl, S);
        gl.viewport(0, 0, S, S);
        flatProgram(gl, [-1, -1, 1, -1, -1, 1, 1, 1]).color([0.5, 0.25, 1, 1]);
        for (let i = 0; i < 16; i++)
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        assert.ok(Number.isInteger(fence) && fence > 0, `a handle, as a number: ${fence}`);
        assert.strictEqual(gl.isSync(fence), true);
        assert.strictEqual(gl.getSyncParameter(fence, gl.OBJECT_TYPE), gl.SYNC_FENCE);
        assert.strictEqual(gl.getSyncParameter(fence, gl.SYNC_CONDITION), gl.SYNC_GPU_COMMANDS_COMPLETE);
        assert.strictEqual(gl.getSyncParameter(fence, gl.SYNC_FLAGS), 0);

        // flush, so the fence reaches the GPU at all, then poll
        gl.flush();
        const deadline = Date.now() + 5000;
        let status, polls = 0;
        for (;;) {
            status = gl.clientWaitSync(fence, 0, 0);
            polls++;
            if (status !== gl.TIMEOUT_EXPIRED || Date.now() > deadline)
                break;
            sleepMs(1);
        }
        assert.ok(status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED,
            `signaled within 5 s: 0x${status.toString(16)} after ${polls} polls`);
        assert.strictEqual(gl.getSyncParameter(fence, gl.SYNC_STATUS), gl.SIGNALED);

        // the other two waits: the GPU waiting (TIMEOUT_IGNORED, WebGL 2's -1),
        // and this thread with a timeout, as a BigInt this time
        const second = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        gl.waitSync(second, 0, gl.TIMEOUT_IGNORED);
        glOk('waitSync');
        const waited = gl.clientWaitSync(second, gl.SYNC_FLUSH_COMMANDS_BIT, 1000000000n);
        assert.ok(waited === gl.ALREADY_SIGNALED || waited === gl.CONDITION_SATISFIED,
            `a one-second wait: 0x${waited.toString(16)}`);

        // The handles are the binding's, not the driver's pointers, so a stale
        // or made-up one is refused rather than handed to GL.
        gl.deleteSync(fence);
        gl.deleteSync(second);
        assert.strictEqual(gl.isSync(fence), false);
        gl.deleteSync(fence); // twice is harmless
        gl.deleteSync(0);
        assert.throws(() => gl.clientWaitSync(fence, 0, 0), /not a live sync object/);
        assert.throws(() => gl.getSyncParameter(0xbeef, gl.SYNC_STATUS), /not a live sync object/);
        // and a condition GL does not know makes no sync — 0, with the reason in getError()
        assert.strictEqual(gl.fenceSync(0x1234, 0), 0);
        assert.strictEqual(gl.getError(), gl.INVALID_ENUM);

        // A handle is good only in the context that fenced it, and dies with
        // that context. (Two CGL contexts are cheap; two EGL ones would each
        // want a surface, so this half is the Apple flavor's.)
        if (c.apple) {
            const mine = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
            const other = new dri.apple.Context({ depthSize: 0 });
            let theirs;
            try {
                other.makeCurrent();
                assert.throws(() => gl.clientWaitSync(mine, 0, 0), /another context/);
                assert.strictEqual(gl.isSync(mine), false, 'not a sync of this context');
                theirs = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
            } finally {
                other.destroy();
                c.apple.makeCurrent();
            }
            assert.throws(() => gl.clientWaitSync(theirs, 0, 0), /not a live sync object/,
                'a destroyed context took its fences with it');
            assert.strictEqual(gl.isSync(mine), true);
            gl.deleteSync(mine);
        }
        t.destroy();
        glOk('sync objects');
        return `${c.flavor}: signaled after ${polls} poll(s)`;
    } finally {
        c.destroy();
    }
});

// A GPU timer brackets a stretch of the command stream, and its reading turns
// up a frame or two later without anyone waiting for it: QUERY_RESULT_AVAILABLE
// never blocks, so a frame loop reads each frame's GPU time once it is ready.
report('GL timer queries: a frame\'s GPU time, read once it is ready', () => {
    const c = anyContext();
    try {
        const { gl, features } = c;
        const glOk = glOkFor(gl);
        // the disjoint flag answers on every flavor, and asking raises nothing
        assert.strictEqual(typeof gl.getParameter(gl.GPU_DISJOINT_EXT), 'boolean');
        glOk('asking GPU_DISJOINT_EXT');
        if (!features.timestampQuery)
            assert.throws(() => gl.queryCounter(0, gl.TIMESTAMP), /not available/);
        if (!features.timerQuery) {
            assert.throws(() => gl.getQueryObjectui64v(0, gl.QUERY_RESULT), /not available/);
            return `no GPU timers on ${c.flavor}`;
        }
        const bits = gl.getQuery(gl.TIME_ELAPSED, gl.QUERY_COUNTER_BITS);
        glOk('QUERY_COUNTER_BITS');
        if (bits === 0)
            return `${c.flavor}: TIME_ELAPSED has a 0-bit counter — no timer to read`;

        const S = 256;
        const t = colorTarget(gl, S);
        gl.viewport(0, 0, S, S);
        flatProgram(gl, [-1, -1, 1, -1, -1, 1, 1, 1]).color([1, 1, 1, 0.1]);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        const work = () => {
            for (let i = 0; i < 64; i++)
                gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        };
        const whenReady = q => {
            gl.flush();
            const deadline = Date.now() + 5000;
            let polls = 0;
            while (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE) && Date.now() < deadline) {
                polls++;
                sleepMs(1);
            }
            assert.strictEqual(gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE), true,
                `a result within 5 s (${polls} polls)`);
            return polls;
        };

        const q = gl.createQuery();
        gl.beginQuery(gl.TIME_ELAPSED, q);
        assert.strictEqual(gl.getQuery(gl.TIME_ELAPSED, gl.CURRENT_QUERY), q, 'the active query');
        work();
        gl.endQuery(gl.TIME_ELAPSED);
        assert.strictEqual(gl.getQuery(gl.TIME_ELAPSED, gl.CURRENT_QUERY), 0, 'none once ended');
        assert.strictEqual(gl.isQuery(q), true);
        const polls = whenReady(q);
        const ns = gl.getQueryParameter(q, gl.QUERY_RESULT);
        assert.ok(Number.isInteger(ns) && ns > 0 && ns < 5e9,
            `a plausible GPU time for 64 blended quads: ${ns} ns`);
        // the raw form holds the same reading, every bit of it
        assert.strictEqual(gl.getQueryObjectui64v(q, gl.QUERY_RESULT), BigInt(ns));
        const disjoint = gl.getParameter(gl.GPU_DISJOINT_EXT);
        gl.deleteQuery(q);
        assert.strictEqual(gl.isQuery(q), false);

        // Timestamps: two readings of the GPU clock around the same work.
        // queryCounter can exist with a clock that does not tick. A driver
        // can say so up front through a 0-bit QUERY_COUNTER_BITS, or not say
        // it at all — virgl claims 64 bits and then hands back the same
        // reading every time — so an unmoving clock is a note about the
        // driver rather than a failure here. Only a clock running backwards
        // would be one, and every reading must still be a whole 64-bit value.
        let stamps = 'no timestamps';
        if (features.timestampQuery) {
            const stampBits = gl.getQuery(gl.TIMESTAMP, gl.QUERY_COUNTER_BITS);
            glOk('TIMESTAMP QUERY_COUNTER_BITS');
            stamps = 'a TIMESTAMP counter of 0 bits';
            if (stampBits > 0) {
                const [t0, t1] = [gl.createQuery(), gl.createQuery()];
                gl.queryCounter(t0, gl.TIMESTAMP);
                work();
                gl.queryCounter(t1, gl.TIMESTAMP);
                whenReady(t1);
                whenReady(t0);
                const a = gl.getQueryObjectui64v(t0, gl.QUERY_RESULT);
                const b = gl.getQueryObjectui64v(t1, gl.QUERY_RESULT);
                assert.strictEqual(typeof a, 'bigint');
                assert.strictEqual(typeof b, 'bigint');
                assert.ok(b >= a, `the clock did not run backwards: ${a} -> ${b}`);
                gl.deleteQuery(t0);
                gl.deleteQuery(t1);
                stamps = b > a
                    ? `timestamps ${b - a} ns apart`
                    : `a ${stampBits}-bit TIMESTAMP counter that does not tick (stuck at ${a})`;
            }
        }
        t.destroy();
        glOk('timer queries');
        return `${c.flavor}: ${ns} ns on the GPU, read after ${polls} poll(s)` +
            `${disjoint ? ' (disjoint: void)' : ''}; ${stamps}`;
    } finally {
        c.destroy();
    }
});

// The 2.1 legacy profile reaches the features above through extensions —
// ARB_framebuffer_object, ARB_sync, EXT_timer_query — which makes it the one
// place on either flavor where a real driver resolves the non-core
// candidates; the timer's getter is the EXT-suffixed one. It also lacks
// something outright: timestamps came with ARB_timer_query, so there
// queryCounter must throw rather than call through a null pointer.
// GLSL 3 for whichever context anyContext made: 4.10 core on macOS (what a
// WebGL 2 page's shaders are rewritten to there), 3.00 es on a Linux render
// node with an ES 3.0 context.
const glsl3 = c => (c.apple
    ? '#version 410 core\n'
    : '#version 300 es\nprecision highp float;\nprecision highp int;\n');

// The shape a WebGL 2 terminal draws its cells in: one quad per instance,
// with integer per-instance fields packed six to a 24-byte record and read
// through vertexAttribIPointer. Each instance's colour comes from a uint
// selector the shader matches exactly — 0xDEADBEEF among them, which no
// float path carries intact — so a right colour proves the attribute reached
// the shader as an integer, and an unset one (which reads as 0) shows as
// magenta.
report('GL integer attributes: vertexAttribIPointer selects a colour per instance', () => {
    const c = anyContext();
    try {
        const { gl, features } = c;
        const glOk = glOkFor(gl);
        if (!features.integerAttributes) {
            assert.throws(() => gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, 24, 0),
                /not available/);
            return `no integer attributes on ${c.flavor}`;
        }
        const S = 16;
        const target = colorTarget(gl, S);
        gl.viewport(0, 0, S, S);
        const program = buildProgram(gl, glsl3(c) + `
in vec2 corner;
in uint aQuad;
in uint aSel;
flat out vec3 vColor;
void main() {
    vec2 cell = vec2(float(aQuad & 1u), float(aQuad >> 1u));
    if (aSel == 0xDEADBEEFu)    vColor = vec3(0.0, 0.0, 1.0);
    else if (aSel == 1000003u)  vColor = vec3(1.0, 0.0, 0.0);
    else if (aSel == 7u)        vColor = vec3(0.0, 1.0, 0.0);
    else if (aSel == 42u)       vColor = vec3(1.0, 1.0, 1.0);
    else                        vColor = vec3(1.0, 0.0, 1.0);
    gl_Position = vec4(corner + cell - 1.0, 0.0, 1.0);
}`, glsl3(c) + `
flat in vec3 vColor;
out vec4 fragColor;
void main() { fragColor = vec4(vColor, 1.0); }`);
        gl.useProgram(program);

        const corners = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, corners);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
        const cornerLoc = gl.getAttribLocation(program, 'corner');
        gl.enableVertexAttribArray(cornerLoc);
        gl.vertexAttribPointer(cornerLoc, 2, gl.FLOAT, false, 0, 0);
        gl.vertexAttribDivisor(cornerLoc, 0);

        // [quad, pad, selector, pad, pad, pad] per instance, in an order that
        // is not the quadrants' own
        const records = new Uint32Array([
            3, 0xffffffff, 42, 9, 9, 9,
            0, 0xffffffff, 0xDEADBEEF, 9, 9, 9,
            2, 0xffffffff, 7, 9, 9, 9,
            1, 0xffffffff, 1000003, 9, 9, 9
        ]);
        const instances = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, instances);
        gl.bufferData(gl.ARRAY_BUFFER, records, gl.STATIC_DRAW);
        for (const [name, offset] of [['aQuad', 0], ['aSel', 8]]) {
            const loc = gl.getAttribLocation(program, name);
            assert.ok(loc >= 0, `${name} is an active attribute`);
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribIPointer(loc, 1, gl.UNSIGNED_INT, 24, offset);
            gl.vertexAttribDivisor(loc, 1);
            assert.strictEqual(gl.getVertexAttrib(loc, gl.VERTEX_ATTRIB_ARRAY_INTEGER), true,
                `${name} is recorded as an integer attribute`);
            assert.strictEqual(gl.getVertexAttribOffset(loc, gl.VERTEX_ATTRIB_ARRAY_POINTER),
                offset, `${name} reads from byte ${offset} of each record`);
        }
        glOk('integer attribute setup');

        gl.clearColor(0.5, 0.5, 0.5, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 4);
        glOk('the instanced draw');
        const at = readRgb(gl, S);
        const got = [at(4, 4), at(12, 4), at(4, 12), at(12, 12)].map(colorName);
        assert.deepStrictEqual(got, ['blue', 'red', 'green', 'white'],
            'each quadrant has the colour its uint selects');

        gl.deleteBuffer(corners);
        gl.deleteBuffer(instances);
        gl.deleteProgram(program);
        target.destroy();
        return `${c.flavor}: 4 instances, 2 uint attributes at stride 24`;
    } finally {
        c.destroy();
    }
});

// Every WebGL 2 entry point this addon took on to run such pages, each called
// once in the plainest way that is valid, and GL left without an error after
// each. Optional ones the context lacks must say so; the two hints never
// throw.
report('GL WebGL 2 entry points: each exists and a plain call is clean', () => {
    const names = [
        'vertexAttribIPointer', 'vertexAttribI4i', 'vertexAttribI4iv',
        'vertexAttribI4ui', 'vertexAttribI4uiv',
        'vertexAttrib1fv', 'vertexAttrib2fv', 'vertexAttrib3fv', 'vertexAttrib4fv',
        'clearBufferfv', 'clearBufferiv', 'clearBufferuiv', 'clearBufferfi',
        'uniformMatrix2x3fv', 'uniformMatrix2x4fv', 'uniformMatrix3x2fv',
        'uniformMatrix3x4fv', 'uniformMatrix4x2fv', 'uniformMatrix4x3fv',
        'getUniformBlockIndex', 'uniformBlockBinding', 'bindBufferBase', 'bindBufferRange',
        'createSampler', 'deleteSampler', 'isSampler', 'bindSampler',
        'samplerParameteri', 'samplerParameterf',
        'copyBufferSubData', 'copyTexImage2D', 'copyTexSubImage2D',
        'invalidateFramebuffer', 'invalidateSubFramebuffer', 'drawRangeElements',
        'createTransformFeedback', 'deleteTransformFeedback', 'isTransformFeedback',
        'bindTransformFeedback', 'transformFeedbackVaryings',
        'beginTransformFeedback', 'endTransformFeedback',
        'pauseTransformFeedback', 'resumeTransformFeedback'
    ];
    for (const n of names)
        assert.strictEqual(typeof dri.gl[n], 'function', `gl.${n} exists`);

    const c = anyContext();
    try {
        const { gl, features: f } = c;
        const glOk = glOkFor(gl);
        const notes = [];
        const S = 16;
        gl.getError();

        // the context's own draw target: the IOSurface on macOS (a CGL
        // context has no framebuffer 0 until a window is attached), the GBM
        // surface's framebuffer 0 on Linux
        const own = c.apple ? c.apple.createTarget(S, S) : null;
        gl.bindFramebuffer(gl.FRAMEBUFFER, own ? own.fbo : 0);
        gl.viewport(0, 0, S, S);

        // core in ES 2.0: always there
        gl.vertexAttrib1fv(0, [0.5]);
        gl.vertexAttrib2fv(0, new Float32Array([0.5, 0.25]));
        gl.vertexAttrib3fv(0, [1, 2, 3]);
        gl.vertexAttrib4fv(0, new Float32Array([1, 2, 3, 4]));
        assert.deepStrictEqual(gl.getVertexAttrib(0, gl.CURRENT_VERTEX_ATTRIB), [1, 2, 3, 4],
            'vertexAttrib4fv set the constant');
        glOk('vertexAttrib*fv');
        assert.throws(() => gl.vertexAttrib4fv(0, [1, 2]), /at least 4/);
        gl.clearColor(0, 1, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        const tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 0, 0, S, S, 0);
        gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 2, 2, 0, 0, 4, 4);
        glOk('copyTexImage2D / copyTexSubImage2D');
        gl.deleteTexture(tex);
        gl.invalidateFramebuffer(gl.FRAMEBUFFER, [gl.COLOR_ATTACHMENT0]);
        gl.invalidateSubFramebuffer(gl.FRAMEBUFFER, [gl.COLOR_ATTACHMENT0], 0, 0, 4, 4);
        glOk(`invalidate*Framebuffer (${f.invalidateFramebuffer ? 'to the driver' : 'a no-op here'})`);

        if (f.clearBuffer) {
            gl.clearBufferfv(gl.COLOR, 0, [1, 0, 0, 1]);
            glOk('clearBufferfv on the context\'s own framebuffer');
            assert.strictEqual(colorName(readRgb(gl, S)(3, 3)), 'red', 'clearBufferfv cleared it');
            gl.clearBufferfv(gl.COLOR, 0, new Float32Array([9, 9, 9, 0, 0, 1, 1]), 3);
            assert.strictEqual(colorName(readRgb(gl, S)(3, 3)), 'blue', 'srcOffset is honoured');
            assert.throws(() => gl.clearBufferfv(gl.COLOR, 0, [1, 0]), /4 values/);
            const ds = colorTarget(gl, S, true);
            gl.clearBufferfv(gl.DEPTH, 0, [1]);
            gl.clearBufferiv(gl.STENCIL, 0, new Int32Array([3]));
            gl.clearBufferfi(gl.DEPTH_STENCIL, 0, 1, 0);
            glOk('clearBufferfv(DEPTH) / clearBufferiv(STENCIL) / clearBufferfi');
            ds.destroy();
            // an unsigned-integer colour attachment, the one clearBufferuiv is for
            const rb = gl.createRenderbuffer();
            gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
            gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8UI, S, S);
            const ui = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, ui);
            gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rb);
            gl.clearBufferuiv(gl.COLOR, 0, new Uint32Array([1, 2, 3, 4]));
            glOk('clearBufferuiv on an RGBA8UI attachment');
            gl.deleteFramebuffer(ui);
            gl.deleteRenderbuffer(rb);
            gl.bindFramebuffer(gl.FRAMEBUFFER, own ? own.fbo : 0);
            notes.push('clears');
        } else {
            assert.throws(() => gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 1]), /not available/);
        }

        if (f.integerAttributes) {
            gl.vertexAttribI4i(1, -1, 2, -3, 4);
            gl.vertexAttribI4iv(1, new Int32Array([-1, 2, -3, 4]));
            gl.vertexAttribI4ui(1, 1, 2, 3, 0xffffffff);
            gl.vertexAttribI4uiv(1, [1, 2, 3, 4]);
            const b = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, b);
            gl.bufferData(gl.ARRAY_BUFFER, new Uint32Array(12), gl.STATIC_DRAW);
            gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, 24, 4);
            glOk('vertexAttribI*');
            gl.deleteBuffer(b);
            notes.push('integer attributes');
        } else {
            assert.throws(() => gl.vertexAttribI4i(1, 0, 0, 0, 0), /not available/);
        }

        if (f.nonSquareMatrices && f.uniformBuffer && f.integerAttributes) {
            // one program for the matrices, the uniform block and a ranged draw
            const p = buildProgram(gl, glsl3(c) + `
uniform mat2x3 m23; uniform mat2x4 m24; uniform mat3x2 m32;
uniform mat3x4 m34; uniform mat4x2 m42; uniform mat4x3 m43;
uniform Globals { vec4 tint; };
in vec2 position;
void main() {
    float k = m23[1][2] + m24[1][3] + m32[2][1] + m34[2][3] + m42[3][1] + m43[3][2];
    gl_Position = vec4(position * (k + tint.x), 0.0, 1.0);
}`, glsl3(c) + 'uniform Globals { vec4 tint; };\nout vec4 o;\nvoid main() { o = tint; }');
            gl.useProgram(p);
            const set = [['uniformMatrix2x3fv', 'm23', 6], ['uniformMatrix2x4fv', 'm24', 8],
                ['uniformMatrix3x2fv', 'm32', 6], ['uniformMatrix3x4fv', 'm34', 12],
                ['uniformMatrix4x2fv', 'm42', 8], ['uniformMatrix4x3fv', 'm43', 12]];
            for (const [fn, name, n] of set) {
                const loc = gl.getUniformLocation(p, name);
                assert.ok(loc >= 0, `${name} is active`);
                const v = Float32Array.from({ length: n }, (_, i) => i + 1);
                gl[fn](loc, false, v);
                glOk(fn);
                assert.deepStrictEqual(Array.from(gl.getUniform(p, loc)), Array.from(v),
                    `${fn} wrote all ${n} floats`);
            }
            const block = gl.getUniformBlockIndex(p, 'Globals');
            assert.notStrictEqual(block, gl.INVALID_INDEX, 'the Globals block is found');
            assert.strictEqual(gl.getUniformBlockIndex(p, 'Nope'), gl.INVALID_INDEX);
            gl.uniformBlockBinding(p, block, 1);
            const ubo = gl.createBuffer();
            gl.bindBuffer(gl.UNIFORM_BUFFER, ubo);
            gl.bufferData(gl.UNIFORM_BUFFER, new Float32Array(64), gl.DYNAMIC_DRAW);
            gl.bindBufferBase(gl.UNIFORM_BUFFER, 1, ubo);
            gl.bindBufferRange(gl.UNIFORM_BUFFER, 2, ubo, 0, 16);
            glOk('uniform block binding');

            const pos = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, pos);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1]), gl.STATIC_DRAW);
            const loc = gl.getAttribLocation(p, 'position');
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
            const idx = gl.createBuffer();
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idx);
            gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2]), gl.STATIC_DRAW);
            gl.drawRangeElements(gl.TRIANGLES, 0, 2, 3, gl.UNSIGNED_SHORT, 0);
            glOk(`drawRangeElements (${f.drawRangeElements ? 'native' : 'as drawElements'})`);
            gl.disableVertexAttribArray(loc);
            for (const b of [ubo, pos, idx])
                gl.deleteBuffer(b);
            gl.deleteProgram(p);
            notes.push('matrices, uniform blocks, ranged draw');
        }

        if (f.samplerObjects) {
            const s = gl.createSampler();
            gl.bindSampler(0, s);
            assert.ok(gl.isSampler(s), 'a bound sampler is a sampler');
            gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.samplerParameterf(s, gl.TEXTURE_MIN_LOD, 0.5);
            gl.bindSampler(0, 0);
            gl.deleteSampler(s);
            assert.ok(!gl.isSampler(s), 'a deleted sampler is not');
            glOk('sampler objects');
            notes.push('samplers');
        } else {
            assert.throws(() => gl.createSampler(), /not available/);
        }

        if (f.copyBuffer) {
            const a = gl.createBuffer(), b = gl.createBuffer();
            gl.bindBuffer(gl.COPY_READ_BUFFER, a);
            gl.bufferData(gl.COPY_READ_BUFFER, new Uint8Array(64), gl.STATIC_DRAW);
            gl.bindBuffer(gl.COPY_WRITE_BUFFER, b);
            gl.bufferData(gl.COPY_WRITE_BUFFER, new Uint8Array(64), gl.STATIC_DRAW);
            gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, 16, 0, 32);
            glOk('copyBufferSubData');
            gl.deleteBuffer(a);
            gl.deleteBuffer(b);
            notes.push('buffer copies');
        }

        if (f.transformFeedback) {
            // capture four points' worth of one float, with rasterization
            // off, and count what was written with a query
            const p = gl.createProgram();
            const sh = (type, src) => {
                const s = gl.createShader(type);
                gl.shaderSource(s, src);
                gl.compileShader(s);
                assert.ok(gl.getShaderParameter(s, gl.COMPILE_STATUS), gl.getShaderInfoLog(s));
                gl.attachShader(p, s);
            };
            sh(gl.VERTEX_SHADER, glsl3(c) +
                'out float vOut;\nvoid main() { vOut = float(gl_VertexID); gl_Position = vec4(0.0); }');
            sh(gl.FRAGMENT_SHADER, glsl3(c) + 'out vec4 o;\nvoid main() { o = vec4(1.0); }');
            gl.transformFeedbackVaryings(p, ['vOut'], gl.INTERLEAVED_ATTRIBS);
            gl.linkProgram(p);
            assert.ok(gl.getProgramParameter(p, gl.LINK_STATUS), gl.getProgramInfoLog(p));
            gl.useProgram(p);
            const out = gl.createBuffer();
            gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, out);
            gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, new Float32Array(4), gl.DYNAMIC_DRAW);
            const tf = gl.createTransformFeedback();
            gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, tf);
            assert.ok(gl.isTransformFeedback(tf), 'a bound transform feedback is one');
            gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, out);
            const q = gl.createQuery();
            gl.enable(gl.RASTERIZER_DISCARD);
            gl.beginQuery(gl.TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN, q);
            gl.beginTransformFeedback(gl.POINTS);
            gl.drawArrays(gl.POINTS, 0, 2);
            gl.pauseTransformFeedback();
            gl.resumeTransformFeedback();
            gl.drawArrays(gl.POINTS, 2, 2);
            gl.endTransformFeedback();
            gl.endQuery(gl.TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN);
            gl.disable(gl.RASTERIZER_DISCARD);
            glOk('transform feedback');
            assert.strictEqual(gl.getQueryParameter(q, gl.QUERY_RESULT), 4,
                'four points were captured');
            gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, 0);
            gl.deleteTransformFeedback(tf);
            gl.deleteQuery(q);
            gl.deleteBuffer(out);
            gl.deleteProgram(p);
            glOk('transform feedback teardown');
            notes.push('transform feedback');
        } else {
            assert.throws(() => gl.createTransformFeedback(), /not available/);
        }

        if (own)
            own.destroy();
        glOk('the end');
        return `${c.flavor}: ${notes.join(', ') || 'only the core ones'}`;
    } finally {
        c.destroy();
    }
});

report('GL optional entry points through extensions: the Apple legacy profile', () => {
    if (caps.appledri !== true)
        skip(typeof caps.appledri === 'string' ? caps.appledri : 'appledri unavailable');
    try {
        dri.apple.clientId();
    } catch (e) {
        skip(`WindowServer unreachable: ${e.message}`);
    }
    const ctx = new dri.apple.Context({ depthSize: 0, profile: 'legacy' });
    try {
        ctx.makeCurrent();
        const gl = dri.gl;
        const glOk = glOkFor(gl);
        const f = ctx.features;
        const exts = gl.getSupportedExtensions();
        const has = name => exts.includes(name);
        assert.ok(ctx.glVersion.major < 3, `a legacy context: ${ctx.glVersion.string}`);
        // each feature is there exactly when the extension carrying it is
        assert.strictEqual(f.multisample, has('GL_ARB_framebuffer_object'), 'multisample');
        assert.strictEqual(f.sync, has('GL_ARB_sync'), 'sync');
        assert.strictEqual(f.timerQuery,
            has('GL_ARB_timer_query') || has('GL_EXT_timer_query'), 'timerQuery');
        assert.strictEqual(f.timestampQuery, has('GL_ARB_timer_query'), 'timestampQuery');
        const notes = [];
        if (!f.timestampQuery) {
            assert.throws(() => gl.queryCounter(0, gl.TIMESTAMP), /not available/);
            notes.push('no timestamps, and queryCounter says so');
        }
        if (f.timerQuery && gl.getQuery(gl.TIME_ELAPSED, gl.QUERY_COUNTER_BITS) > 0) {
            const S = 64;
            const t = colorTarget(gl, S);
            gl.viewport(0, 0, S, S);
            // GLSL 1.10, which has no precision statements
            const p = buildProgram(gl,
                'attribute vec2 position;\nvoid main() { gl_Position = vec4(position, 0.0, 1.0); }',
                'void main() { gl_FragColor = vec4(1.0, 0.5, 0.0, 1.0); }');
            gl.useProgram(p);
            gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
                gl.STATIC_DRAW);
            const loc = gl.getAttribLocation(p, 'position');
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
            const q = gl.createQuery();
            gl.beginQuery(gl.TIME_ELAPSED, q);
            for (let i = 0; i < 64; i++)
                gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
            gl.endQuery(gl.TIME_ELAPSED);
            gl.flush();
            const deadline = Date.now() + 5000;
            while (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE) && Date.now() < deadline)
                sleepMs(1);
            const ns = gl.getQueryParameter(q, gl.QUERY_RESULT);
            assert.ok(ns > 0 && ns < 5e9, `a plausible GPU time: ${ns} ns`);
            assert.strictEqual(gl.getQueryObjectui64v(q, gl.QUERY_RESULT), BigInt(ns));
            gl.deleteQuery(q);
            t.destroy();
            notes.push(`${ns} ns through ${has('GL_ARB_timer_query') ? 'ARB' : 'EXT'}_timer_query`);
        }
        glOk('the legacy profile');
        return `${ctx.glVersion.string}: ${notes.join('; ') || 'nothing optional to exercise'}`;
    } finally {
        ctx.destroy();
    }
});


// ---- UnixSocket: descriptors both ways over a socketpair -------------------
//
// Asynchronous, unlike everything above: the loop has to deliver the reads.
// So it runs last, and the exit code is settled after it.

const asyncReport = async (name, fn) => {
    try {
        const note = await fn();
        console.log(`ok   ${name}${note ? ` (${note})` : ''}`);
    } catch (e) {
        if (e && e.skip) console.log(`skip ${name} (${e.skip})`);
        else {
            failures++;
            console.log(`FAIL ${name}: ${e.message}`);
        }
    }
};

const unixSocketTest = async () => {
    if (typeof dri.UnixSocket !== 'function') skip('no UnixSocket export');
    if (typeof Bun !== 'undefined') skip('Bun does not provide libuv polling to addons');
    let pair;
    try {
        pair = dri.socketpair();
    } catch (e) {
        skip(`socketpair: ${e.message}`);
    }
    let a, b;
    try {
        a = dri.UnixSocket.fromFd(pair[0]);
        b = dri.UnixSocket.fromFd(pair[1]);
    } catch (e) {
        if (/libuv/.test(e.message)) skip(e.message);
        throw e;
    }
    const withTimeout = (p, what) => Promise.race([
        p,
        new Promise((_, rej) => setTimeout(() => rej(new Error(`timed out: ${what}`)), 5000).unref()),
    ]);

    // 1. bytes and a descriptor, in one message
    const { read, write } = dri.pipe();
    const payload = Buffer.from('hello over SCM_RIGHTS');
    const arrived = withTimeout(new Promise((resolve) => {
        const chunks = [];
        const onData = (d) => {
            chunks.push(d);
            const total = Buffer.concat(chunks);
            if (total.length >= payload.length) {
                b.off('data', onData);
                resolve(total);
            }
        };
        b.on('data', onData);
    }), 'the first message');
    a.sendFds(payload, [write]); // consumed: our copy of `write` is closed once sent
    const total = await arrived;
    assert.strictEqual(total.toString(), payload.toString(), 'the bytes arrived intact');
    const fds = b.takeFds(1);
    assert.strictEqual(fds.length, 1, 'one descriptor arrived with them');
    fs.writeSync(fds[0], 'through');
    fs.closeSync(fds[0]);
    const buf = Buffer.alloc(16);
    const n = fs.readSync(read, buf, 0, 16, null);
    assert.strictEqual(buf.toString('utf8', 0, n), 'through', 'the descriptor is the pipe we sent');
    fs.closeSync(read);

    // 2. backpressure: a large write is queued, drains, and arrives whole
    const big = Buffer.alloc(4 * 1024 * 1024, 7);
    let drained = false;
    b.once('drain', () => { drained = true; });
    const whole = withTimeout(new Promise((resolve) => {
        let got = 0;
        a.on('data', (d) => {
            got += d.length;
            if (got >= big.length) resolve(got);
        });
    }), '4MiB round trip');
    const immediate = b.write(big);
    const got = await whole;
    assert.strictEqual(got, big.length, 'every byte arrived');

    // 3. close is observed on the other side
    const closed = withTimeout(new Promise((resolve) => a.once('end', resolve)), 'end on peer close');
    b.destroy();
    await closed;
    a.destroy();
    return `fd through, 4MiB ${immediate ? 'without' : 'with'} backpressure (drain: ${drained})`;
};

(async () => {
    await asyncReport('UnixSocket passes descriptors both ways', unixSocketTest);
    process.exitCode = failures ? 1 : 0;
    console.log(failures ? `${failures} failure(s)` : 'all good');
})();
