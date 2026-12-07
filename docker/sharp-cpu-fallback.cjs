// Preloaded with NODE_OPTIONS=--require (see the Dockerfiles).
//
// sharp's prebuilt linux-x64 binary needs an x86-64-v2 CPU (SSE4.2, POPCNT…).
// Older CPUs, and VMs with a generic CPU model such as kvm64/qemu64, don't have
// it, and sharp refuses to start. On those machines, hide the native module so
// sharp falls back to its WebAssembly build (@img/sharp-wasm32): slower, but it
// runs on any CPU. Modern CPUs keep the native build.
'use strict';
const fs = require('node:fs');
const Module = require('node:module');

const V2_FLAGS = ['cx16', 'lahf_lm', 'popcnt', 'sse4_1', 'sse4_2', 'ssse3'];

function hasX64V2() {
  // 1. The kernel's CPU flags (real x86 Linux, including VMs).
  try {
    const line = fs.readFileSync('/proc/cpuinfo', 'utf8').split('\n').find((l) => /^flags\s*:/.test(l));
    if (line) {
      const flags = new Set(line.split(':')[1].trim().split(/\s+/));
      return V2_FLAGS.every((f) => flags.has(f));
    }
  } catch { /* no /proc: fall through */ }
  // 2. No flags line (some emulators): ask sharp's native addon, which checks CPUID.
  for (const pkg of ['@img/sharp-linux-x64/sharp.node', '@img/sharp-linuxmusl-x64/sharp.node']) {
    try {
      const native = require(require.resolve(pkg, { paths: [process.cwd(), __dirname] }));
      return typeof native._isUsingX64V2 !== 'function' || native._isUsingX64V2();
    } catch { /* not installed for this libc, try the next */ }
  }
  return true; // can't tell: leave sharp alone
}

if (process.platform === 'linux' && process.arch === 'x64' && !process.env.SHARP_FORCE_NATIVE && !hasX64V2()) {
  const resolve = Module._resolveFilename;
  Module._resolveFilename = function (request, ...rest) {
    if (/^@img\/sharp-linux(musl)?-x64(\/|$)/.test(request)) {
      const err = new Error(`Skipping ${request}: CPU lacks x86-64-v2`);
      err.code = 'MODULE_NOT_FOUND';
      throw err;
    }
    return resolve.call(this, request, ...rest);
  };
  console.warn('[sharp] CPU lacks x86-64-v2: using the WebAssembly build of sharp (slower image processing)');
}
