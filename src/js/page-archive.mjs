// ページは既に符号化済みなので無圧縮で格納する。通常ZIPの欄に収まらない値だけをZIP64に拡張する。
const zip32 = 0xffffffff;
const zip16 = 0xffff;

function record(length) {
  const view = new DataView(new ArrayBuffer(length));
  let offset = 0;
  return {
    word(value) { view.setUint16(offset, value, true); offset += 2; },
    dword(value) { view.setUint32(offset, value, true); offset += 4; },
    qword(value) { view.setBigUint64(offset, BigInt(value), true); offset += 8; },
    bytes(value) { new Uint8Array(view.buffer, offset, value.length).set(value); offset += value.length; },
    buffer: view.buffer,
  };
}

export function pageZipHeader(name, crc, size, offset, central, date) {
  const large = size >= zip32;
  const distant = central && offset >= zip32;
  const fields = (large ? 16 : 0) + (distant ? 8 : 0);
  const extra = fields ? fields + 4 : 0;
  const header = record((central ? 46 : 30) + name.length + extra);
  header.dword(central ? 0x02014b50 : 0x04034b50);
  if (central) header.word(45);
  header.word(fields ? 45 : 20);
  header.word(0x800); // UTF-8
  header.word(0); // Store
  header.word(date.getHours() << 11 | date.getMinutes() << 5 | date.getSeconds() >> 1);
  header.word((date.getFullYear() - 1980) << 9 | (date.getMonth() + 1) << 5 | date.getDate());
  header.dword(crc);
  header.dword(large ? zip32 : size);
  header.dword(large ? zip32 : size);
  header.word(name.length);
  header.word(extra);
  if (central) {
    header.word(0); // コメント
    header.word(0); // ディスク番号
    header.word(0); // 内部属性
    header.dword(0); // 外部属性
    header.dword(distant ? zip32 : offset);
  }
  header.bytes(name);
  if (fields) {
    header.word(1);
    header.word(fields);
    if (large) { header.qword(size); header.qword(size); }
    if (distant) header.qword(offset);
  }
  return header.buffer;
}

export function pageZipEnd(count, size, offset) {
  const extended = count >= zip16 || size >= zip32 || offset >= zip32;
  const end = record(extended ? 98 : 22);
  if (extended) {
    end.dword(0x06064b50); // ZIP64中央ディレクトリ終端
    end.qword(44);
    end.word(45);
    end.word(45);
    end.dword(0);
    end.dword(0);
    end.qword(count);
    end.qword(count);
    end.qword(size);
    end.qword(offset);
    end.dword(0x07064b50); // 終端の位置
    end.dword(0);
    end.qword(offset + size);
    end.dword(1);
  }
  end.dword(0x06054b50);
  end.dword(0);
  end.word(Math.min(count, zip16));
  end.word(Math.min(count, zip16));
  end.dword(Math.min(size, zip32));
  end.dword(Math.min(offset, zip32));
  end.word(0);
  return end.buffer;
}

export function createPageZip(fflate) {
  const files = [], directory = [];
  let offset = 0, directorySize = 0;
  const date = new Date();
  const encoder = new TextEncoder();

  async function add(filename, blob, signal) {
    // CRCは1 MiBずつ計算し、出力には元のBlobをそのまま使う。
    const entry = new fflate.ZipPassThrough(filename);
    entry.ondata = error => { if (error) throw error; };
    const blockSize = 1024 * 1024;
    for (let pos = 0; pos < blob.size; pos += blockSize) {
      const block = await blob.slice(pos, pos + blockSize).arrayBuffer();
      signal?.throwIfAborted();
      entry.push(new Uint8Array(block), pos + blockSize >= blob.size);
    }
    if (!blob.size) entry.push(new Uint8Array(), true);
    const name = encoder.encode(filename);
    const local = pageZipHeader(name, entry.crc, blob.size, offset, false, date);
    const central = pageZipHeader(name, entry.crc, blob.size, offset, true, date);
    files.push(local, blob);
    directory.push(central);
    offset += local.byteLength + blob.size;
    directorySize += central.byteLength;
  }

  function finish() {
    const end = pageZipEnd(directory.length, directorySize, offset);
    return new Blob([...files, ...directory, end], { type: "application/zip" });
  }

  return { add, finish };
}
