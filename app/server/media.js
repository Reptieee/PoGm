import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join, toNamespacedPath } from 'node:path';
import { promisify } from 'node:util';
import exifr from 'exifr';
import sharp from 'sharp';

sharp.cache(false); // a cached open file would block ejecting the drive
sharp.concurrency(1); // the scanner already runs files in parallel

const THUMB_PX = 480;
const VIA_FFMPEG = new Set(['.heic', '.heif', '.bmp']); // sharp's prebuilt binaries cannot read these
const IMAGE = new Set(['.jpg', '.jpeg', '.jfif', '.png', '.webp', '.gif', '.avif', '.tif', '.tiff', ...VIA_FFMPEG]);
const VIDEO = new Set(['.mp4', '.m4v', '.mov', '.mkv', '.webm', '.avi', '.wmv', '.mpg', '.mpeg', '.3gp', '.mts', '.m2ts']);

const EXIF_FIELDS = ['Make', 'Model', 'LensModel', 'FNumber', 'ExposureTime', 'ISO', 'FocalLength', 'Flash',
  'ImageDescription', 'Artist', 'Software', 'latitude', 'longitude'];

export function kindOf(name) {
  const ext = extname(name).toLowerCase();
  return IMAGE.has(ext) ? 'image' : VIDEO.has(ext) ? 'video' : null;
}

const SCREENSHOT = /screen[ _-]?(shot|cap)|bildschirmfoto|schermafbeelding|captura de |capture d.[eé]cran|zrzut ekranu|sn[ií]mek obrazovky|skärmbild|skærmbillede|skjermbilde|näyttökuva|képernyőkép|ekran görüntüsü|снимок экрана|צילום מסך|スクリーンショット/i;
/** Goes by the name, or the folder it is in. iPhones call photos and screenshots the same, but only screenshots are PNG. */
// shortcut: renamed screenshots are missed, let Qwen decide if that happens a lot.
export function isScreenshot(path, exif) {
  if (kindOf(path) !== 'image') return false;
  const [folder, name] = ['', ...path.normalize('NFC').split('/')].slice(-2);
  return SCREENSHOT.test(name) || /^screenshots?$/i.test(folder) || (/^img_\d+(\(\d+\))?\.png$/i.test(name) && !/"(Make|FNumber)"/.test(exif ?? ''));
}

/** A missing tool is a problem with this computer, not with the file. The scanner retries such files next time. */
export class ToolMissing extends Error {}

function toolPath(name) {
  const exe = process.platform === 'win32' ? name + '.exe' : name;
  const bundled = join(import.meta.dirname, '../../runtime', `${process.platform}-${process.arch}`, exe);
  return existsSync(bundled) ? bundled : exe;
}

const exec = promisify(execFile);
async function tool(name, args) {
  try {
    // The whitelist stops a playlist disguised as a video from opening network addresses.
    const { stdout } = await exec(toolPath(name), ['-v', 'error', '-protocol_whitelist', 'file', ...args],
      { encoding: 'buffer', maxBuffer: 512 * 2 ** 20, timeout: 60_000, windowsHide: true });
    return stdout;
  } catch (e) {
    if (e.code === 'ENOENT') throw new ToolMissing(`${name} not found`);
    if (e.killed) throw new Error(`${name} timed out`);
    throw new Error(e.stderr?.toString().trim().split('\n')[0].slice(0, 300) || e.message);
  }
}

const frame = (file, at) => tool('ffmpeg',
  ['-nostdin', '-ss', String(at), '-i', file, '-frames:v', '1', '-c:v', 'png', '-compression_level', '1', '-f', 'image2pipe', '-']);

// EXIF times have no zone. Keep the clock time as written, so the timeline is the same on every computer.
export function exifTime(text) {
  const [y, mo, d, h = 0, mi = 0, s = 0] = (String(text).match(/\d+/g) ?? []).map(Number);
  return y && mo && d ? Date.UTC(y, mo - 1, d, h, mi, s) : null;
}
const localWallClock = ms => Math.round(ms - new Date(ms).getTimezoneOffset() * 60_000);

async function thumbnail(input) {
  return sharp(input, { failOn: 'none' }).autoOrient()
    .resize(THUMB_PX, THUMB_PX, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 75 }).toBuffer();
}

/** Takes a buffer, never a path: exifr leaves file handles open, and Node ends the process over that. */
async function readExif(buffer) {
  // Damaged EXIF must not hide a good picture.
  const tags = await exifr.parse(buffer, { reviveValues: false, tiff: true, exif: true, gps: true }).catch(() => null) ?? {};
  const kept = Object.fromEntries(EXIF_FIELDS.filter(k => tags[k] != null).map(k => [k, tags[k]]));
  return {
    tags,
    exif: Object.keys(kept).length ? JSON.stringify(kept) : null,
    taken: exifTime(tags.DateTimeOriginal) ?? exifTime(tags.CreateDate),
  };
}

async function readImage(file) {
  if (VIA_FFMPEG.has(extname(file).toLowerCase())) {
    const png = await frame(file, 0);
    const { width, height } = await sharp(png).metadata();
    const { tags, exif, taken } = await readExif(await readFile(file));
    // iPhones store HEIC as a grid of tiles. Reject a lone tile instead of showing a corner of the photo.
    const full = Math.max(tags.ExifImageWidth ?? 0, tags.ExifImageHeight ?? 0);
    if (full && Math.max(width, height) < full) throw new Error('ffmpeg decoded only one tile of this HEIC');
    return { width, height, exif, taken, thumb: await thumbnail(png) };
  }
  const meta = await sharp(file, { failOn: 'none' }).metadata();
  // sharp hands over the EXIF block, except in TIFF, where the file itself is one.
  // shortcut: loads the whole TIFF, read only its tag tables if scans of huge TIFFs run out of memory.
  const block = meta.format === 'tiff' ? await readFile(file).catch(() => null) : meta.exif?.subarray(meta.exif.toString('latin1', 0, 4) === 'Exif' ? 6 : 0);
  const { exif, taken } = block ? await readExif(block) : {};
  return { ...meta.autoOrient, exif, taken, thumb: await thumbnail(file) };
}

async function readVideo(file) {
  const { streams, format } = JSON.parse(await tool('ffprobe',
    ['-select_streams', 'v', '-show_entries', 'stream=codec_type:format=duration:format_tags', '-of', 'json', file]));
  if (!streams?.length) throw new Error('no video stream');
  const duration = Number(format.duration) || null;
  const png = await frame(file, Math.min(1, (duration ?? 0) / 2));
  if (!png.length) throw new Error('no readable frame');
  const { width, height } = await sharp(png).metadata(); // ffmpeg already applied the rotation
  const apple = format.tags?.['com.apple.quicktime.creationdate']; // local time with offset
  const utc = Date.parse(format.tags?.creation_time);
  // shortcut: UTC-only videos use this computer's time zone, read the GPS zone if trips abroad sort wrong.
  // Cameras with no clock write 1904 or 1970.
  const taken = apple ? exifTime(apple.slice(0, 19)) : utc > Date.UTC(1980) ? localWallClock(utc) : null;
  // Phones write "+37.7858-122.4064/".
  const [, latitude, longitude] = /^([+-]\d+\.\d+)([+-]\d+\.\d+)/.exec(format.tags?.['com.apple.quicktime.location.ISO6709'] ?? format.tags?.location ?? '') ?? [];
  const exif = latitude ? JSON.stringify({ latitude: +latitude, longitude: +longitude }) : null;
  return { width, height, duration, taken, exif, thumb: await thumbnail(png) };
}

/** Reads one file. Never writes to it. Throws if it cannot be decoded. */
export function readMedia(file, kind) {
  if (file.length > 259) file = toNamespacedPath(file); // Windows path limit. Does nothing on other systems.
  return (kind === 'video' ? readVideo : readImage)(file);
}
export const fallbackTaken = localWallClock;

// A date in a file name, as phones and apps write it: IMG_20240101_101010, PXL_20240101_101010123, Screenshot_2024-01-01-10-10-10, IMG-20240101-WA0001.
const NAME_DATE = /(?<!\d)((?:19|20)\d\d)[-_.]?(0[1-9]|1[0-2])[-_.]?(0[1-9]|[12]\d|3[01])(?:[-_ .T]?([01]\d|2[0-3])[-_.:]?([0-5]\d)[-_.:]?([0-5]\d))?/;
const DAY = 864e5;

/**
 * When a photo without a date inside was taken, from its name, else from the file's time. As wall clock time, like exifTime().
 * Copying a phone can give files the time of the copy. The name still holds the day, and often the time.
 * A name with only the day keeps the file's time if that is on the same day, else it is noon.
 */
export function nameTaken(path, mtimeMs) {
  const file = localWallClock(mtimeMs), m = NAME_DATE.exec(path.slice(path.lastIndexOf('/') + 1));
  if (!m) return file;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number), day = Date.UTC(y, mo - 1, d);
  if (new Date(day).getUTCDate() !== d || day > Date.now() + DAY) return file; // February 30th, or the future: not a date
  if (m[4]) return Date.UTC(y, mo - 1, d, h, mi, s);
  return file >= day && file < day + DAY ? file : day + DAY / 2;
}

/** JPEGs for Qwen: the whole photo, or three moments of a video. */
export async function pictures(file, kind, duration, px) {
  if (file.length > 259) file = toNamespacedPath(file);
  const video = kind === 'video', inputs = [];
  if (video) for (const part of duration > 5 ? [0.1, 0.5, 0.9] : [0.5]) inputs.push(await frame(file, (duration ?? 0) * part));
  else inputs.push(VIA_FFMPEG.has(extname(file).toLowerCase()) ? await frame(file, 0) : file);
  const size = inputs.length > 1 ? Math.round(px * 0.75) : px;
  return Promise.all(inputs.filter(i => i.length).map(i => sharp(i, { failOn: 'none' }).autoOrient().flatten({ background: '#fff' })
    .resize(size, size, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 90 }).toBuffer()));
}

/** Browsers cannot show these, so the viewer gets a converted copy. */
export const needsPreview = file => /\.(heic|heif|tiff?)$/i.test(file);
export async function preview(file) {
  const input = VIA_FFMPEG.has(extname(file).toLowerCase()) ? await frame(file, 0) : toNamespacedPath(file);
  return sharp(input, { failOn: 'none' }).autoOrient().resize(3840, 3840, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 85 }).toBuffer();
}

/** Converts a video while it plays, for formats the browser refuses. Kill the returned process to stop. */
// shortcut: no seeking in converted videos, restart ffmpeg with -ss at the wanted time when that is needed.
export const transcode = file => spawn(toolPath('ffmpeg'), ['-v', 'error', '-nostdin', '-protocol_whitelist', 'file', '-i', file,
  '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p',
  '-vf', "scale='min(1920,iw)':-2", '-c:a', 'aac', '-ac', '2', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'],
  { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
