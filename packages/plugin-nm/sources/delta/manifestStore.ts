// `\0manifests` in the state file: the manifests of tree A's folders that `install --delta` may find changed
// (workspaces, local packages, top-level folders), as the bake's checkout held them, by git blob id. The CI path
// reads A's side of each changed manifest here instead of out of git's packs (on a CI runner's image those are
// cold, and the blobs of an old tree A sit in delta chains whose reads take seconds whatever the reader count).
// Optional: a state file without it (an older bake) reads A's side from git, as does a blob that is not here.
// Every manifest is checked against its blob id when read, so a checkout that differed from tree A's commit
// never stands in for it.
//
// Layout (little endian): magic `NMDMAN1\n`; u32 id length L (20, or 32 in a SHA-256 repository), u32 count N,
// u32 dictionary length D; D bytes of dictionary; N rows of L bytes of blob id (ascending), u32 offset (from the
// end of the rows) and u32 length; then the manifests, each deflate-raw with the dictionary (a few manifests of
// median size: a manifest alone deflates to about twice as much as against them).

import crypto from 'crypto';
import zlib   from 'zlib';

/** the state file's key of the record */
export const MANIFESTS_KEY = `\u0000manifests`;
/** the state file's key of tree A's workspace edges (planner/manifests.ts bakedWorkspaceEdges) */
export const WS_EDGES_KEY = `\u0000wsEdges`;

const MAGIC = `NMDMAN1\n`;
/** deflate's window: a longer dictionary is only read from its end */
const DICTIONARY_MAX = 32 * 1024;
/** how many manifests of median size make the dictionary */
const DICTIONARY_SAMPLE = 20;

/** git's object id of a blob of these bytes (hex), SHA-1 for an id length of 20 bytes, else SHA-256 */
export function blobIdOf(body: Buffer, idLength: number): string {
  return crypto.createHash(idLength === 32 ? `sha256` : `sha1`).update(`blob ${body.length}\0`).update(body).digest(`hex`);
}

/** The record for these manifests (repeats are kept once), or null when there are none */
export function manifestsRecord(bodies: Iterable<Buffer>, idLength: number): Buffer | null {
  const byId = new Map<string, Buffer>();
  for (const body of bodies)
    byId.set(blobIdOf(body, idLength), body);
  if (byId.size === 0)
    return null;
  const ids = [...byId.keys()].sort();
  const bySize = [...byId.values()].sort((x, y) => x.length - y.length || Buffer.compare(x, y));
  const mid = Math.floor(bySize.length / 2);
  let dictionary = Buffer.concat(bySize.slice(Math.max(0, mid - DICTIONARY_SAMPLE / 2), mid + DICTIONARY_SAMPLE / 2));
  if (dictionary.length > DICTIONARY_MAX)
    dictionary = dictionary.subarray(dictionary.length - DICTIONARY_MAX);
  const deflated = ids.map(id => zlib.deflateRawSync(byId.get(id)!, dictionary.length > 0 ? {dictionary} : {}));
  const head = Buffer.alloc(MAGIC.length + 12);
  head.write(MAGIC, 0, `latin1`);
  head.writeUInt32LE(idLength, MAGIC.length);
  head.writeUInt32LE(ids.length, MAGIC.length + 4);
  head.writeUInt32LE(dictionary.length, MAGIC.length + 8);
  const rowLength = idLength + 8;
  const rows = Buffer.alloc(ids.length * rowLength);
  let offset = 0;
  ids.forEach((id, k) => {
    rows.write(id, k * rowLength, idLength, `hex`);
    rows.writeUInt32LE(offset, k * rowLength + idLength);
    rows.writeUInt32LE(deflated[k].length, k * rowLength + idLength + 4);
    offset += deflated[k].length;
  });
  return Buffer.concat([head, dictionary, rows, ...deflated]);
}

/** The manifests of a `\0manifests` record, looked up by blob id */
export class ManifestStore {
  private constructor(private record: Buffer, private idLength: number, readonly count: number, private dictionary: Buffer, private rowsAt: number, private bodiesAt: number) {}

  /** the store of a record (null: none, or not one: a record whose key hashes alike, a truncated one) */
  static of(record: Buffer | null): ManifestStore | null {
    if (record === null || record.length < MAGIC.length + 12 || record.toString(`latin1`, 0, MAGIC.length) !== MAGIC)
      return null;
    const idLength = record.readUInt32LE(MAGIC.length);
    const count = record.readUInt32LE(MAGIC.length + 4);
    const dictionaryLength = record.readUInt32LE(MAGIC.length + 8);
    const dictionaryAt = MAGIC.length + 12;
    const rowsAt = dictionaryAt + dictionaryLength;
    const bodiesAt = rowsAt + count * (idLength + 8);
    if ((idLength !== 20 && idLength !== 32) || bodiesAt > record.length)
      return null;
    return new ManifestStore(record, idLength, count, record.subarray(dictionaryAt, rowsAt), rowsAt, bodiesAt);
  }

  /** the manifest whose blob id is `id` (hex), or null when the record does not hold it */
  get(id: string): Buffer | null {
    if (id.length !== this.idLength * 2)
      return null;
    const want = Buffer.from(id, `hex`);
    const rowLength = this.idLength + 8;
    let lo = 0;
    let hi = this.count - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const at = this.rowsAt + mid * rowLength;
      const cmp = this.record.compare(want, 0, this.idLength, at, at + this.idLength);
      if (cmp < 0) {
        lo = mid + 1;
      } else if (cmp > 0) {
        hi = mid - 1;
      } else {
        const offset = this.bodiesAt + this.record.readUInt32LE(at + this.idLength);
        const length = this.record.readUInt32LE(at + this.idLength + 4);
        if (offset + length > this.record.length)
          return null;
        let body: Buffer;
        try {
          body = zlib.inflateRawSync(this.record.subarray(offset, offset + length), this.dictionary.length > 0 ? {dictionary: this.dictionary} : {});
        } catch {
          return null;
        }
        return blobIdOf(body, this.idLength) === id ? body : null;
      }
    }
    return null;
  }
}
