// The Host owns every directory and output handle. Only the Host reads file contents.
const { parentPort, workerData } = require('node:worker_threads')
const ffi = require(workerData.koffi)
const nt = ffi.load('ntdll.dll')
const open = nt.func('__stdcall', 'NtOpenFile', 'int32', ['void*', 'uint32', 'void*', 'void*', 'uint32', 'uint32'])
const stat = nt.func('__stdcall', 'NtQueryInformationFile', 'int32', ['intptr', 'void*', 'void*', 'uint32', 'uint32'])
const attrs = Buffer.alloc(48), unicode = Buffer.alloc(16), name = Buffer.alloc(512)
const status = Buffer.alloc(72), io = Buffer.alloc(16)
attrs.writeUInt32LE(48)
attrs.writeBigUInt64LE(ffi.address(unicode), 16)
attrs.writeUInt32LE(0x40, 24)
unicode.writeBigUInt64LE(ffi.address(name), 8)

parentPort.on('message', ({ action, entries, handles, cancelled }) => {
  const slots = Buffer.from(handles), stop = new Int32Array(cancelled), ready = []
  let changed = false
  try {
    for (const entry of entries) {
      if (Atomics.load(stop, 0)) break
      const at = entry.index * 8
      if (action === 'verify') {
        const h = Number(slots.readBigUInt64LE(at))
        if (!h || stat(h, io, status, status.length, 68) !== 0 || io.readUInt32LE(8) !== status.length ||
            status.readUInt32LE(56) & 0x410 || status.readUInt32LE(64) !== 1) { changed = true; break }
        continue
      }
      const n = name.write(entry.name, 0, 'utf16le')
      if (!n || n !== 2 * entry.name.length) continue
      unicode.writeUInt16LE(n)
      unicode.writeUInt16LE(n, 2)
      attrs.writeBigUInt64LE(BigInt(entry.parent), 8)
      // Open one component relative to its pinned directory. Never follow a reparse point or share writes/deletes.
      // NtOpenFile publishes the result directly into the Host's slot, including if the worker exits immediately.
      if (open(slots.subarray(at, at + 8), 0x00100081, attrs, io, 1, 0x00200060) !== 0) slots.writeBigUInt64LE(0n, at)
      ready.push(entry.index)
      if (ready.length === 8) { parentPort.postMessage({ ready }); ready.length = 0 }
    }
    if (ready.length) parentPort.postMessage({ ready })
    parentPort.postMessage({ changed })
  } catch (error) {
    parentPort.postMessage({ error: error.message })
  } finally {
    name.fill(0)
  }
})
