import test from "node:test";
import assert from "node:assert/strict";
import { pageZipHeader, pageZipEnd } from "../../src/js/page-archive.mjs";

test("4 GiB超のページと後続ページの開始位置をZIP64拡張領域に保持する", () => {
  const size = 2 ** 32 + 10, offset = 2 ** 33 + 20;
  const name = new TextEncoder().encode("大判.png");
  const header = central => Buffer.from(pageZipHeader(name, 1234, size, offset, central, new Date()));
  const local = header(false), central = header(true);
  assert.equal(local.readUInt32LE(18), 0xffffffff);
  assert.equal(local.readBigUInt64LE(30 + name.length + 4), BigInt(size));
  assert.equal(central.readUInt32LE(42), 0xffffffff);
  assert.equal(central.readBigUInt64LE(46 + name.length + 20), BigInt(offset));
  const next = Buffer.from(pageZipHeader(name, 1234, 512, offset, true, new Date()));
  assert.equal(next.readUInt16LE(30), 12);
  assert.equal(next.readBigUInt64LE(46 + name.length + 4), BigInt(offset));
});

test("件数・容量に応じて通常ZIPとZIP64の終端を切り替える", () => {
  assert.equal(pageZipEnd(10, 100, 500).byteLength, 22);
  for (const [count, size, offset] of [[65535, 100, 200], [70000, 300, 400], [5, 200, 2 ** 32]]) {
    const end = Buffer.from(pageZipEnd(count, size, offset));
    assert.equal(end.readUInt32LE(), 0x06064b50);
    assert.equal(end.readBigUInt64LE(32), BigInt(count));
    assert.equal(end.readBigUInt64LE(48), BigInt(offset));
    assert.equal(end.readBigUInt64LE(64), BigInt(offset + size));
    assert.equal(end.readUInt32LE(76), 0x06054b50);
  }
});
