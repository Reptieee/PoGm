// Copies PoGm to a USB stick, with this computer's Node and ffmpeg, so it runs on Windows PCs that have neither.
// Only adds or updates the PoGm folder. Never formats, and never touches other files or the library in PoGm/data.
// shortcut: Windows only, add downloaded Node and ffmpeg copies for macOS and Linux when those are bundled.
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '../..');
const PARTS = ['app', 'node_modules', 'package.json', 'package-lock.json', 'README.md', 'LICENSE', 'Start-Windows.bat', 'Start-Mac.command', 'start-linux.sh'];
const RETIRED = ['app/themes/snowy.css']; // an update must remove these, but keep themes the user made
const gb = n => (n / 1e9).toFixed(1) + ' GB';

/** [{ letter, label, fs, free, size }] */
export function volumes() {
  const out = execFileSync('powershell', ['-NoProfile', '-Command',
    "ConvertTo-Json @(Get-Volume | Where-Object { $_.DriveLetter -and $_.DriveType -ne 'CD-ROM' } | ForEach-Object { @{ letter = [string]$_.DriveLetter; label = $_.FileSystemLabel; fs = $_.FileSystem; free = $_.SizeRemaining; size = $_.Size } })"],
    { encoding: 'utf8', windowsHide: true });
  return JSON.parse(out).sort((a, b) => a.letter.localeCompare(b.letter));
}

/** Why PoGm must not go to this drive, or null if it may. update: PoGm with its large files is already there, so only small ones follow. */
export function refusal(volume, systemLetter = (process.env.SystemDrive ?? 'C:')[0], update = false) {
  const need = update ? 0.2e9 : 4e9;
  if (!volume) return 'There is no drive with that letter.';
  if (volume.letter.toUpperCase() === systemLetter.toUpperCase()) return 'That is the Windows drive, not a USB stick.';
  if (!['exFAT', 'NTFS'].includes(volume.fs)) return `That drive uses ${volume.fs || 'an unknown format'}. PoGm only copies to exFAT or NTFS, because FAT32 drives are often system partitions, such as a Linux one.`;
  if (volume.free < need) return `It needs ${gb(need)} of free space. That drive has ${gb(volume.free)}.`;
  return null;
}

const hasPoGm = v => existsSync(`${v.letter}:\\PoGm\\models`) && existsSync(`${v.letter}:\\PoGm\\runtime`);

/** Copies everything into a folder and checks that the copied programs start. Returns what is missing. */
export function copyTo(folder) {
  if (existsSync(folder) && readdirSync(folder).length && !existsSync(join(folder, 'app/server/server.js'))) throw new Error(`${folder} already exists and is not PoGm.`);
  for (const part of PARTS) cpSync(join(ROOT, part), join(folder, part), { recursive: true });
  for (const old of RETIRED) rmSync(join(folder, old), { force: true });
  const runtime = join(folder, 'runtime', `${process.platform}-${process.arch}`), missing = [];
  mkdirSync(runtime, { recursive: true });
  const programs = [[process.execPath, 'node.exe', '--version']];
  for (const name of ['ffmpeg.exe', 'ffprobe.exe']) {
    try { programs.push([execFileSync('where', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/)[0], name, '-version']); } catch { missing.push(name); }
  }
  const same = (from, to) => existsSync(to) && statSync(to).size === statSync(from).size; // big files, so skip them when updating
  for (const part of ['models', join('runtime', `${process.platform}-${process.arch}`, 'llama')]) {
    if (existsSync(join(ROOT, part))) cpSync(join(ROOT, part), join(folder, part), { recursive: true, filter: (from, to) => statSync(from).isDirectory() || !same(from, to) });
    else missing.push('Qwen: ' + part);
  }
  for (const [from, name, check] of programs) {
    const to = join(runtime, name);
    if (!same(from, to)) copyFileSync(from, to);
    execFileSync(to, [check], { stdio: 'ignore', cwd: runtime });
  }
  return missing;
}

if (import.meta.main) {
  const letter = process.argv[2]?.replace(/[:\\/]+$/, '');
  const list = process.platform === 'win32' ? volumes() : [];
  if (process.platform !== 'win32') console.error('This command works on Windows only for now.');
  else if (!letter) {
    console.log('Drives on this computer:\n');
    for (const v of list) console.log(`  ${v.letter}:  ${(v.label || '(no name)').padEnd(16)} ${(v.fs || '?').padEnd(6)} ${gb(v.free).padStart(9)} free   ${refusal(v, undefined, hasPoGm(v)) ? 'not for PoGm' : 'can hold PoGm'}`);
    console.log('\nTo copy PoGm, add the letter of your USB stick. Example: node app/tools/usb.js E');
  } else {
    const volume = list.find(v => v.letter.toUpperCase() === letter.toUpperCase()), no = refusal(volume, undefined, !!volume && hasPoGm(volume));
    if (no) { console.error(`Nothing was copied. ${no}`); process.exit(1); }
    const folder = `${volume.letter}:\\PoGm`;
    console.log(`Copying PoGm to ${folder} on "${volume.label}". This can take a few minutes...`);
    try {
      const start = Date.now(), missing = copyTo(folder);
      console.log(`Done in ${Math.round((Date.now() - start) / 1000)} s. Open ${folder} and double-click Start-Windows.bat.`);
      if (missing.length) console.log(`Not included, because this computer does not have it: ${missing.join(', ')}. Videos and HEIC photos need ffmpeg, and searching inside photos needs Qwen.`);
    } catch (e) { console.error(`The copy failed: ${e.message}`); process.exit(1); }
  }
}
