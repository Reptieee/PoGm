import { execFileSync } from 'node:child_process';
import { readdirSync, realpathSync, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join, parse, relative, sep } from 'node:path';

const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' });
const windowsKey = dev => 'serial:' + (dev & 0xffffffffn).toString(16).padStart(8, '0');

/** Windows shows only the low 32 bits of a FAT, exFAT or NTFS serial. Cut Linux UUIDs to the same 8 digits. */
export function linuxKey(uuid, source) {
  if (/^([0-9A-F]{4}-[0-9A-F]{4}|[0-9A-F]{16})$/i.test(uuid)) {
    return 'serial:' + uuid.replace('-', '').slice(-8).toLowerCase();
  }
  return 'linux:' + (uuid || source);
}

export function macKey(plist, mount) {
  return 'mac:' + (plist.match(/<key>VolumeUUID<\/key>\s*<string>(.*?)<\/string>/)?.[1] ?? mount);
}

/** Finds the drive that holds a folder: { real, mount, key }. The key survives a changed drive letter. */
export function volumeOf(folder) {
  const real = realpathSync.native(folder);
  if (process.platform === 'win32') {
    return { real, mount: parse(real).root, key: windowsKey(statSync(real, { bigint: true }).dev) };
  }
  if (process.platform === 'darwin') {
    const mount = run('df', ['-P', real]).trim().split('\n').at(-1).replace(/^.*?\d+%\s+/, '');
    let plist = '';
    try { plist = run('diskutil', ['info', '-plist', mount]); } catch {} // network shares have no disk info
    // /Users reports its mount as /System/Volumes/Data, which is not a prefix of the path.
    const inside = real === mount || real.startsWith(join(mount, sep));
    return { real, mount: inside ? mount : '/', key: macKey(plist, mount) };
  }
  const { uuid, source, target } = JSON.parse(run('findmnt', ['-J', '-o', 'UUID,SOURCE,TARGET', '-T', real])).filesystems[0];
  return { real, mount: target, key: linuxKey(uuid, source) };
}

/** Lists the drives connected right now: [{ mount, key }]. */
export async function drives() {
  if (process.platform === 'win32') {
    const found = await Promise.all([...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(async letter => {
      const mount = letter + ':\\';
      // A disconnected network drive can hang for a long time.
      const st = await Promise.race([stat(mount, { bigint: true }).catch(() => null), new Promise(r => setTimeout(r, 1500).unref())]);
      return st && { mount, key: windowsKey(st.dev) };
    }));
    return found.filter(Boolean);
  }
  if (process.platform === 'darwin') {
    return ['/', ...readdirSync('/Volumes').map(v => join('/Volumes', v))].flatMap(v => {
      try { const { mount, key } = volumeOf(v); return [{ mount, key }]; } catch { return []; }
    });
  }
  return JSON.parse(run('findmnt', ['-J', '-l', '--real', '-o', 'UUID,SOURCE,TARGET,FSTYPE'])).filesystems
    .filter(f => f.fstype !== 'squashfs' && !/^\/(boot|efi|snap)/.test(f.target))
    .map(f => ({ mount: f.target, key: linuxKey(f.uuid, f.source) }));
}

export const relPath = (mount, file) => relative(mount, file).split(sep).join('/');

/**
 * Returns the database id of a drive, adding the drive if it is new.
 * An unknown key may be a known drive first seen on another OS. If most sampled files match, it is the same drive.
 */
export function volumeId(db, { real, mount, key }) {
  const known = db.prepare('SELECT volume_id id FROM volume_key WHERE key=?').get(key);
  if (known) return known.id;

  const addKey = db.prepare('INSERT INTO volume_key(key, volume_id) VALUES(?, ?)');
  const family = key.split(':')[0] + ':';
  const prefix = folderPrefix(mount, real);
  // A drive that already has a key of this kind is a different drive, for example a backup copy.
  const candidates = db.prepare(`SELECT id FROM volume WHERE id NOT IN
    (SELECT volume_id FROM volume_key WHERE substr(key, 1, length(?1)) = ?1)`).all(family);
  for (const { id } of candidates) {
    const sample = db.prepare(`SELECT path, size FROM media WHERE volume_id=? AND missing=0
      AND substr(path, 1, length(?2)) = ?2 ORDER BY random() LIMIT 20`).all(id, prefix);
    const hits = sample.filter(m => statSync(join(mount, m.path), { throwIfNoEntry: false })?.size === m.size).length;
    if (hits >= 3 && hits >= sample.length * 0.8) {
      addKey.run(key, id);
      return id;
    }
  }
  const id = db.prepare('INSERT INTO volume DEFAULT VALUES').run().lastInsertRowid;
  addKey.run(key, id);
  return Number(id);
}

/** '' for a whole drive, 'photos/2024/' for a folder. */
export function folderPrefix(mount, real) {
  const rel = relPath(mount, real);
  return rel && rel + '/';
}
